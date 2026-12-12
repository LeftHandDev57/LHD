"""Tests for the activation relay: sign-up receipts (existing) and teacher-reset receipts (new).

Run:  python -m unittest test_relay -v   (needs aiosmtpd, see requirements.txt)
"""

import asyncio
import json
import os
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from email.message import EmailMessage
from http.server import ThreadingHTTPServer
from types import SimpleNamespace

import relay

ISSUER = "https://login.example/auth/v1"
SENDER = "auth@example.com"
KEY = b"k" * 40
SIGNUP = "11111111-1111-1111-1111-111111111111"
RESET = "22222222-2222-2222-2222-222222222222"
OTHER = "33333333-3333-3333-3333-333333333333"
USER = "abcdEFGH12345678"
TOKEN = "T" * 64
TOKEN2 = "U" * 64


def mail(link_kind, user=USER, token=TOKEN, issuer=ISSUER, extra=""):
    message = EmailMessage()
    message["From"] = SENDER
    message["To"] = "kid@example.com"
    message.set_content(f"Hello\n\n{issuer}/users/{user}/reset/{token}?type={link_kind}\n{extra}")
    return message.as_bytes()


class Harness:
    def __init__(self, case):
        folder = tempfile.mkdtemp()
        case.addCleanup(lambda: [os.remove(os.path.join(folder, f)) for f in os.listdir(folder)] and os.rmdir(folder))
        self.store = relay.ReceiptStore(os.path.join(folder, "relay.db"))
        self.relay = relay.SignupMailRelay(self.store, ISSUER, SENDER, ("smtp.example", 465, "tls", None, None))
        self.forwarded = []
        self.relay.forward = lambda sender, recipients, body: self.forwarded.append((sender, recipients))

    def deliver(self, body, to="kid@example.com", sender=SENDER):
        envelope = SimpleNamespace(rcpt_tos=[to], mail_from=sender, original_content=body)
        return asyncio.run(self.relay.handle_DATA(None, None, envelope))


class SignupReceipts(unittest.TestCase):
    """Behaviour that existed before the teacher reset and must not change."""

    def test_setup_mail_for_a_reserved_address_is_kept_and_not_forwarded(self):
        h = Harness(self)
        self.assertTrue(h.store.reserve(SIGNUP, "kid@example.com"))
        self.assertEqual(h.deliver(mail("new_user")), "250 Activation received")
        self.assertEqual(h.forwarded, [])
        self.assertEqual(h.store.get(SIGNUP, USER), TOKEN)

    def test_setup_mail_for_an_unreserved_address_is_forwarded(self):
        h = Harness(self)
        self.assertEqual(h.deliver(mail("new_user")), "250 Relayed")
        self.assertEqual(len(h.forwarded), 1)

    def test_a_different_setup_token_for_a_filled_receipt_is_still_refused(self):
        h = Harness(self)
        h.store.reserve(SIGNUP, "kid@example.com")
        h.deliver(mail("new_user"))
        self.assertEqual(h.deliver(mail("new_user", token=TOKEN2)), "451 Conflicting activation receipt")


