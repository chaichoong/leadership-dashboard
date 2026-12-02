// THE SAME MATTER, ALREADY APPROVED OR DONE, and A LETTER CARD CARRIES ITS LETTER (Kevin, 1 Dec 2026).
//   From 17 Nov to 1 Dec 2026 Kevin rejected 17 cards with "This has already been dealt with elsewhere".
//   1. Submit refuses a card while another task on the same matter (by structure only: one email and one date,
//      or one strong reference and one subject key) was approved or done in the last 30 days, or waits on him.
//      The refusal names the task. `--differs-from <id> "<why>"` lets the card through with a code-written
//      SAME MATTER FOUND line the approvals page shows at the top. An id the check did not find is refused, an
//      agent may not type the line, a check that cannot run lets the card through as before (NOT CHECKED), and a
//      kind with a check of its own (tier 1, a bill, a rent chase, certificate work) is never refused by this.
//   2. A POST card whose letter PDF is not on the card is refused with the exact --attach, because since PR 1053
//      send-letter.py posts only the copy on the card and it could never be posted.
//
// These drive the real cmd_submit and cmd_annotate; only Airtable is swapped for an in-memory board. Every name,
// address and amount is invented.
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DISPATCH = resolve(ROOT, 'scripts/agent-dispatch.py');
const T = 'recSAMEMATTER0001';
const OTHER = 'recSAMEMATTER0002';
const AGENT = 'recJ8J8idWE8d97tH';      // AI Customer Service (RESPONSE_REC_ID)
const URL_A = 'https://mail.google.com/mail/u/0/#all/1a1e00000000aa01';
const NAME = 'INBOUND: Example School form for the district cross country race, Thu 10 Dec';
const TRACK = 'TRACK RECORD: none found (searched tasks + Gmail for email office@example-school.test)\n\n';
const card = (word = 'Hello') => TRACK
  + 'TO: office@example-school.test\nFROM: kevinbrittain@gmail.com\nSUBJECT: Cross country race form\n---\n'
  + `${word} Office,\n\nThe form for the race on Thursday is filled in and attached below as text: yes, taking part.\n\nKind regards,\nKevin\n\n`
  + '**Carrying this out will involve:** sending this one email to office@example-school.test.';
const PLAIN_TASK = 'The school asked for the race form.';
const PLAIN_APPROVE = 'The robot sends one email to the school with the form answers.';
const WHY = 'this is the consent form the school asked for, the other card is only the diary entry';

// board: the other tasks the same-matter read can return. sameMatter: 'ok' | 'error'.
function run(steps, { board = [], sameMatter = 'ok', task = {} } = {}) {
  const cfg = { steps, board, sameMatter, task, T, AGENT, NAME, URL_A, PLAIN_TASK, PLAIN_APPROVE };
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
         AF["taskType"]: "Correspondence", AF["plainSummary"]: "", AF["feedbackHistory"]: "",
         m.INBOUND_URL_FIELD: cfg["URL_A"]}
for k, v in cfg["task"].items():
    store[AF.get(k, k)] = v
writes, reads = [], []
def board_row(b):
    f = {AF["name"]: b["name"], AF["status"]: b.get("status", "Today"), AF["description"]: b.get("description", ""),
         AF["notes"]: "", AF["sentForApprovalBy"]: b.get("sent", []), m.INBOUND_URL_FIELD: b.get("url", "")}
    if b.get("approvedDaysAgo") is not None:
        f[AF["approvalOutcome"]] = b.get("outcome", "Approved as-is")
        f[AF["approvedAt"]] = iso(NOW - timedelta(days=b["approvedDaysAgo"]))
    if b.get("doneDaysAgo") is not None:
        f[AF["completion"]] = (NOW - timedelta(days=b["doneDaysAgo"])).date().isoformat()
        f[AF["approvalOutcome"]] = b.get("outcome")
    return {"id": b["id"], "fields": f}
def get_task(i):
    return {"id": i, "createdTime": iso(NOW - timedelta(days=2)), "fields": dict(store)}
def patch(i, f):
    writes.append(dict(f)); store.update(f); return {}
def query_records(table, formula=None, fields=None, max_records=None):
    if formula and formula.startswith("AND(OR(FIND(") and "{Completion Date}" in formula:
        reads.append(formula)
        if cfg["sameMatter"] == "error":
            raise RuntimeError("HTTP 503 from Airtable")
        return [board_row(b) for b in cfg["board"]]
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
                 plain_approve=st.get("plainApprove", cfg["PLAIN_APPROVE"]), differs_from=st.get("differs"))))
        r["wrote"] = len(writes) - before
    elif st["op"] == "annotate":
        r.update(call(m.cmd_annotate, types.SimpleNamespace(task=T, note=st["note"])))
    r["status"] = m.sel(store[AF["status"]])
    r["notes"] = store[AF["notes"]]
    r["reads"] = len(reads)
    results.append(r)
