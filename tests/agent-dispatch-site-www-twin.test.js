import { describe, it, expect } from 'vitest';
import { execFileSync } from 'child_process';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
// DISPATCH_PY points a back-test at an older copy of the dispatcher.
const DISPATCH = process.env.DISPATCH_PY ? resolve(process.env.DISPATCH_PY) : resolve(ROOT, 'scripts/agent-dispatch.py');

// ONE SITE, TWO SPELLINGS (fix 6, 3 Dec 2026). A SITE wall was raised twice on a bare host while the
// same host with "www." sat on the robot's list, signed in: Kevin was asked to add a site the robot
// already had. A host and the same host with or without its leading "www." are one site, at the wall
// (cmd_block refuses it and names the listed entry) and at the sweep (blocker_clear_reason clears an
// open wall). Nothing wider: the registrable-domain fallback stays removed (finding 1496), so a sibling
// sub-domain is still a true SITE wall. Invented hosts only (example.com, example.net): the repo is public.
// Harness copied from tests/agent-dispatch-blockers.test.js: Airtable stubbed, every write in WRITES.
function py(snippet) {
  const script = `
import importlib.util, json, sys, io, contextlib
from datetime import datetime, timezone, timedelta
spec = importlib.util.spec_from_file_location('d', ${JSON.stringify(DISPATCH)})
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
# The fixture holder is an AI agent: since fix 4 (2 Dec 2026) a wake never touches a task a person holds.
m.ALL_AGENTS.setdefault("recAgentAaaaaaaaa", dict(next(v for v in m.ALL_AGENTS.values() if v.get("agent") == "worker-builder")))
AF = m.AF
TASKS, WRITES, LEDGER = {}, [], []
def rec(i, notes="", status="Today", outcome="", name="INSURANCE: test task", approved_at=""):
    # An agent is always named on a task it blocks (8 Oct 2026: a SIGN-IN or SITE wall with no agent
    # to own its card is refused).
    TASKS[i] = {"id": i, "fields": {AF["notes"]: notes, AF["status"]: status, AF["approvalOutcome"]: outcome,
                                      AF["name"]: name, AF["approvedAt"]: approved_at,
                                      AF["teamMember"]: ["recAgentAaaaaaaaa"]}}
    return TASKS[i]
def _get(i): return json.loads(json.dumps(TASKS[i]))
def _patch(i, fields):
    WRITES.append({"task": i, "fields": fields})
    TASKS[i]["fields"].update(fields)
m.get_task = _get
m.patch_task = _patch
m.ledger_append = lambda t, e, *a, **k: LEDGER.append([t, e])
SITES = {"www.example.com": {"label": "Example", "login": True, "loginUrl": "https://www.example.com/login"},
         "example.org": {"label": "Example Org", "login": True, "loginUrl": "https://example.org/signin"},
         "login.example.net": {"label": "Example Net", "login": True, "loginUrl": "https://login.example.net/"},
         "www.example.info": {"label": "Example Info (no sign-in page)", "login": True},
         # Reverse case: the www. spelling is listed with NO sign-in page, the bare host has one.
         "www.example.biz": {"label": "Example Biz (no page)", "login": True},
         "example.biz": {"label": "Example Biz", "login": True, "loginUrl": "https://example.biz/login"},
         # A twin kept on per-profile sign-ins, with no top-level sign-in page.
         "www.example.co": {"label": "Example Co", "login": True,
                            "profiles": [{"profile": "flat-a", "loginUrl": "https://www.example.co/a/login"},
                                         {"profile": "flat-b", "loginUrl": "https://www.example.co/b/login"}]},
         # An internationalised www. entry, listed in its plain-letter xn-- spelling.
         "www.xn--bcher-kva.example": {"label": "Buecher", "login": True, "loginUrl": "https://www.xn--bcher-kva.example/login"}}
m.load_login_sites = lambda: SITES
m.BROWSER_LEDGER = "/nonexistent/od-test-browser-ledger.jsonl"   # never the live robot's log
m.ledger_last_events = lambda: {}   # never the live intent ledger
m.finding_details = lambda: {}     # never the live findings queue
class A:
    def __init__(self, **kw): self.__dict__.update(kw)
def run(fn, args):
    out, err = io.StringIO(), None
    try:
        with contextlib.redirect_stdout(out):
            fn(A(**args))
    except SystemExit as e:
        err = str(e)
    return {"out": out.getvalue(), "err": err}
def notes(i): return TASKS[i]["fields"][AF["notes"]]
${snippet}
`;
  return JSON.parse(execFileSync('python3', ['-c', script], { encoding: 'utf8' }));
}


