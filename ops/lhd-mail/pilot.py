"""Provision opt-in, receive-only LHD Mail accounts on isolated Stalwart."""
import argparse
import base64
import json
import re
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

DOMAIN = "lefthanddev.com"
INGRESS = "lhd-pilot.internal"
CLIENT = "lhd-mail-pilot"
ISSUER = "https://login.lefthanddev.com/auth/v1/"
ROUTE = {"if": f"rcpt_domain == '{INGRESS}'", "then": f"'{CLIENT}'"}
DEFAULT_ROUTE = {
    "match": {"0": {"if": "is_local_domain(rcpt_domain)", "then": "'local'"}},
    "else": "'mx'",
}
NO_SENDING = {
    "@type": "Merge",
    "enabledPermissions": {},
    "disabledPermissions": {
        "jmapEmailSubmissionCreate": True, "emailSend": True,
        "calendarAlarmsSend": True, "calendarSchedulingSend": True,
        "jmapSieveScriptCreate": True, "jmapSieveScriptUpdate": True, "sieveAuthenticate": True,
        "jmapVacationResponseCreate": True, "jmapVacationResponseUpdate": True,
    },
}
PILOT_QUOTA = 256 * 1024 * 1024


class PilotError(Exception):
    pass


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def request(url, authorization, body=None):
    url_parts = urllib.parse.urlsplit(url)
    if url_parts.username or url_parts.password or not (
        url_parts.scheme == "https"
        or (url_parts.scheme == "http" and url_parts.hostname == "127.0.0.1")
    ):
        raise PilotError("Use HTTPS or a loopback HTTP endpoint")
    req = urllib.request.Request(
        url,
        data=None if body is None else json.dumps(body).encode(),
        headers={"Authorization": authorization, "Content-Type": "application/json"},
    )
    try:
        with urllib.request.build_opener(NoRedirect).open(req, timeout=15) as response:
            return json.load(response)
    except urllib.error.HTTPError as error:
        raise PilotError(f"Upstream returned HTTP {error.code}") from None


class Stalwart:
    def __init__(self, url, credential_file):
        self.url = url.rstrip("/")
        self.authorization = "Basic " + base64.b64encode(
            credential_file.read_bytes().strip()
        ).decode()

    def call(self, method, args):
        method = "x:" + method
        returned_method, result, _ = request(self.url + "/jmap/", self.authorization, {
            "using": ["urn:ietf:params:jmap:core", "urn:stalwart:jmap"],
            "methodCalls": [[method, args, "pilot"]],
        })["methodResponses"][0]
        if returned_method != method:
            raise PilotError(f"{method}: {result.get('type', 'unexpected reply')}")
        return result

    def get(self, object_type, **arguments):
        return self.call(object_type + "/get", arguments)["list"]

    def create(self, object_type, fields):
        result = self.call(object_type + "/set", {"create": {"pilot": fields}})
        if "pilot" not in result.get("created", {}):
            raise PilotError(f"{object_type} create failed: {result['notCreated']['pilot']}")
        return result["created"]["pilot"]["id"]

    def update(self, object_type, object_id, fields):
        result = self.call(object_type + "/set", {"update": {object_id: fields}})
        if object_id not in result.get("updated", {}):
            raise PilotError(f"{object_type} update failed: {result['notUpdated'][object_id]}")


def singleton(server, object_type):
    return next(iter(server.get(object_type, ids=["singleton"])), {})


def assert_pilot(pilot, hostname):
    domains = {domain["name"]: domain["id"] for domain in pilot.get("Domain")}
    if (
        set(domains) != {DOMAIN, INGRESS}
        or singleton(pilot, "SystemSettings").get("defaultHostname") != hostname
    ):
        raise PilotError("The mailbox server is not the dedicated pilot instance")
    return domains


def initialize(pilot, hostname, issuer=ISSUER):
    system = singleton(pilot, "SystemSettings")
    if system.get("defaultHostname") not in (None, "", hostname):
        raise PilotError("The instance already has a different hostname")
    domains = {domain["name"]: domain["id"] for domain in pilot.get("Domain")}
    if set(domains) - {DOMAIN, INGRESS}:
        raise PilotError("The pilot instance already contains unrelated domains")
    for name in (DOMAIN, INGRESS):
        if name not in domains:
            domains[name] = pilot.create("Domain", {"name": name})
    pilot.update("SystemSettings", "singleton", {
        "defaultHostname": hostname, "defaultDomainId": domains[DOMAIN],
    })
    directory_fields = {
        "@type": "Oidc", "description": "LHD Mail Rauthy",
        "issuerUrl": issuer, "requireAudience": CLIENT,
        "requireScopes": {"email": True}, "claimUsername": "email", "claimName": None,
    }
    directories = pilot.get("Directory")
    if directories:
        if len(directories) != 1 or any(
            directories[0].get(key) != value for key, value in directory_fields.items()
        ):
            raise PilotError("Unexpected pilot authentication directory")
        directory_id = directories[0]["id"]
    else:
        directory_id = pilot.create("Directory", directory_fields)
    pilot.update("Authentication", "singleton", {"directoryId": directory_id})
    pilot.update("Http", "singleton", {"usePermissiveCors": True})
    reload_settings(pilot)