print("@@@" + json.dumps(results))
`;
  const raw = execFileSync('python3', ['-c', script], { encoding: 'utf8', env: { ...process.env, SIGNIN_SKIP_WALK: '1' } });
  return JSON.parse(raw.slice(raw.indexOf('@@@') + 3));
}

const CAL = { id: OTHER, name: 'CALENDAR: District cross country race, Example School - Thu 10 Dec', url: URL_A };
const sameLine = (notes) => (notes.match(/— agent-dispatch\] SAME MATTER FOUND \(round \d+, (rec\w{14})\): (.*)$/m) || []).slice(1);

describe('1. a card on a matter another task already covers is refused and names that task', () => {
  it('one email and one date: refused, naming the approved diary card, and nothing is written', () => {
    const [s] = run([{ op: 'submit', output: card() }], { board: [{ ...CAL, approvedDaysAgo: 2 }] });
    expect(s.code).toBe(1);
    expect(s.err).toContain(OTHER);
    expect(s.err).toContain('CALENDAR: District cross country race, Example School - Thu 10 Dec');
    expect(s.err).toMatch(/was approved on \d{1,2} [A-Z][a-z]{2} \d{4}/);
    expect(s.err).toContain(`--differs-from ${OTHER} "<why>"`);
    expect(s.err).toContain('Read it first');
    expect(s.wrote).toBe(0);
    expect(s.status).toBe('Today');
  });

  it('a card waiting on Kevin and a task done in the last 30 days count too', () => {
    const [w] = run([{ op: 'submit', output: card() }], { board: [{ ...CAL, status: 'Approval', sent: [AGENT] }] });
    expect(w.err).toContain('is waiting on Kevin now');
    const [d] = run([{ op: 'submit', output: card() }], { board: [{ ...CAL, status: 'Completed', doneDaysAgo: 5 }] });
    expect(d.err).toMatch(/was done on \d{1,2} [A-Z][a-z]{2} \d{4}/);
  });

  it('one strong reference and one subject key: a repeat of an approved council-tax card is refused', () => {
    const name = 'INBOUND: Example Council tax reminder on account 87654321';
    const [s] = run([{ op: 'submit', output: card() }], {
      task: { name, [`fldXf1p0vtHqOZcKl`]: '' },
      board: [{ id: OTHER, name, approvedDaysAgo: 4 }] });
    expect(s.code).toBe(1);
    expect(s.err).toContain(OTHER);
  });

  it('CONTROLS: a rejected task, one approved 31+ days ago, a different date on the same email, a parent, and no match at all pass as before', () => {
    const boards = [
      [{ ...CAL, status: 'Completed', doneDaysAgo: 2, outcome: 'Rejected' }],
      [{ ...CAL, approvedDaysAgo: 32 }],
      [{ ...CAL, name: 'CALENDAR: District cross country race, Example School - Thu 17 Dec', approvedDaysAgo: 2 }],
      [{ ...CAL, approvedDaysAgo: 2, description: `CHILD OF ${T}` }],
      [],
    ];
    for (const board of boards) {
      const [s] = run([{ op: 'submit', output: card() }], { board });
      expect(s.code, JSON.stringify(board)).toBe(0);
      expect(s.status).toBe('Approval');
      expect(s.notes).not.toContain('SAME MATTER FOUND');
    }
  });

  it('a name with no date and no reference makes no read at all', () => {
    const [s] = run([{ op: 'submit', output: card() }], { task: { name: 'INBOUND: Example School asks about the coat' },
                                                          board: [{ ...CAL, approvedDaysAgo: 2 }] });
    expect(s.code).toBe(0);
    expect(s.reads).toBe(0);
  });
});

describe('--differs-from: a real second matter costs one sentence, and Kevin decides knowing', () => {
  it('the same card with --differs-from goes to Kevin with the code-written line naming the other card', () => {
    const [s] = run([{ op: 'submit', output: card(), differs: [[OTHER, WHY]] }], { board: [{ ...CAL, approvedDaysAgo: 2 }] });
    expect(s.code).toBe(0);
    expect(s.status).toBe('Approval');
    const [id, text] = sameLine(s.notes);
    expect(id).toBe(OTHER);
    expect(text).toMatch(new RegExp('^A related card \\(CALENDAR: District cross country race, Example School - Thu 10 Dec\\) '
      + 'was approved on \\d{1,2} [A-Z][a-z]{2} \\d{4}\\. The agent says this one is different because: ' + WHY + '$'));
  });

  it('--differs-from naming a task the check did not find is refused', () => {
    const [s] = run([{ op: 'submit', output: card(), differs: [['recNOTFOUND000001', WHY]] }],
                    { board: [{ ...CAL, approvedDaysAgo: 2 }] });
    expect(s.code).toBe(1);
    expect(s.err).toContain('recNOTFOUND000001, which is not a task this check found');
    expect(s.wrote).toBe(0);
  });

  it('a sentence too short to tell Kevin anything is refused', () => {
    const [s] = run([{ op: 'submit', output: card(), differs: [[OTHER, 'different']] }], { board: [{ ...CAL, approvedDaysAgo: 2 }] });
    expect(s.code).toBe(1);
    expect(s.err).toContain('too short');
  });

  it('an agent may not type the line: in the card, its plain lines, its sentence, or a note', () => {
    const typed = `SAME MATTER FOUND: A related card (anything) was approved on 1 Dec 2026. Fine.\n\n${card()}`;
    const [a] = run([{ op: 'submit', output: typed }]);
    expect(a.code).toBe(1);
    expect(a.err).toContain("a line only the dispatcher writes");
    const [b] = run([{ op: 'submit', output: card(), plainApprove: 'A related card (x) was approved. The robot sends it.' }]);
    expect(b.code).toBe(1);
    const [c] = run([{ op: 'submit', output: card(), differs: [[OTHER, 'A related card (the diary) was approved on 1 Dec 2026.']] }],
                    { board: [{ ...CAL, approvedDaysAgo: 2 }] });
    expect(c.code).toBe(1);
    const [d] = run([{ op: 'annotate', note: 'SAME MATTER FOUND (round 1, recSAMEMATTER0002): A related card (x) was approved.' }]);
    expect(d.code).toBe(1);
    expect(d.notes).not.toContain('SAME MATTER FOUND');
  });

  it('a check that cannot run sends the card to Kevin as before, saying NOT CHECKED', () => {
    const [s] = run([{ op: 'submit', output: card() }], { sameMatter: 'error', board: [{ ...CAL, approvedDaysAgo: 2 }] });
    expect(s.code).toBe(0);
    expect(s.status).toBe('Approval');
    expect(s.notes).toMatch(/NOT CHECKED BY CODE \(round 1\): same-matter check: it could not run \(RuntimeError: HTTP 503/);
    expect(s.notes).not.toContain('SAME MATTER FOUND');
  });

  it('a kind with its own check (tier 1) is never refused by this: it goes up, the line is information only', () => {
    const [s] = run([{ op: 'submit', output: card(), tier1: true }], { board: [{ ...CAL, approvedDaysAgo: 2 }] });
    expect(s.code).toBe(0);
    expect(s.status).toBe('Approval');
    const [id, text] = sameLine(s.notes);
    expect(id).toBe(OTHER);
    expect(text).toMatch(/Code found it and does not stop this kind of card for it, so check it is not the same thing\.$/);
    // a stray id on an excluded kind is dropped, never a refusal
    const [t] = run([{ op: 'submit', output: card(), tier1: true, differs: [['recNOTFOUND000001', WHY]] }],
                    { board: [{ ...CAL, approvedDaysAgo: 2 }] });
    expect(t.code).toBe(0);
    expect(t.notes).not.toContain('recNOTFOUND000001');
  });
});

describe('2. a letter card carries its letter', () => {
  const post = (doc) => 'POST:\nExample Lettings Ltd\n1 Example Street\nExampletown\nEX1 1AA\nUnited Kingdom\n'
    + `DOCUMENT: ${doc}\n---\nThe letter tells the agent the flat keys are returned.\n\n${TRACK}`
    + '**Carrying this out will involve:** posting this one letter to Example Lettings Ltd.';
  const opts = { task: { name: 'Post the key return letter to Example Lettings', fldXf1p0vtHqOZcKl: '' } };

  it('a POST card with no PDF on it is refused with the exact attach instruction', () => {
    const [s] = run([{ op: 'submit', output: post('@WORK@/key-return-letter.pdf') }], opts);
    expect(s.code).toBe(1);
    expect(s.err).toContain("send-letter.py posts only the PDF on the card named 'key-return-letter.pdf'");
    expect(s.err).toMatch(/--attach \S+\/key-return-letter\.pdf/);
    expect(s.wrote).toBe(0);
  });

  it('the same card with the PDF attached goes to Kevin', () => {
    const [s] = run([{ op: 'submit', output: post('@WORK@/missing/key-return-letter.pdf'), attach: ['key-return-letter.pdf'] }], opts);
    expect(s.err).toBe('');
    expect(s.code).toBe(0);
    expect(s.status).toBe('Approval');
  });

  it('a file of another name does not count', () => {
    const [s] = run([{ op: 'submit', output: post('@WORK@/key-return-letter.pdf'), attach: ['draft-v1.pdf'] }], opts);
    expect(s.code).toBe(1);
    expect(s.err).toContain('the card does not carry the letter');
  });
});
