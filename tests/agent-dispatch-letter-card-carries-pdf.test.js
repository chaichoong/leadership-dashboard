// A LETTER CARD CARRIES ITS LETTER (Kevin, 1 Dec 2026). Since PR 1053 send-letter.py posts only the PDF on the card
// whose file name is the DOCUMENT's, the copy Kevin could open before he approved. A POST card submitted without
// that copy could never be posted and would come back to him a second time, so submit refuses it with the exact
// --attach (scripts/agent-dispatch.py post_letter_problem).
//
// These drive the real cmd_submit; only Airtable is swapped for an in-memory board. Every name and address is
// invented.
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DISPATCH = resolve(ROOT, 'scripts/agent-dispatch.py');
const T = 'recLETTERCARD0001';
const AGENT = 'recJ8J8idWE8d97tH';      // AI Customer Service (RESPONSE_REC_ID)
const NAME = 'Post the key return letter to Example Lettings';
const TRACK = 'TRACK RECORD: none found (searched tasks + Gmail for email lettings@example-agent.test)\n\n';
const PLAIN_TASK = 'The letting agent needs a letter saying the flat keys are back.';
const PLAIN_APPROVE = 'The robot posts the one letter to the letting agent.';

function run(steps) {
  const cfg = { steps, T, AGENT, NAME, PLAIN_TASK, PLAIN_APPROVE };
  const script = `
import importlib.util, json, os, io, sys, types, tempfile, contextlib
from datetime import datetime, timedelta, timezone
spec = importlib.util.spec_from_file_location('d', ${JSON.stringify(DISPATCH)})
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
cfg = json.loads(${JSON.stringify(JSON.stringify(cfg))})
AF, T = m.AF, cfg["T"]
NOW = datetime.now(timezone.utc)
iso = lambda d: d.strftime("%Y-%m-%dT%H:%M:%S.000Z")
m.STATE_DIR = tempfile.mkdtemp()
os.environ.pop(m.RUN_QUEUE_ENV, None)
store = {AF["name"]: cfg["NAME"], AF["description"]: "", AF["status"]: "Today", AF["notes"]: "",
         AF["teamMember"]: [cfg["AGENT"]], AF["sentForApprovalBy"]: [], AF["agentOutput"]: "",
         AF["approvalOutcome"]: None, AF["approvalFeedback"]: None, AF["approvedAt"]: None,
         AF["taskType"]: "Correspondence", AF["plainSummary"]: "", AF["feedbackHistory"]: ""}
writes = []
def get_task(i):
    return {"id": i, "createdTime": iso(NOW - timedelta(days=2)), "fields": dict(store)}
def patch(i, f):
    writes.append(dict(f)); store.update(f); return {}
def query_records(table, formula=None, fields=None, max_records=None):
    return []
m.get_task, m.patch_task, m.query_records = get_task, patch, query_records
m.upload_attachment = lambda tid, path: os.path.basename(path)
m.supersede_attachments = lambda tid, names: []
m.fetch_role_roster = lambda: {k: {"status": "Live", "dispatchable": True} for k in m.ROLE_AGENTS}
m.history = lambda **kw: {"terms": ["email x"], "searched": ["tasks", "Gmail"], "entries": [], "notes": []}
results = []
def call(fn, ns):
    out, err, code = io.StringIO(), io.StringIO(), 0
    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
        try:
            fn(ns)
        except SystemExit as e:
            code = e.code if isinstance(e.code, int) else 1
            err.write(str(e.code))
    return {"code": code, "out": out.getvalue(), "err": err.getvalue()}
work = tempfile.mkdtemp()
for st in cfg["steps"]:
    r = {"op": st["op"]}
    if st["op"] == "submit":
        path = os.path.join(work, T + ".md"); open(path, "w").write(st["output"].replace("@WORK@", work))
        attach = []
        for a in st.get("attach") or []:
            p = os.path.join(work, a); open(p, "wb").write(b"%PDF-1.4 invented letter"); attach.append(p)
        before = len(writes)
        r.update(call(m.cmd_submit, types.SimpleNamespace(task=T, agent=st.get("agent", cfg["AGENT"]),
                 type=st.get("type", "Correspondence"), output_file=path, tier1=st.get("tier1", False),
                 attach=attach or None, plain_task=st.get("plainTask", cfg["PLAIN_TASK"]),
                 plain_approve=st.get("plainApprove", cfg["PLAIN_APPROVE"]))))
        r["wrote"] = len(writes) - before
    r["status"] = m.sel(store[AF["status"]])
    r["notes"] = store[AF["notes"]]
    results.append(r)
print("@@@" + json.dumps(results))
`;
  const raw = execFileSync('python3', ['-c', script], { encoding: 'utf8', env: { ...process.env, SIGNIN_SKIP_WALK: '1' } });
  return JSON.parse(raw.slice(raw.indexOf('@@@') + 3));
}

describe('a letter card carries its letter', () => {
  const post = (doc) => 'POST:\nExample Lettings Ltd\n1 Example Street\nExampletown\nEX1 1AA\nUnited Kingdom\n'
    + `DOCUMENT: ${doc}\n---\nThe letter tells the agent the flat keys are returned.\n\n${TRACK}`
    + '**Carrying this out will involve:** posting this one letter to Example Lettings Ltd.';

  it('a POST card with no PDF on it is refused with the exact attach instruction', () => {
    const [s] = run([{ op: 'submit', output: post('@WORK@/key-return-letter.pdf') }]);
    expect(s.code).toBe(1);
    expect(s.err).toContain("send-letter.py posts only the PDF on the card named 'key-return-letter.pdf'");
    expect(s.err).toMatch(/--attach \S+\/key-return-letter\.pdf/);
    expect(s.wrote).toBe(0);
  });

  it('the same card with the PDF attached goes to Kevin', () => {
    const [s] = run([{ op: 'submit', output: post('@WORK@/missing/key-return-letter.pdf'), attach: ['key-return-letter.pdf'] }]);
    expect(s.err).toBe('');
    expect(s.code).toBe(0);
    expect(s.status).toBe('Approval');
  });

  it('a file of another name does not count', () => {
    const [s] = run([{ op: 'submit', output: post('@WORK@/key-return-letter.pdf'), attach: ['draft-v1.pdf'] }]);
    expect(s.code).toBe(1);
    expect(s.err).toContain('the card does not carry the letter');
  });
});
