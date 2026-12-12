#!/usr/bin/env python3
"""google-admin-read.py — read Google Workspace (users, licences, the company record) through Google's admin API.

WHY (approved build recmhJvRbtFWBqKHn, Kevin, 23 Oct 2026): Google asks for the password again 1 to 3 hours
after every Admin console (admin.google.com) sign-in, so no keep-warm visit can hold it. The robot signed in on
6, 7 (twice) and 8 Oct, and the 7 Oct Workspace review died partway when Google asked again. This reads the
same facts with no console: the Admin SDK Directory API (users, the customer record) and the Enterprise
License Manager API (licences), as the Content Engine's service account acting for the Workspace super admin
through domain-wide delegation.

Identity: the service account Google already trusts for the Content Engine's Drive uploads
(~/.config/od/gdrive_service_account.json, 0600, never in the repo). No new key. The super admin it acts for is
the one line in ~/.config/od/google_admin_subject (written at setup, after Kevin's one sign-in settles which
address it is). Token: an RS256 JWT with `sub` set to that admin, signed with openssl, as drive_api.py does.

READ ONLY. Every call is a GET, and request() refuses any other method before it reaches the network. The user
and customer scopes are Google's read-only ones. The licence scope (apps.licensing) is the only one Google
offers and it CAN change licences; this script never does, and the selftest proves no method but GET is sent.

What it cannot read (Google's own limits, checked 23 Oct 2026): price and bill amounts (resellers only) and plan
changes (console only).

  google-admin-read.py selftest      offline: the helpers, the paging and the GET-only rule
  google-admin-read.py users         live: every user (last sign-in, suspended, admin)
  google-admin-read.py licences      live: licences in use per plan
  google-admin-read.py customer      live: the company record
  google-admin-read.py check         live: all three; an empty user or licence list is a FAILURE, never
                                     "nothing found". Writes the result to STATUS and exits 1 on a failure.
                                     session-keepalive.py runs it each morning: while it passes, the Admin
                                     console is not visited, so no Admin sign-in is asked for a read.
"""
import base64, json, os, subprocess, sys, tempfile, time, urllib.error, urllib.parse, urllib.request
from datetime import datetime, timezone

KEY_FILE = os.path.expanduser("~/.config/od/gdrive_service_account.json")
SUBJECT_FILE = os.path.expanduser("~/.config/od/google_admin_subject")
STATUS = os.path.expanduser("~/knowledge-os/logs/google-admin/status.json")
SCOPES = (
    "https://www.googleapis.com/auth/admin.directory.user.readonly",
    "https://www.googleapis.com/auth/admin.directory.customer.readonly",
    "https://www.googleapis.com/auth/apps.licensing",   # Google has no read-only licence scope; used for GETs only
)
DIRECTORY = "https://admin.googleapis.com/admin/directory/v1"
LICENSING = "https://licensing.googleapis.com/apps/licensing/v1"
PRODUCTS = ("Google-Apps",)       # Google Workspace; every Workspace plan (Business Starter, Standard, Plus) is a SKU of it
MAX_PAGES = 200                   # a paging loop that never ends is a fault, not a big domain

_tok = {"value": None, "exp": 0}


class ReadOnlyError(RuntimeError):
    pass


# ---------- pure helpers (selftested) ----------

def b64url(b):
    return base64.urlsafe_b64encode(b).rstrip(b"=")


def jwt_claims(email, subject, token_uri, now):
    """Domain-wide delegation: the service account (iss) acts for the super admin (sub)."""
    if not subject or "@" not in subject:
        raise RuntimeError("no Workspace super admin set: write the address to %s" % SUBJECT_FILE)
    return {"iss": email, "sub": subject, "scope": " ".join(SCOPES), "aud": token_uri, "iat": now, "exp": now + 3600}


def paged(fetch, url, key):
    """Every item under KEY across all pages. FETCH(url) returns one page as a dict. A page with no KEY is an
    empty page only when Google says so by omitting it; a reply that is not a dict is an error."""
    out, page = [], None
    for _ in range(MAX_PAGES):
        sep = "&" if "?" in url else "?"
        r = fetch(url + (sep + urllib.parse.urlencode({"pageToken": page}) if page else ""))
        if not isinstance(r, dict):
            raise RuntimeError("google admin: a page that is not JSON from %s" % url[:90])
        out += r.get(key) or []
        page = r.get("nextPageToken")
        if not page:
            return out
    raise RuntimeError("google admin: more than %d pages from %s" % (MAX_PAGES, url[:90]))


