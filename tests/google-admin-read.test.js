// Approved build recmhJvRbtFWBqKHn (Kevin, 23 Oct 2026): read Google Admin through the admin API, so the
// robot stops asking Kevin to sign in. Google asks for the Admin console password again 1 to 3 hours after
// every sign-in, so no keep-warm visit can hold it. These drive the real functions: the reader's GET-only
// rule and its empty-answer rule (scripts/google-admin-read.py), and the morning keep-alive skipping the
// console only while the reader passes (scripts/session-keepalive.py cmd_run).
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPTS = join(ROOT, 'scripts');

function py(script, args = []) {
  const out = execFileSync('python3', ['-c', script, SCRIPTS, ...args], { encoding: 'utf8' });
  return JSON.parse(out.split('---JSON---')[1]);
}

const LOAD_READER = `
import importlib.util, json, os, sys, tempfile
S = sys.argv[1]
spec = importlib.util.spec_from_file_location("gar", os.path.join(S, "google-admin-read.py"))
gar = importlib.util.module_from_spec(spec); spec.loader.exec_module(gar)
`;

describe('google-admin-read.py', () => {
  it('passes its own selftest', () => {
    const out = execFileSync('python3', [join(SCRIPTS, 'google-admin-read.py'), 'selftest'], { encoding: 'utf8' });
    expect(out).toContain('selftest ok');
  });

  it('refuses every method but GET before anything is sent', () => {
    const r = py(LOAD_READER + `
sent, refused = [], []
for m in ("POST", "PUT", "PATCH", "DELETE"):
    try:
        gar.request(m, "https://licensing.googleapis.com/x", _open=lambda *a, **k: sent.append(m), _token=lambda: "t")
    except gar.ReadOnlyError:
        refused.append(m)
print("---JSON---"); print(json.dumps({"sent": sent, "refused": refused}))
`);
    expect(r.sent).toEqual([]);
    expect(r.refused).toEqual(['POST', 'PUT', 'PATCH', 'DELETE']);
  });

  it('acts for the super admin through domain-wide delegation, user and customer scopes read-only', () => {
    const r = py(LOAD_READER + `
c = gar.jwt_claims("content-engine@x.iam.gserviceaccount.com", "admin@example.com", "https://oauth2.googleapis.com/token", 0)
print("---JSON---"); print(json.dumps(c))
`);
    expect(r.sub).toBe('admin@example.com');
    const scopes = r.scope.split(' ');
    expect(scopes).toContain('https://www.googleapis.com/auth/admin.directory.user.readonly');
    expect(scopes).toContain('https://www.googleapis.com/auth/admin.directory.customer.readonly');
    expect(scopes).toContain('https://www.googleapis.com/auth/apps.licensing');
    expect(scopes.filter((s) => s.includes('directory') && !s.endsWith('.readonly'))).toEqual([]);
  });

  it('reads every page of users and licences, and counts licences per plan', () => {
    const r = py(LOAD_READER + `
calls = []
def fetch(url):
    calls.append(url)
    if "/customers/my_customer" in url:
        return {"id": "C0abc", "customerDomain": "example.com"}
    if "licensing" in url:
        if "pageToken=L2" in url:
            return {"items": [{"skuName": "Business Starter"}]}
        return {"items": [{"skuName": "Business Standard"}, {"skuName": "Business Standard"}], "nextPageToken": "L2"}
    if "pageToken=U2" in url:
        return {"users": [{"primaryEmail": "c@example.com", "suspended": True}]}
    return {"users": [{"primaryEmail": "a@example.com", "isAdmin": True, "lastLoginTime": "2026-12-01T09:00:00.000Z"},
                      {"primaryEmail": "b@example.com"}], "nextPageToken": "U2"}
d = tempfile.mkdtemp(); p = os.path.join(d, "status.json")
code = gar.cmd_check(fetch, p, quiet=True)
print("---JSON---"); print(json.dumps({"code": code, "status": json.load(open(p)),
      "users": gar.read_users(fetch), "licensingUsesCustomerId": any("customerId=C0abc" in u for u in calls if "licensing" in u)}))
`);
    expect(r.code).toBe(0);
    expect(r.status.ok).toBe(true);
    expect(r.status.users).toBe(3);
    expect(r.status.licences).toEqual({ 'Business Standard': 2, 'Business Starter': 1 });
    expect(r.users.map((u) => u.email)).toEqual(['a@example.com', 'b@example.com', 'c@example.com']);
    expect(r.users[0]).toMatchObject({ admin: true, lastSignIn: '2026-12-01T09:00:00.000Z' });
    expect(r.users[2].suspended).toBe(true);
    expect(r.licensingUsesCustomerId).toBe(true);
  });

  it('an empty list is a failure, never "nothing found"', () => {
    const r = py(LOAD_READER + `
d = tempfile.mkdtemp()
out = {}
for name, fetch in (("noUsers", lambda u: {"id": "C0abc"} if "/customers/" in u else ({"items": [{"skuName": "X"}]} if "licensing" in u else {})),
                    ("noLicences", lambda u: {"id": "C0abc"} if "/customers/" in u else ({} if "licensing" in u else {"users": [{"primaryEmail": "a@x"}]})),
                    ("refused", lambda u: (_ for _ in ()).throw(RuntimeError("google token refused (401): unauthorized_client")))):
    p = os.path.join(d, name + ".json")
    code = gar.cmd_check(fetch, p, quiet=True)
    out[name] = {"code": code, **json.load(open(p))}
print("---JSON---"); print(json.dumps(out))
`);
    expect(r.noUsers).toMatchObject({ code: 1, ok: false, why: 'no users came back' });
    expect(r.noLicences).toMatchObject({ code: 1, ok: false, why: 'no licences came back' });
    expect(r.refused.code).toBe(1);
    expect(r.refused.ok).toBe(false);
    expect(r.refused.why).toContain('unauthorized_client');
  });
});

