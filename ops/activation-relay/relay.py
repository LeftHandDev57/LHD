"""Private SMTP relay and activation receipt API for the LHD signup Worker."""

import asyncio
import hmac
import json
import os
import re
import smtplib
import sqlite3
import ssl
import time
from email import policy
from email.parser import BytesParser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from aiosmtpd.controller import Controller

ADDRESS = re.compile(r"[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+")
SIGNUP_ID = r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}"
USER_ID = r"[A-Za-z0-9]{8,64}"
RECEIPT_PATH = re.compile(rf"/activation/({SIGNUP_ID})(?:/({USER_ID}))?")
RESERVATION_SECONDS = 300
RECEIPT_SECONDS = 24 * 60 * 60
RESET_RECEIPT_SECONDS = 70 * 60  # a teacher code lasts 60 minutes and Rauthy keeps its reset link 70 (magic_link_pwd_reset)
KINDS = {"signup", "reset"}


class ReceiptStore:
    """One row per reservation. A row is PENDING until a mail fills it in (token IS NULL), and there is at most one pending row per
    address (a partial unique index), so a sign-up receipt that still holds a token never blocks a later reset reservation, and a
    reset code that is still good is never destroyed to make room for a new one.

    kind 'signup' rows keep Rauthy's new-user setup token for 24 hours. kind 'reset' rows (a teacher-started password reset) keep a
    password-reset token for 70 minutes (Rauthy keeps its reset link 70 minutes, a teacher code lasts 60), and are only ever filled by a password-reset mail, never by a setup mail.
    """

    def __init__(self, filename):
        self.filename = filename
        with self.connect() as db:
            db.isolation_level = None  # explicit transaction below
            db.execute("BEGIN IMMEDIATE")
            columns = [row[1] for row in db.execute("PRAGMA table_info(receipts)")]
            if columns and "kind" not in columns:
                # The first version had UNIQUE(address) and no kind. Rebuild it, keeping every row as a 'signup' receipt.
                db.execute("ALTER TABLE receipts RENAME TO receipts_old")
            db.execute("""CREATE TABLE IF NOT EXISTS receipts (
                signup TEXT PRIMARY KEY,
                address TEXT NOT NULL,
                expires INTEGER NOT NULL,
                rauthy_user TEXT,
                token TEXT,
                kind TEXT NOT NULL DEFAULT 'signup' CHECK (kind IN ('signup', 'reset'))
            )""")
            if columns and "kind" not in columns:
                db.execute("""INSERT INTO receipts(signup,address,expires,rauthy_user,token,kind)
                              SELECT signup,address,expires,rauthy_user,token,'signup' FROM receipts_old""")
                db.execute("DROP TABLE receipts_old")
            db.execute("CREATE UNIQUE INDEX IF NOT EXISTS receipts_pending ON receipts(address) WHERE token IS NULL")
            db.execute("CREATE INDEX IF NOT EXISTS receipts_address ON receipts(address)")
            db.execute("COMMIT")

    def connect(self):
        return sqlite3.connect(self.filename, timeout=3)

    def reserve(self, signup, address, kind="signup"):
        now = int(time.time())
        with self.connect() as db:
            db.execute("DELETE FROM receipts WHERE expires <= ?", (now,))
            try:
                cursor = db.execute(
                    """INSERT INTO receipts(signup,address,expires,kind) VALUES (?,?,?,?)
                       ON CONFLICT(signup) DO UPDATE SET expires=excluded.expires
                       WHERE address=excluded.address AND token IS NULL AND kind=excluded.kind""",
                    (signup, address, now + RESERVATION_SECONDS, kind),
                )
            except sqlite3.IntegrityError:
                return False  # another pending reservation already holds this address
            if cursor.rowcount == 1:
                return True
            row = db.execute("SELECT address, kind FROM receipts WHERE signup=?", (signup,)).fetchone()
            return row == (address, kind)

    def save(self, address, user, token):
        """A sign-up (new user) setup token. Only 'signup' receipts are ever filled by it."""
        now = int(time.time())
        with self.connect() as db:
            db.execute("DELETE FROM receipts WHERE expires <= ?", (now,))
            pending = db.execute(
                "SELECT signup FROM receipts WHERE address=? AND kind='signup' AND token IS NULL", (address,),
            ).fetchone()
            if pending:
                db.execute(
                    "UPDATE receipts SET rauthy_user=?, token=?, expires=? WHERE signup=?",
                    (user, token, now + RECEIPT_SECONDS, pending[0]),
                )
                return "stored"
            rows = db.execute("SELECT rauthy_user, token FROM receipts WHERE address=? AND kind='signup'", (address,)).fetchall()
            if not rows:
                return "unreserved"
            return "stored" if (user, token) in rows else "conflict"

    def save_reset(self, address, user, token):
        """Keep a PASSWORD RESET token, but only for an address with a pending teacher-reset reservation.

        A reset mail for any other address (an ordinary "Forgot password", a sign-up reservation, or an address whose reset
        reservation already holds a token) is not ours: the caller forwards it untouched. This never raises "conflict", so a real
        person's reset mail is never refused.
        """
        now = int(time.time())
        with self.connect() as db:
            db.execute("DELETE FROM receipts WHERE expires <= ?", (now,))
            cursor = db.execute(
                "UPDATE receipts SET rauthy_user=?, token=?, expires=? WHERE address=? AND kind='reset' AND token IS NULL",
                (user, token, now + RESET_RECEIPT_SECONDS, address),
            )
            return "stored" if cursor.rowcount == 1 else "unreserved"

    def delete(self, signup):
        with self.connect() as db:
            db.execute("DELETE FROM receipts WHERE signup=?", (signup,))

    def get(self, signup, user):
        with self.connect() as db:
            db.execute("DELETE FROM receipts WHERE expires <= ?", (int(time.time()),))
            row = db.execute(
                "SELECT token FROM receipts WHERE signup=? AND rauthy_user=?", (signup, user),
            ).fetchone()
            return row[0] if row else None