def user_row(u):
    last = u.get("lastLoginTime") or ""
    return {"email": u.get("primaryEmail", ""), "lastSignIn": "" if last.startswith("1970-") else last,
            "suspended": bool(u.get("suspended")), "admin": bool(u.get("isAdmin"))}


def licence_counts(assignments):
    """{plan name: licences in use} from Enterprise License Manager assignments."""
    out = {}
    for a in assignments:
        name = a.get("skuName") or a.get("skuId") or "unknown plan"
        out[name] = out.get(name, 0) + 1
    return dict(sorted(out.items()))


def judge(users, licences):
    """(ok, why). Empty lists fail: a domain with a super admin has at least one user and one licence, so an
    empty answer means the read did not happen (wrong admin, scope not granted), never 'nothing found'."""
    if not users:
        return False, "no users came back"
    if not licences:
        return False, "no licences came back"
    return True, "%d users, %d licences" % (len(users), sum(licences.values()))


# ---------- auth and the one way out to the network ----------

def subject():
    try:
        return open(SUBJECT_FILE).read().strip()
    except OSError:
        return ""


def token(_now=time.time):
    if _tok["value"] and _now() < _tok["exp"] - 120:
        return _tok["value"]
    sa = json.load(open(KEY_FILE))
    now = int(_now())
    header = b64url(json.dumps({"alg": "RS256", "typ": "JWT"}, separators=(",", ":")).encode())
    claims = b64url(json.dumps(jwt_claims(sa["client_email"], subject(), sa["token_uri"], now), separators=(",", ":")).encode())
    signing = header + b"." + claims
    with tempfile.NamedTemporaryFile("w", delete=False) as kf:
        kf.write(sa["private_key"]); kp = kf.name
    try:
        sig = subprocess.run(["openssl", "dgst", "-sha256", "-sign", kp], input=signing, capture_output=True, check=True).stdout
    finally:
        os.remove(kp)
    body = urllib.parse.urlencode({"grant_type": "urn:ietf:params:oauth:grant-type:jwt-bearer",
                                   "assertion": (signing + b"." + b64url(sig)).decode()}).encode()
    try:
        r = json.load(urllib.request.urlopen(urllib.request.Request(sa["token_uri"], data=body), timeout=60))
    except urllib.error.HTTPError as ex:
        # unauthorized_client here means the delegation is not granted in the Admin console yet.
        raise RuntimeError("google token refused (%d): %s" % (ex.code, ex.read().decode()[:300]))
    _tok.update({"value": r["access_token"], "exp": now + int(r.get("expires_in", 3600))})
    return _tok["value"]


def request(method, url, _open=None, _token=None):
    """The ONLY network call in this file. GET only: any other method is refused before anything is sent."""
    if method != "GET":
        raise ReadOnlyError("google-admin-read.py only reads: %s refused" % method)
    req = urllib.request.Request(url, method="GET", headers={"Authorization": "Bearer " + (_token or token)()})
    try:
        with (_open or urllib.request.urlopen)(req, timeout=60) as r:
            return json.load(r)
    except urllib.error.HTTPError as ex:
        raise RuntimeError("google admin GET %s -> %d: %s" % (url[:90], ex.code, ex.read().decode()[:300]))


def get(url):
    return request("GET", url)


# ---------- reads ----------

def read_customer(fetch=get):
    c = fetch(DIRECTORY + "/customers/my_customer")
    if not isinstance(c, dict) or not c.get("id"):
        raise RuntimeError("google admin: the customer record came back without an id")
    return {"id": c["id"], "domain": c.get("customerDomain", ""), "created": c.get("customerCreationTime", ""),
            "org": (c.get("postalAddress") or {}).get("organizationName", "")}


def read_users(fetch=get):
    q = urllib.parse.urlencode({"customer": "my_customer", "maxResults": 500, "orderBy": "email",
                                "fields": "nextPageToken,users(primaryEmail,lastLoginTime,suspended,isAdmin)"})
    return [user_row(u) for u in paged(fetch, DIRECTORY + "/users?" + q, "users")]


def read_licences(customer_id, fetch=get):
    assignments = []
    for product in PRODUCTS:
        q = urllib.parse.urlencode({"customerId": customer_id, "maxResults": 1000})
        assignments += paged(fetch, "%s/product/%s/users?%s" % (LICENSING, urllib.parse.quote(product), q), "items")
    return licence_counts(assignments)


def write_status(row, path=None):
    path = path or STATUS
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w") as fh:
        json.dump(row, fh, indent=1)
    os.replace(tmp, path)