class ResetReceipts(unittest.TestCase):
    def test_a_reset_mail_for_a_reserved_pending_address_is_swallowed(self):
        h = Harness(self)
        h.store.reserve(RESET, "kid@example.com", "reset")
        self.assertEqual(h.deliver(mail("password_reset")), "250 Reset received")
        self.assertEqual(h.forwarded, [], "the mail must not leave")
        self.assertEqual(h.store.get(RESET, USER), TOKEN)

    def test_an_ordinary_forgot_password_mail_is_forwarded_untouched(self):
        h = Harness(self)
        self.assertEqual(h.deliver(mail("password_reset")), "250 Relayed")
        self.assertEqual(len(h.forwarded), 1)

    def test_a_reset_mail_is_forwarded_when_the_reservation_already_holds_a_token(self):
        h = Harness(self)
        h.store.reserve(SIGNUP, "kid@example.com")
        h.deliver(mail("new_user"))  # the sign-up receipt holds a token for the next 24 hours
        self.assertEqual(h.deliver(mail("password_reset", token=TOKEN2)), "250 Relayed", "never a 451 for a real person")
        self.assertEqual(len(h.forwarded), 1)
        self.assertEqual(h.store.get(SIGNUP, USER), TOKEN, "the sign-up token is not overwritten")

    def test_only_the_first_reset_mail_is_swallowed(self):
        h = Harness(self)
        h.store.reserve(RESET, "kid@example.com", "reset")
        h.deliver(mail("password_reset"))
        self.assertEqual(h.deliver(mail("password_reset", token=TOKEN2)), "250 Relayed")
        self.assertEqual(h.store.get(RESET, USER), TOKEN)

    def test_other_issuers_other_senders_and_ambiguous_mails_are_not_ours(self):
        h = Harness(self)
        h.store.reserve(RESET, "kid@example.com", "reset")
        self.assertEqual(h.deliver(mail("password_reset", issuer="https://evil.example/auth/v1")), "250 Relayed")
        self.assertEqual(h.deliver(mail("password_reset"), sender="someone@else.example"), "250 Relayed")
        two = mail("password_reset", extra=f"{ISSUER}/users/{USER}/reset/{TOKEN2}?type=password_reset\n")
        self.assertEqual(h.deliver(two), "250 Relayed")
        self.assertEqual(h.deliver(mail("email_change")), "250 Relayed")
        self.assertIsNone(h.store.get(RESET, USER))

    def test_a_reservation_that_expired_swallows_nothing(self):
        h = Harness(self)
        h.store.reserve(RESET, "kid@example.com", "reset")
        with h.store.connect() as db:
            db.execute("UPDATE receipts SET expires=1")
        self.assertEqual(h.deliver(mail("password_reset")), "250 Relayed")

    def test_one_pending_reservation_per_address(self):
        h = Harness(self)
        self.assertTrue(h.store.reserve(SIGNUP, "kid@example.com"))
        self.assertFalse(h.store.reserve(RESET, "kid@example.com", "reset"), "a pending reservation holds the address")
        h.store.delete(SIGNUP)
        self.assertTrue(h.store.reserve(RESET, "kid@example.com", "reset"))

    def test_a_filled_receipt_never_blocks_a_new_reset_and_is_never_destroyed_by_it(self):
        h = Harness(self)
        h.store.reserve(SIGNUP, "kid@example.com")
        h.deliver(mail("new_user"))  # the sign-up receipt now holds a token
        self.assertTrue(h.store.reserve(RESET, "kid@example.com", "reset"), "no release needed first")
        self.assertEqual(h.store.get(SIGNUP, USER), TOKEN, "the old receipt is untouched")
        h.deliver(mail("password_reset", token=TOKEN2))
        self.assertTrue(h.store.reserve(OTHER, "kid@example.com", "reset"), "a second reset while the first holds a token")
        self.assertEqual(h.store.get(RESET, USER), TOKEN2, "the earlier, still valid reset keeps its token")

    def test_a_setup_mail_never_fills_a_reset_reservation_and_a_reset_mail_never_fills_a_signup_one(self):
        h = Harness(self)
        h.store.reserve(RESET, "kid@example.com", "reset")
        self.assertEqual(h.deliver(mail("new_user")), "250 Relayed", "a setup mail is not a reset")
        self.assertIsNone(h.store.get(RESET, USER))
        other = Harness(self)
        other.store.reserve(SIGNUP, "kid@example.com")  # a sign-up still waiting for its setup mail
        self.assertEqual(other.deliver(mail("password_reset")), "250 Relayed", "Forgot password inside the 5 minute window is not swallowed")
        self.assertIsNone(other.store.get(SIGNUP, USER))
        self.assertEqual(other.deliver(mail("new_user")), "250 Activation received", "the sign-up still gets its own mail")

    def test_a_reset_token_is_kept_for_70_minutes_not_a_day(self):
        h = Harness(self)
        h.store.reserve(RESET, "kid@example.com", "reset")
        h.deliver(mail("password_reset"))
        h.store.reserve(SIGNUP, "other@example.com")
        h.deliver(mail("new_user"), to="other@example.com")
        with h.store.connect() as db:
            reset = db.execute("SELECT expires FROM receipts WHERE signup=?", (RESET,)).fetchone()[0]
            signup = db.execute("SELECT expires FROM receipts WHERE signup=?", (SIGNUP,)).fetchone()[0]
        self.assertAlmostEqual(reset, __import__("time").time() + 4200, delta=10)
        self.assertAlmostEqual(signup, __import__("time").time() + 86400, delta=10)

    def test_a_database_from_the_first_version_is_upgraded_in_place(self):
        import sqlite3 as sql
        folder = tempfile.mkdtemp()
        path = os.path.join(folder, "old.db")
        old = sql.connect(path)
        old.execute("""CREATE TABLE receipts (signup TEXT PRIMARY KEY, address TEXT NOT NULL UNIQUE, expires INTEGER NOT NULL,
                       rauthy_user TEXT, token TEXT)""")
        future = int(__import__("time").time()) + 1000
        old.execute("INSERT INTO receipts VALUES (?,?,?,?,?)", (SIGNUP, "kid@example.com", future, USER, TOKEN))
        old.execute("INSERT INTO receipts VALUES (?,?,?,?,?)", (OTHER, "wait@example.com", future, None, None))
        old.commit(); old.close()
        store = relay.ReceiptStore(path)
        self.assertEqual(store.get(SIGNUP, USER), TOKEN, "a held token survives")
        self.assertEqual(store.save("wait@example.com", USER, TOKEN2), "stored", "a pending reservation still works")
        self.assertEqual(store.get(OTHER, USER), TOKEN2)
        self.assertTrue(store.reserve(RESET, "kid@example.com", "reset"))
        relay.ReceiptStore(path)  # opening it again changes nothing
        self.assertEqual(store.get(SIGNUP, USER), TOKEN)
        for name in os.listdir(folder):
            os.remove(os.path.join(folder, name))
        os.rmdir(folder)