describe('key-register.py knows the reader\'s files', () => {
  it('lists the super admin file as a setting and names the reader on the service account key', () => {
    const r = py(`
import importlib.util, json, os, sys
S = sys.argv[1]; sys.path.insert(0, S)
spec = importlib.util.spec_from_file_location("kr", os.path.join(S, "key-register.py"))
kr = importlib.util.module_from_spec(spec); spec.loader.exec_module(kr)
print("---JSON---"); print(json.dumps({"subject": kr.CATALOGUE.get("google_admin_subject"),
      "sa": kr.CATALOGUE["gdrive_service_account.json"]["purpose"]}))
`);
    expect(r.subject).toMatchObject({ kind: 'setting', service: 'Google Workspace' });
    expect(r.sa).toContain('google-admin-read.py');
  });
});

// The morning keep-alive over two sites, with the browser and the Airtable reads stubbed. Returns which
// sites the robot browser visited and what status.json recorded.
const RUN_KEEPALIVE = `
import importlib.util, io, contextlib, json, os, sys, tempfile
S = sys.argv[1]; mode = sys.argv[2]
sys.path.insert(0, S)
spec = importlib.util.spec_from_file_location("ka", os.path.join(S, "session-keepalive.py"))
ka = importlib.util.module_from_spec(spec); spec.loader.exec_module(ka)
d = tempfile.mkdtemp(); ka.STATE_DIR = d; ka.STATUS = os.path.join(d, "status.json")
ka.load_sites = lambda: {"admin.google.com": {"label": "admin.google.com", "login": True, "loginUrl": "https://admin.google.com/"},
                         "www.edfenergy.com": {"label": "EDF", "login": True, "loginUrl": "https://www.edfenergy.com/"}}
visits = []
def read_site(host, entry, **k):
    visits.append(host); return {"site": host, "signedIn": True, "url": entry["loginUrl"]}
ka.read_site = read_site
ka.job_signins = lambda: ({}, [])
ka.waiting_groups = lambda: []
ka.store_faults = lambda since: []
class R:
    def __init__(self, code, out): self.returncode, self.stdout, self.stderr = code, out, ""
replies = {"pass": R(0, '{"ok": true, "why": "3 users, 3 licences"}'), "fail": R(1, '{"ok": false, "why": "no users came back"}')}
ran = []
real = ka.api_route
ka.api_route = lambda host, run=None: real(host, lambda argv, **k: (ran.append(argv[1:]), replies[mode])[1])
buf = io.StringIO()
with contextlib.redirect_stdout(buf):
    code = ka.cmd_run(dry_run=False)
print("---JSON---"); print(json.dumps({"code": code, "visits": visits, "ran": ran, "sites": json.load(open(ka.STATUS))["sites"]}))
`;