def reload_settings(server):
    result = server.call("Action/set", {"create": {"reload": {"@type": "ReloadSettings"}}})
    if "reload" not in result.get("created", {}):
        raise PilotError("Stalwart did not reload settings")


def install_edge_route(edge, smtp_host):
    domains = {domain["name"] for domain in edge.get("Domain")}
    if DOMAIN not in domains or INGRESS in domains:
        raise PilotError("Expected the existing MX, with the pilot ingress domain hosted separately")
    route_fields = {
        "@type": "Relay", "name": CLIENT, "address": smtp_host, "port": 25,
        "protocol": "smtp", "allowInvalidCerts": True, "implicitTls": False,
    }
    routes = [route for route in edge.get("MtaRoute") if route["name"] == CLIENT]
    if not routes:
        edge.create("MtaRoute", route_fields)
    elif len(routes) != 1 or any(routes[0].get(key) != value for key, value in route_fields.items()):
        raise PilotError("An unrelated relay already uses the pilot route name")

    settings = singleton(edge, "MtaOutboundStrategy")
    current = settings.get("route", DEFAULT_ROUTE)
    rules = list(current.get("match", {}).values())
    if rules and rules[0] == ROUTE:
        reload_settings(edge)
        return
    if any(rule == ROUTE or INGRESS in rule["if"] for rule in rules):
        raise PilotError("An ingress rule is already present at a different priority")
    merged = {**current, "match": {str(index): rule for index, rule in enumerate([ROUTE, *rules])}}
    edge.update("MtaOutboundStrategy", "singleton", {"route": merged})
    reload_settings(edge)


def approve_signup(signup):
    if (
        not re.fullmatch(r"[a-z0-9]+(?:[.-][a-z0-9]+)*", signup.get("name", ""))
        or not all(signup.get(key) for key in ("id", "alias_id", "rauthy_id", "verified_at"))
        or not re.fullmatch(r"[^@\s]+@[^@\s]+", signup.get("recovery_email", ""))
        or signup["recovery_email"].lower().rsplit("@", 1)[-1] in {DOMAIN, INGRESS}
    ):
        raise PilotError("Expected a completed signup with verified external recovery")


def activate(edge, pilot, hostname, signup, rauthy_key, issuer=ISSUER):
    approve_signup(signup)
    domains = assert_pilot(pilot, hostname)
    email = f"{signup['name']}@{DOMAIN}"
    account = request(
        issuer.rstrip("/") + "/users/email/" + urllib.parse.quote(email, safe=""),
        "API-Key " + rauthy_key.removeprefix("API-Key "),
    )
    if (
        account.get("id") != signup["rauthy_id"] or account.get("email") != email
        or not account.get("email_verified") or not account.get("enabled")
    ):
        raise PilotError("The enabled, verified Rauthy identity does not match signup")
    edge_domains = {domain["name"]: domain["id"] for domain in edge.get("Domain")}
    edge_route = singleton(edge, "MtaOutboundStrategy").get("route", {}).get("match", {})
    if not edge_domains.get(DOMAIN) or edge_domains.get(INGRESS) or edge_route.get("0") != ROUTE:
        raise PilotError("Expected the ingress route on the existing MX")
    forwarder = signup_forwarder(edge, signup, edge_domains.get(DOMAIN))
    description = "LeftHandDev account " + signup["id"]

    account_fields = {
        "@type": "User", "name": signup["name"], "domainId": domains[DOMAIN],
        "roles": {"@type": "User"}, "permissions": NO_SENDING,
        "quotas": {"maxDiskQuota": PILOT_QUOTA, "maxAppPasswords": 0, "maxApiKeys": 0}, "externalId": signup["rauthy_id"],
        "description": description,
        "aliases": {"0": {"enabled": True, "name": signup["name"], "domainId": domains[INGRESS]}},
    }
    accounts = [item for item in pilot.get("Account") if (
        item.get("name") == signup["name"] and item.get("domainId") == domains[DOMAIN]
    )]
    if not accounts:
        pilot.create("Account", account_fields)
    elif len(accounts) != 1 or any(
        accounts[0].get(key) != value for key, value in account_fields.items() if key != "aliases"
    ) or not any(
        alias["enabled"] and alias["name"] == signup["name"] and alias["domainId"] == domains[INGRESS]
        for alias in accounts[0].get("aliases", {}).values()
    ):
        raise PilotError("The pilot address belongs to a different or modified account")
    add_copy(edge, forwarder, signup)