class Api(unittest.TestCase):
    def setUp(self):
        self.h = Harness(self)
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), relay.api_handler(self.h.store, KEY))
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.addCleanup(lambda: (self.server.shutdown(), self.server.server_close()))
        self.base = f"http://127.0.0.1:{self.server.server_address[1]}"

    def call(self, method, path, body=None, key=KEY):
        request = urllib.request.Request(self.base + path, method=method,
                                         data=json.dumps(body).encode() if body is not None else None,
                                         headers={"Authorization": "Bearer " + key.decode()})
        try:
            with urllib.request.urlopen(request) as response:
                return response.status, response.read()
        except urllib.error.HTTPError as error:
            return error.code, error.read()

    def test_delete_frees_the_address_and_needs_the_key(self):
        self.assertEqual(self.call("PUT", "/activation/" + SIGNUP, {"address": "kid@example.com"})[0], 204)
        self.assertEqual(self.call("PUT", "/activation/" + RESET, {"address": "kid@example.com", "kind": "reset"})[0], 409)
        self.assertEqual(self.call("DELETE", "/activation/" + SIGNUP, key=b"w" * 40)[0], 403)
        self.assertEqual(self.call("PUT", "/activation/" + RESET, {"address": "kid@example.com", "kind": "reset"})[0], 409, "a refused delete frees nothing")
        self.assertEqual(self.call("DELETE", "/activation/" + SIGNUP)[0], 204)
        self.assertEqual(self.call("PUT", "/activation/" + RESET, {"address": "kid@example.com", "kind": "reset"})[0], 204)
        self.assertEqual(self.call("PUT", "/activation/" + OTHER, {"address": "kid@example.com", "kind": "other"})[0], 400, "unknown kind")

    def test_delete_of_something_that_is_not_there_is_fine_and_never_touches_others(self):
        self.call("PUT", "/activation/" + RESET, {"address": "kid@example.com", "kind": "reset"})
        self.assertEqual(self.call("DELETE", "/activation/" + OTHER)[0], 204)
        self.assertEqual(self.call("PUT", "/activation/" + OTHER, {"address": "kid@example.com", "kind": "reset"})[0], 409, "the other reservation is intact")

    def test_delete_with_a_user_part_is_not_a_route(self):
        self.assertEqual(self.call("DELETE", f"/activation/{SIGNUP}/{USER}")[0], 404)
        self.assertEqual(self.call("DELETE", "/activation/not-an-id")[0], 404)

    def test_the_token_of_a_swallowed_reset_mail_is_readable_with_the_key(self):
        self.call("PUT", "/activation/" + RESET, {"address": "kid@example.com", "kind": "reset"})
        self.h.deliver(mail("password_reset"))
        status, body = self.call("GET", f"/activation/{RESET}/{USER}")
        self.assertEqual((status, json.loads(body)), (200, {"token": TOKEN}))
        self.assertEqual(self.call("GET", f"/activation/{RESET}/{USER}", key=b"w" * 40)[0], 403)
        self.call("DELETE", "/activation/" + RESET)
        self.assertEqual(self.call("GET", f"/activation/{RESET}/{USER}")[0], 404, "a deleted receipt gives up its token")


if __name__ == "__main__":
    unittest.main()