class SignupMailRelay:
    def __init__(self, store, issuer, sender, upstream):
        self.store = store
        self.sender = sender
        self.upstream = upstream
        self.activation_link = re.compile(
            rf"{re.escape(issuer.rstrip('/'))}/users/({USER_ID})/reset/([A-Za-z0-9]{{64}})\?type=(new_user|password_reset)(?=\s|$)"
        )

    def activation(self, message):
        parsed = BytesParser(policy=policy.default).parsebytes(message)
        plain = parsed.get_body(preferencelist=("plain",))
        if plain is None:
            return None
        matches = set(self.activation_link.findall(plain.get_content()))
        return next(iter(matches)) if len(matches) == 1 else None  # (user, token, kind)

    async def handle_DATA(self, server, session, envelope):
        try:
            if len(envelope.rcpt_tos) == 1 and envelope.mail_from.lower() == self.sender:
                activation = self.activation(envelope.original_content)
                if activation:
                    recipient = envelope.rcpt_tos[0].lower()
                    user, token, kind = activation
                    if kind == "new_user":
                        result = self.store.save(recipient, user, token)
                        if result == "stored":
                            return "250 Activation received"
                        if result == "conflict":
                            return "451 Conflicting activation receipt"
                    elif self.store.save_reset(recipient, user, token) == "stored":
                        return "250 Reset received"
            await asyncio.to_thread(
                self.forward, envelope.mail_from, envelope.rcpt_tos, envelope.original_content,
            )
            return "250 Relayed"
        except (OSError, smtplib.SMTPException, sqlite3.Error, ValueError):
            return "451 Mail service temporarily unavailable"

    def forward(self, sender, recipients, body):
        host, port, mode, username, password = self.upstream
        if mode == "tls":
            client = smtplib.SMTP_SSL(host, port, timeout=8, context=ssl.create_default_context())
        else:
            client = smtplib.SMTP(host, port, timeout=8)
        with client as connection:
            if mode == "starttls":
                connection.starttls(context=ssl.create_default_context())
            if username:
                connection.login(username, password)
            if connection.sendmail(sender, recipients, body):
                raise smtplib.SMTPException("Upstream did not accept all recipients")


def api_handler(store, key):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass

        def reply(self, status, body=None):
            payload = json.dumps(body).encode() if body is not None else b""
            self.send_response(status)
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        def receipt_path(self):
            authorization = self.headers.get("Authorization", "").encode()
            if not hmac.compare_digest(authorization, b"Bearer " + key):
                self.reply(403)
                return None
            path = RECEIPT_PATH.fullmatch(self.path)
            if not path:
                self.reply(404)
            return path

        def do_PUT(self):
            path = self.receipt_path()
            if not path:
                return
            try:
                count = int(self.headers.get("Content-Length", 0))
                if path[2] or not 0 < count <= 1024:
                    return self.reply(400)
                body = json.loads(self.rfile.read(count))
                address = body.get("address") if isinstance(body, dict) else None
                kind = body.get("kind", "signup") if isinstance(body, dict) else None
                if not isinstance(address, str) or len(address) > 254 or not ADDRESS.fullmatch(address) or kind not in KINDS:
                    return self.reply(400)
                self.reply(204 if store.reserve(path[1], address.lower(), kind) else 409)
            except (ValueError, OSError):
                self.reply(400)
            except sqlite3.Error:
                self.reply(503)

        def do_DELETE(self):
            path = self.receipt_path()
            if not path:
                return
            try:
                if path[2]:
                    return self.reply(404)
                store.delete(path[1])
                self.reply(204)
            except sqlite3.Error:
                self.reply(503)

        def do_GET(self):
            path = self.receipt_path()
            if not path:
                return
            try:
                token = store.get(path[1], path[2]) if path[2] else None
                if token:
                    self.reply(200, {"token": token})
                else:
                    self.reply(404)
            except sqlite3.Error:
                self.reply(503)

    return Handler


def main():
    os.umask(0o077)
    key = os.environ["ACTIVATION_RELAY_KEY"].encode()
    if len(key) < 32:
        raise ValueError("Set a high-entropy activation relay key")
    mode = os.environ.get("SMTP_UPSTREAM_MODE", "tls")
    if mode not in {"tls", "starttls", "plain"}:
        raise ValueError("Set a supported upstream SMTP mode")
    upstream = (
        os.environ["SMTP_UPSTREAM_HOST"], int(os.environ.get("SMTP_UPSTREAM_PORT", 465)),
        mode, os.environ.get("SMTP_UPSTREAM_USERNAME"), os.environ.get("SMTP_UPSTREAM_PASSWORD"),
    )
    store = ReceiptStore(os.environ["ACTIVATION_RELAY_DB"])
    relay = SignupMailRelay(store, os.environ["RAUTHY_ISSUER"], os.environ["RAUTHY_SMTP_FROM"].lower(), upstream)
    smtp = Controller(relay, hostname=os.environ.get("SMTP_BIND", "127.0.0.1"),
                      port=int(os.environ.get("SMTP_PORT", 1025)), data_size_limit=512 * 1024)
    api = ThreadingHTTPServer((os.environ.get("API_BIND", "127.0.0.1"),
                              int(os.environ.get("API_PORT", 8080))), api_handler(store, key))
    smtp.start()
    try:
        api.serve_forever()
    finally:
        smtp.stop()
        api.server_close()


if __name__ == "__main__":
    main()