def signup_forwarder(edge, signup, domain_id):
    forwarder = next(iter(edge.get("MailingList", ids=[signup["alias_id"]])), {})
    description = "LeftHandDev account " + signup["id"]
    if (
        not domain_id or forwarder.get("name") != signup["name"] or forwarder.get("domainId") != domain_id
        or forwarder.get("description") != description
        or forwarder.get("recipients", {}).get(signup["recovery_email"]) is not True
    ):
        raise PilotError("The signup forwarding address or recovery destination has changed")

    return forwarder


def remove_copy(edge, signup):
    approve_signup(signup)
    domain_id = next((domain["id"] for domain in edge.get("Domain") if domain["name"] == DOMAIN), None)
    forwarder = signup_forwarder(edge, signup, domain_id)
    ingress_address = f"{signup['name']}@{INGRESS}"
    if forwarder["recipients"].get(ingress_address) is True:
        edge.update("MailingList", forwarder["id"], {f"recipients/{ingress_address}": None})
    updated = signup_forwarder(edge, signup, domain_id)
    if ingress_address in updated["recipients"]:
        raise PilotError("The mailbox copy still exists")


def add_copy(edge, forwarder, signup):
    ingress_address = f"{signup['name']}@{INGRESS}"
    if forwarder["recipients"].get(ingress_address) is True:
        return
    edge.update("MailingList", forwarder["id"], {f"recipients/{ingress_address}": True})
    updated = edge.get("MailingList", ids=[forwarder["id"]])[0]
    if updated["recipients"].get(ingress_address) is not True:
        raise PilotError("The mail copy could not be verified")
    if updated["recipients"].get(signup["recovery_email"]) is not True:
        edge.update("MailingList", forwarder["id"], {f"recipients/{ingress_address}": None})
        raise PilotError("The recovery destination changed concurrently")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pilot-url", default="http://127.0.0.1:18742")
    parser.add_argument("--pilot-admin-file", type=Path)
    parser.add_argument("--pilot-host", default="pilot-jmap.lefthanddev.com")
    parser.add_argument("--edge-url", default="https://smtp.huffpalmer.fyi")
    parser.add_argument("--edge-admin-file", type=Path)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("initialize")
    route = commands.add_parser("install-edge-route")
    route.add_argument("--smtp-host", default="lhd-mail-pilot-stalwart")
    activation = commands.add_parser("activate")
    activation.add_argument("--signup-file", required=True, type=Path)
    activation.add_argument("--rauthy-read-key-file", required=True, type=Path)
    deactivate = commands.add_parser("remove-copy")
    deactivate.add_argument("--signup-file", required=True, type=Path)
    args = parser.parse_args()

    if args.command in {"initialize", "activate"} and not args.pilot_admin_file:
        parser.error("--pilot-admin-file is required")
    if args.command in {"install-edge-route", "activate", "remove-copy"} and not args.edge_admin_file:
        parser.error("--edge-admin-file is required")
    if args.command == "initialize":
        initialize(Stalwart(args.pilot_url, args.pilot_admin_file), args.pilot_host)
        print("Pilot authentication directory and mail domains configured.")
    elif args.command == "install-edge-route":
        install_edge_route(Stalwart(args.edge_url, args.edge_admin_file), args.smtp_host)
        print("Private relay route configured. Verify mail delivery before inviting users.")
    elif args.command == "remove-copy":
        remove_copy(Stalwart(args.edge_url, args.edge_admin_file), json.loads(args.signup_file.read_text()))
        print("Mailbox copy removed. Verified recovery forwarding remains configured.")
    else:
        if args.pilot_url.rstrip("/") == args.edge_url.rstrip("/"):
            parser.error("The pilot and edge endpoints must be different")
        activate(
            Stalwart(args.edge_url, args.edge_admin_file),
            Stalwart(args.pilot_url, args.pilot_admin_file),
            args.pilot_host, json.loads(args.signup_file.read_text()),
            args.rauthy_read_key_file.read_text().strip(),
        )
        print("Mailbox and mail copy configured. The pilot group can now be granted.")


if __name__ == "__main__":
    try:
        main()
    except (PilotError, OSError, ValueError) as error:
        sys.exit(str(error))