def cmd_check(fetch=get, status_path=None, quiet=False):
    row = {"at": datetime.now(timezone.utc).isoformat(), "ok": False}
    try:
        cust = read_customer(fetch)
        users = read_users(fetch)
        lic = read_licences(cust["id"], fetch)
        ok, why = judge(users, lic)
        row.update({"ok": ok, "why": why, "users": len(users), "licences": lic, "domain": cust["domain"]})
    except Exception as e:                                  # noqa: BLE001
        row["why"] = str(e)[:400]
    write_status(row, status_path)
    if not quiet:
        print(json.dumps(row, indent=1))
    return 0 if row["ok"] else 1


# ---------- selftest ----------

def selftest():
    bad = []

    def eq(name, want, got):
        if want != got:
            bad.append((name, want, got))

    c = jwt_claims("sa@x.iam.gserviceaccount.com", "admin@example.com", "https://oauth2/token", 100)
    eq("claims sub", "admin@example.com", c["sub"])
    eq("claims exp", 3700, c["exp"])
    eq("claims scopes", list(SCOPES), c["scope"].split(" "))
    eq("user scope read-only", True, all(s.endswith(".readonly") for s in SCOPES if "directory" in s))
    try:
        jwt_claims("sa@x", "", "t", 1); bad.append(("no subject refused", "error", "claims"))
    except RuntimeError:
        pass

    # Paging follows every token and never drops a page.
    pages = {"u": {"users": [{"primaryEmail": "a@x"}], "nextPageToken": "p2"},
             "u?pageToken=p2": {"users": [{"primaryEmail": "b@x"}]}}
    eq("paged", ["a@x", "b@x"], [u["primaryEmail"] for u in paged(lambda url: pages[url], "u", "users")])
    try:
        paged(lambda url: {"users": [], "nextPageToken": "again"}, "u", "users"); bad.append(("endless pages", "error", "list"))
    except RuntimeError:
        pass
    try:
        paged(lambda url: "oops", "u", "users"); bad.append(("non-JSON page", "error", "list"))
    except RuntimeError:
        pass

    eq("user row never signed in", "", user_row({"primaryEmail": "a@x", "lastLoginTime": "1970-01-01T00:00:00.000Z"})["lastSignIn"])
    eq("licence counts", {"Business Standard": 2, "Business Starter": 1},
       licence_counts([{"skuName": "Business Standard"}, {"skuName": "Business Starter"}, {"skuName": "Business Standard"}]))
    eq("judge empty users", False, judge([], {"x": 1})[0])
    eq("judge empty licences", False, judge([{"email": "a"}], {})[0])
    eq("judge ok", True, judge([{"email": "a"}], {"x": 1})[0])

    # GET only: every other method is refused before the network is touched.
    sent = []
    for m in ("POST", "PUT", "PATCH", "DELETE"):
        try:
            request(m, "https://x", _open=lambda *a, **k: sent.append(m), _token=lambda: "t")
            bad.append(("refuses " + m, "ReadOnlyError", "sent"))
        except ReadOnlyError:
            pass
    eq("nothing sent for a write", [], sent)

    # A full check over a fake Google, recording every method the reads use.
    methods = []

    def fake_fetch(url):
        methods.append("GET")
        if "/customers/" in url:
            return {"id": "C0abc", "customerDomain": "example.com"}
        if "/users?" in url and "licensing" not in url:
            return {"users": [{"primaryEmail": "a@example.com", "isAdmin": True}]}
        return {"items": [{"skuName": "Business Standard"}]}
    tmp = tempfile.mkdtemp()
    code = cmd_check(fake_fetch, os.path.join(tmp, "s.json"), quiet=True)
    st = json.load(open(os.path.join(tmp, "s.json")))
    eq("check passes", (0, True, 1), (code, st["ok"], st["users"]))
    eq("check reads only", {"GET"}, set(methods))
    code = cmd_check(lambda url: {"id": "C0abc"} if "/customers/" in url else {}, os.path.join(tmp, "e.json"), quiet=True)
    eq("empty answer fails the check", (1, False), (code, json.load(open(os.path.join(tmp, "e.json")))["ok"]))

    if bad:
        for b in bad:
            print("FAIL", b)
        return 1
    print("selftest ok")
    return 0


def main(argv):
    cmd = argv[1] if len(argv) > 1 else ""
    if cmd == "selftest":
        return selftest()
    if cmd == "check":
        return cmd_check()
    if cmd == "customer":
        print(json.dumps(read_customer(), indent=1)); return 0
    if cmd == "users":
        print(json.dumps(read_users(), indent=1)); return 0
    if cmd == "licences":
        print(json.dumps(read_licences(read_customer()["id"]), indent=1)); return 0
    print(__doc__)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv))