describe('session-keepalive.py and the Admin API route', () => {
  it('skips the Admin console visit while the API reader passes', () => {
    const r = py(RUN_KEEPALIVE, ['pass']);
    expect(r.ran).toEqual([[join(SCRIPTS, 'google-admin-read.py'), 'check']]);
    expect(r.visits).toEqual(['www.edfenergy.com']);
    expect(r.sites['admin.google.com']).toMatchObject({ state: 'api', api: '3 users, 3 licences' });
    expect(r.sites['www.edfenergy.com'].state).toBe('signed-in');
  });

  it('falls back to the console visit when the API reader fails, and says why', () => {
    const r = py(RUN_KEEPALIVE, ['fail']);
    expect(r.visits).toEqual(['admin.google.com', 'www.edfenergy.com']);
    expect(r.sites['admin.google.com']).toMatchObject({ state: 'signed-in', apiFailed: 'no users came back' });
  });
});

// Round-2 send-back (12 Dec 2026): the keep-alive wrote state 'api', but estate-status.py's sign-ins
// panel only took signed-in / unproven / signed-out / bot-check, fell back to the old robot checks and
// left a Sign in button on Google Admin. An 'api' line must win, and say it needs no sign-in.
describe('estate-status.py shows an API-read site as needing no sign-in', () => {
  const run = (keepState) => py(`
import importlib.util, json, os, sys
from datetime import datetime, timezone
S = sys.argv[1]
spec = importlib.util.spec_from_file_location("es", os.path.join(S, "estate-status.py"))
es = importlib.util.module_from_spec(spec); spec.loader.exec_module(es)
host = "admin.google.com"
src = {"targets": [{"label": "Google Admin", "host": host, "url": "https://admin.google.com/", "profile": "default"}],
       "sites": {host: {"login": True, "loginUrl": "https://admin.google.com/"}},
       "keepalive": {"at": "2026-12-12T06:40:00+00:00", "sites": {host: {"state": sys.argv[2]}}},
       # An older robot check that found it signed out: the stale state the panel fell back to.
       "ledger": [{"at": "2026-12-11T09:00:00Z", "cmd": "session", "site": host, "signedIn": False}]}
now = datetime(2026, 12, 12, 8, 0, tzinfo=timezone.utc)
p = es.signin_payload(now, src)
row = es.robot_signins_row(now, src)
print("---JSON---"); print(json.dumps({"line": p["lines"][0], "detail": row["detail"]}))`, [keepState]);

  it('the keep-alive api state wins over an older signed-out check', () => {
    const r = run('api');
    expect(r.line.state).toBe('api');
    expect(r.line.how).toBe('admin API read');
    expect(r.line.at).toMatch(/^2026-12-12T06:40/);
    expect(r.detail).toContain('0 signed out');
    expect(r.detail).toContain('1 read through the API with no sign-in (Google Admin)');
  });

  it('control: a signed-out keep-alive still shows signed out', () => {
    expect(run('signed-out').line.state).toBe('signed-out');
  });
});