const SITE = (subject) => `run(m.cmd_block, {"task": "t1", "kind": "SITE", "subject": "${subject}", "why": "The page is not on the robot's list.", "finding": None})`;

describe('cmd_block: a SITE wall on the other spelling of a listed host is refused', () => {
  it('example.com is refused while www.example.com is listed, naming the entry and the SIGN-IN route, and nothing is written', () => {
    const r = py(`
rec("t1")
res = ${SITE('https://example.com/account')}
print(json.dumps({"err": res["err"], "writes": WRITES, "b": m.task_blocker(notes("t1"))}))`);
    expect(r.err).toMatch(/refusing a SITE wall on example\.com: it is the same site as www\.example\.com/);
    expect(r.err).toMatch(/entry www\.example\.com/);
    expect(r.err).toMatch(/agent-browser\.js session --site www\.example\.com/);
    expect(r.err).toMatch(/--kind SIGN-IN --subject www\.example\.com/);
    expect(r.writes).toEqual([]);
    expect(r.b).toBeNull();
  });

  it('CONTROL, the other way round: www.example.org is refused while example.org is listed (already the browser rule: www. is a sub-domain)', () => {
    const r = py(`
rec("t1")
res = ${SITE('www.example.org')}
print(json.dumps({"err": res["err"], "writes": WRITES}))`);
    expect(r.err).toMatch(/www\.example\.org IS on the robot's list with a sign-in page \(example\.org\)/);
    expect(r.writes).toEqual([]);
  });

  it('CONTROL: a sibling sub-domain is still a true SITE wall (no registrable-domain match, finding 1496)', () => {
    const r = py(`
rec("t1")
res = ${SITE('refund.example.net')}
print(json.dumps({"err": res["err"], "b": m.task_blocker(notes("t1"))}))`);
    expect(r.err).toBeNull();
    expect(r.b).toMatchObject({ kind: 'SITE', subject: 'refund.example.net' });
  });

  it('CONTROL: a twin listed with no sign-in page does not refuse the wall', () => {
    const r = py(`
rec("t1")
res = ${SITE('example.info')}
print(json.dumps({"err": res["err"], "b": m.task_blocker(notes("t1"))}))`);
    expect(r.err).toBeNull();
    expect(r.b).toMatchObject({ kind: 'SITE', subject: 'example.info' });
  });
});

describe('the sweep clears an open SITE wall whose www twin is on the list', () => {
  it('blocker_clear_reason names the listed twin; a sibling sub-domain and an unlisted host stay open', () => {
    const r = py(`
b = lambda s: {"kind": "SITE", "subject": s, "since": "2026-11-01T10:00:00Z"}
print(json.dumps({"bare": m.blocker_clear_reason(b("example.com"), SITES, {}),
                  "www": m.blocker_clear_reason(b("www.example.org"), SITES, {}),
                  "sibling": m.blocker_clear_reason(b("refund.example.net"), SITES, {}),
                  "other": m.blocker_clear_reason(b("example.test"), SITES, {})}))`);
    expect(r.bare).toMatch(/^www\.example\.com \(the same site as example\.com\) is on the robot's list/);
    expect(r.bare).toMatch(/do the work at www\.example\.com/);
    expect(r.www).toMatch(/^www\.example\.org is on the robot's list now/);
    expect(r.sibling).toBe('');
    expect(r.other).toBe('');
  });
});

describe('www_twin is exactly one leading "www." on or off', () => {
  it('adds or removes it, and never makes a twin of a bare top-level name', () => {
    const r = py(`
print(json.dumps([m.www_twin(h) for h in ["example.com", "WWW.Example.com", "www.com", "com", "", "www2.example.com"]]))`);
    expect(r).toEqual(['www.example.com', 'example.com', '', '', '', 'www.www2.example.com']);
  });
});

describe('attack on PR 1079: the cases the first build left untested', () => {
  // The merge gate caught this one (tests/agent-dispatch-kevin-tried.test.js, 8 Oct 2026): a spelling
  // that has its OWN entry on the list was listed on purpose as its own site (public reads, no sign-in
  // page), so a SITE wall on it is a true ask and the twin rule stays out of it, at the wall and at the sweep.
  it('a spelling with its OWN entry on the list is its own site: the wall is recorded, and the sweep leaves it open', () => {
    const r = py(`
rec("t1")
res = ${SITE('www.example.biz')}
twin = m.site_reachable_www_twin("www.example.biz", SITES)
clear = m.blocker_clear_reason({"kind": "SITE", "subject": "www.example.biz"}, SITES, {})
print(json.dumps({"err": res["err"], "wall": m.task_blocker(notes("t1")) is not None, "twin": list(twin), "clear": clear}))`);
    expect(r.err).toBeNull();
    expect(r.wall).toBe(true);
    expect(r.twin).toEqual(['', '']);
    expect(r.clear).toBe('');                                     // the sweep leaves it open
  });

  it('a twin kept on profiles (no top-level page) refuses, names each profile, and the SIGN-IN it prints is accepted', () => {
    const r = py(`
rec("t1")
res = ${SITE('example.co')}
nxt = run(m.cmd_block, {"task": "t1", "kind": "SIGN-IN", "subject": "www.example.co", "why": "Signed out when I looked.", "finding": None, "profile": "flat-a"})
print(json.dumps({"err": res["err"], "next": nxt["err"], "b": m.task_blocker(notes("t1"))}))`);
    expect(r.err).toMatch(/refusing a SITE wall on example\.co: it is the same site as www\.example\.co/);
    expect(r.err).toMatch(/--kind SIGN-IN --subject www\.example\.co --profile <flat-a \| flat-b> --why/);
    expect(r.next).toBeNull();                                   // the next step the refusal names goes through
    expect(r.b).toMatchObject({ kind: 'SIGN-IN', subject: 'www.example.co', profile: 'flat-a' });
  });

  it('an internationalised name is judged in the spelling the wall is saved under, so raise and sweep agree', () => {
    const r = py(`
rec("t1")
res = ${SITE('bücher.example')}
saved = m.robot_step_host({"subject": "bücher.example"})
sweep = m.blocker_clear_reason({"kind": "SITE", "subject": saved, "since": "2026-11-01T10:00:00Z"}, SITES, {})
print(json.dumps({"err": res["err"], "writes": WRITES, "saved": saved, "sweep": sweep}))`);
    expect(r.saved).toBe('xn--bcher-kva.example');
    expect(r.sweep).toMatch(/^www\.xn--bcher-kva\.example \(the same site as xn--bcher-kva\.example\)/);
    expect(r.err).toMatch(/refusing a SITE wall on xn--bcher-kva\.example: it is the same site as www\.xn--bcher-kva\.example/);
    expect(r.writes).toEqual([]);                                // no wall the next sweep would clear
  });

  it('a trailing dot on the subject never prints a doubled dot', () => {
    const r = py(`
rec("t1")
res = ${SITE('example.com.')}
sweep = m.blocker_clear_reason({"kind": "SITE", "subject": "example.com.", "since": "2026-11-01T10:00:00Z"}, SITES, {})
print(json.dumps({"err": res["err"], "sweep": sweep}))`);
    expect(r.err).toMatch(/refusing a SITE wall on example\.com: /);
    expect(r.err).not.toMatch(/example\.com\.\./);    // the "..." in --why is the placeholder
    expect(r.sweep).toMatch(/the same site as example\.com\)/);
    expect(r.sweep).not.toMatch(/example\.com\./);
  });

  it('the sweep wakes an open SITE wall whose twin is listed, through blockers_scan', () => {
    const r = py(`
NOW = datetime(2026, 11, 26, 12, 0, tzinfo=timezone.utc)
def openline(kind, subj, since):
    return f"[x — agent] BLOCKER OPEN ({kind} {subj}): why Fix: f [since {since}]"
rec("twin", openline("SITE", "example.com", "2026-11-25T10:00:00.000Z"), outcome="Approved as-is", approved_at="2026-11-20T10:00:00.000Z")
rec("sibling", openline("SITE", "refund.example.net", "2026-11-25T10:00:00.000Z"), status="Upcoming")
def q(formula, max_records=None, minimal=False):
    if formula.startswith("NOT("):
        return []
    want_done = formula.startswith("AND({Status}='Completed'")
    return [json.loads(json.dumps(t)) for t in TASKS.values() if (t["fields"][AF["status"]] == "Completed") == want_done]
m.query_tasks = q
m.finding_states = lambda: {}
res = m.blockers_scan(sweep=True, now=NOW)
f = TASKS["twin"]["fields"]
print(json.dumps({"woken": sorted(w["task"] for w in res["woken"]), "still": sorted(w["task"] for w in res["open"]),
                  "b": m.task_blocker(f[AF["notes"]]), "outcome": f[AF["approvalOutcome"]],
                  "note": f[AF["notes"]].split("\\n\\n")[-1]}))`);
    expect(r.woken).toEqual(['twin']);
    expect(r.still).toEqual(['sibling']);                         // a sibling sub-domain stays a true wall
    expect(r.b).toBeNull();
    expect(r.outcome).toBe('Approved as-is');                     // his verdict is kept
    expect(r.note).toMatch(/BLOCKER CLEARED \(SITE example\.com\): www\.example\.com \(the same site as example\.com\) is on the robot's list/);
  });
});
