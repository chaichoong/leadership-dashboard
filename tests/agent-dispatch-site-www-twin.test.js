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
         "www.example.info": {"label": "Example Info (no sign-in page)", "login": True}}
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
