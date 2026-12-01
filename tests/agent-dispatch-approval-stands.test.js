// YOUR APPROVAL STANDS THROUGH A SNAG (Kevin, 1 Dec 2026).
//   "Your approval stands through a snag. The system records what you approved: who it goes to, the amount and
//    the exact words. If a retry changes none of those, it carries on without asking. If anything differs, you
//    get a card that says what changed at the top."
//   "No more 'shall I?' cards. The agent prepares the work first, and you approve it once."
//
// B. A submit equal to the card Kevin approved as-is (and still on the task, approved_text_changed False) is
//    refused, nothing written, his approval kept, and verify reads it as a hand-back owed, never a park.
// C. Any difference goes to him as a card exactly as before, with one code-written CHANGED SINCE APPROVED line.
// D. A decision card whose recommended option sends something carries the work prepared; his plain approval
//    carries that work, unchanged, without a second card.
// E. Money, legal, merge, signature, Your step and sign-in cards, minor edits and words: as before.
//
// These drive the real cmd_escalate, cmd_route, cmd_submit, cmd_annotate and settle_no_cards. Only Airtable is
// swapped for an in-memory board whose LAST_MODIFIED_TIME({Agent Output}) follows the writes, so the real
// approved_text_changed() runs. Every name, address and amount is invented.
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DISPATCH = resolve(ROOT, 'scripts/agent-dispatch.py');
const T = 'recSTANDSTASK0001';
const AGENT = 'recJ8J8idWE8d97tH';      // AI Customer Service (RESPONSE_REC_ID)
const NAME = 'Reply to the charity run organiser about the club entry';
const TRACK = 'TRACK RECORD: none found (searched tasks + Gmail for email entries@example-run.test)\n\n';
const card = ({ to = 'entries@example-run.test', amount = '£150.00', word = 'Hello' } = {}) => TRACK
  + `TO: ${to}\nFROM: kevinbrittain@gmail.com\nSUBJECT: Club entry for the Example 10k\n---\n`
  + `${word} Sam,\n\nThe club entry fee of ${amount} is ready to pay once you confirm the team list.\n\nKind regards,\nKevin\n\n`
  + `**Carrying this out will involve:** sending this one email to ${to}.`;
const PLAIN_TASK = 'The run organiser asked us to confirm the club entry.';
const PLAIN_APPROVE = 'The robot sends one email to the run organiser.';

// steps run in order against one board. Ops:
//   seed {fields}                 the task as it stands (output, outcome, plain, ...)
//   approve {outcome, feedback}   Kevin's verdict: Approved At now, Status Today (the page's write)
//   edit {output}                 something rewrites the Agent Output (after his approval: changed)
//   submit {output, ...}          the real cmd_submit
//   escalate {brief, acts}        the real cmd_escalate
//   route                         the real cmd_route (the board carrying out his answer)
//   annotate {note}               the real cmd_annotate
//   verify {actions, readAt}      the real settle_no_cards (readAt: 'before' the last submit, or 'start')
//   stands {output, agent, tier1} approval_stands() alone (for the excluded kinds)
function run(steps, { changedCheck = 'real' } = {}) {
  const cfg = { steps, changedCheck, T, AGENT, NAME, PLAIN_TASK, PLAIN_APPROVE };
  const script = `
import importlib.util, json, os, io, re, sys, types, tempfile, contextlib
from datetime import datetime, timedelta, timezone
spec = importlib.util.spec_from_file_location('d', ${JSON.stringify(DISPATCH)})
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
cfg = json.loads(${JSON.stringify(JSON.stringify(cfg))})
AF, T = m.AF, cfg["T"]
BASE = datetime.now(timezone.utc) - timedelta(hours=6)
tick = [0]
def now():
    tick[0] += 1
    return BASE + timedelta(minutes=tick[0])
iso = lambda d: d.strftime("%Y-%m-%dT%H:%M:%S.000Z")
tmp = tempfile.mkdtemp()
m.STATE_DIR = tmp
os.environ.pop(m.RUN_QUEUE_ENV, None)
store = {AF["name"]: cfg["NAME"], AF["description"]: "", AF["status"]: "Today", AF["notes"]: "",
         AF["teamMember"]: [cfg["AGENT"]], AF["sentForApprovalBy"]: [cfg["AGENT"]], AF["agentOutput"]: "",
         AF["approvalOutcome"]: None, AF["approvalFeedback"]: None, AF["approvedAt"]: None,
         AF["taskType"]: "Correspondence", AF["plainSummary"]: "", AF["feedbackHistory"]: ""}
lm = [None]
writes = []
def get_task(i):
    return {"id": i, "createdTime": iso(BASE - timedelta(days=2)), "fields": dict(store)}
def patch(i, f):
    writes.append({k: v for k, v in f.items()})
    if AF["agentOutput"] in f:
        lm[0] = now()
    store.update(f)
    return {}
def query_records(table, formula=None, fields=None, max_records=None):
    if formula and "LAST_MODIFIED_TIME({Agent Output})" in formula:
        if cfg["changedCheck"] == "error":
            return []
        after = bool(lm[0] and store.get(AF["approvedAt"]) and lm[0] > m._utc(store[AF["approvedAt"]]))
        want = (not after) if "NOT(" in formula else after
        return [{"id": T, "fields": {}}] if want else []
    return []
m.get_task, m.patch_task, m.query_records = get_task, patch, query_records
m.fetch_role_roster = lambda: {k: {"status": "Live", "dispatchable": True} for k in m.ROLE_AGENTS}
m.history = lambda **kw: {"terms": ["email x"], "searched": ["tasks", "Gmail"], "entries": [], "notes": []}
m._list_by_id = lambda table, ids, fields: {i: {"id": i, "fields": dict(store)} for i in ids if i == T}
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
last_submit_at = [None]
for st in cfg["steps"]:
    op = st["op"]
    r = {"op": op}
    if op == "seed":
        for k, v in st["fields"].items():
            store[AF[k]] = v
        if "agentOutput" in st["fields"]:
            lm[0] = now()
        if st.get("approved"):
            store[AF["approvalOutcome"]] = st["approved"]
            store[AF["approvedAt"]] = iso(now())
            store[AF["status"]] = "Today"
    elif op == "approve":
        store[AF["approvalOutcome"]] = st.get("outcome", "Approved as-is")
        store[AF["approvalFeedback"]] = st.get("feedback") or None
        store[AF["approvedAt"]] = iso(now())
        store[AF["status"]] = "Today"
    elif op == "edit":
        patch(T, {AF["agentOutput"]: st["output"]})
    elif op == "submit":
        d = tempfile.mkdtemp()
        path = os.path.join(d, T + ".md"); open(path, "w").write(st["output"])
        last_submit_at[0] = datetime.now(timezone.utc) - timedelta(seconds=1)
        before = len(writes)
        r.update(call(m.cmd_submit, types.SimpleNamespace(task=T, agent=st.get("agent", cfg["AGENT"]),
                 type=st.get("type", "Correspondence"), output_file=path, tier1=st.get("tier1", False),
                 attach=st.get("attach"), plain_task=st.get("plainTask", cfg["PLAIN_TASK"]),
                 plain_approve=st.get("plainApprove", cfg["PLAIN_APPROVE"]))))
        r["wrote"] = len(writes) - before
    elif op == "escalate":
        d = tempfile.mkdtemp(); path = os.path.join(d, "brief.md"); open(path, "w").write(st["brief"])
        r.update(call(m.cmd_escalate, types.SimpleNamespace(task=T, reason=st.get("reason", "Send the confirmation?"),
                 brief_file=path, plain_task="The run organiser wants the club entry confirmed.",
                 plain_approve="The robot sends the prepared email to the organiser.", email=None, ref=None,
                 property=None, no_gmail=True, tier1=False, recommended_acts=st.get("acts"))))
    elif op == "route":
        r.update(call(m.cmd_route, types.SimpleNamespace(task=T, to=cfg["AGENT"])))
    elif op == "annotate":
        r.update(call(m.cmd_annotate, types.SimpleNamespace(task=T, note=st["note"])))
    elif op == "verify":
        hb = []
        read_at = last_submit_at[0] - timedelta(minutes=5)
        r["settled"] = sorted(m.settle_no_cards(st["actions"], rundir=os.path.join(tmp, "run"), owed_new=[T],
                                                read_at=read_at, handbacks=hb)[0])
        r["handbacks"] = hb
        try: r["mustLand"] = json.load(open(os.path.join(tmp, m.MUST_LAND_LEDGER)))
        except Exception: r["mustLand"] = None
    elif op == "stands":
        f = dict(store)
        for k, v in (st.get("fields") or {}).items():
            f[AF[k]] = v
        try:
            r["stands"] = m.approval_stands(T, f, st["output"], st.get("agent", cfg["AGENT"]), "Correspondence",
                                            tier1=st.get("tier1", False))
        except Exception as e:
            r["stands"] = {"raised": str(e)}
    r["status"] = store[AF["status"]]
    r["outcome"] = m.sel(store[AF["approvalOutcome"]])
    r["approvedAt"] = store[AF["approvedAt"]]
    r["output"] = store[AF["agentOutput"]]
    r["notes"] = store[AF["notes"]]
    results.append(r)
try: ledger = open(os.path.join(tmp, getattr(m, "APPROVAL_STANDS_LEDGER", "approval-stands.jsonl"))).read()
except OSError: ledger = ""
print("@@@" + json.dumps({"results": results, "ledger": ledger}))
`;
  const raw = execFileSync('python3', ['-c', script], { encoding: 'utf8', env: { ...process.env, SIGNIN_SKIP_WALK: '1' } });
  return JSON.parse(raw.slice(raw.indexOf('@@@') + 3));
}

const PLAIN = `TASK: ${PLAIN_TASK}\nIF YOU APPROVE: ${PLAIN_APPROVE}`;
const approvedCard = (output = card()) => [
  { op: 'seed', fields: { agentOutput: output, plainSummary: PLAIN, taskType: 'Correspondence' } },
  { op: 'approve' },
];
const changedLine = (notes) => (notes.match(/— agent-dispatch\] CHANGED SINCE APPROVED \(round \d+\): (.*)$/m) || [])[1];

describe('B: the very card he approved is never asked again', () => {
  it('an identical resubmit is refused, nothing is written, and his approval stands', () => {
    const { results, ledger } = run([...approvedCard(), { op: 'submit', output: card() }]);
    const s = results[2];
    expect(s.code).toBe(1);
    expect(s.err).toMatch(/Kevin approved this exact card \(Approved as-is\) at .*nothing on it has changed/);
    expect(s.err).toContain('Carry it out now');
    expect(s.wrote).toBe(0);
    expect(s.outcome).toBe('Approved as-is');
    expect(s.approvedAt).toBe(results[1].approvedAt);
    expect(s.status).toBe('Today');
    expect(JSON.parse(ledger.trim().split('\n').pop())).toMatchObject({ task: T, approvedAt: results[1].approvedAt });
  });

  it('whitespace alone is not a change', () => {
    const spaced = card().replace('Hello Sam,', 'Hello   Sam,').replace(/\n\n/g, '\n\n\n');
    const { results } = run([...approvedCard(), { op: 'submit', output: spaced }]);
    expect(results[2].err).toContain('Kevin approved this exact card');
  });

  it('verify reads the refusal as a hand-back owed: no park, no send-back, no card', () => {
    const { results } = run([...approvedCard(), { op: 'submit', output: card() },
      { op: 'verify', actions: [{ task: T, kind: 'new', ok: false, error: 'submit refused' }] }]);
    const v = results[3];
    expect(v.settled).toEqual([T]);
    expect(v.handbacks).toEqual([{ task: T, why: expect.stringContaining('carry-out owed') }]);
    expect(v.mustLand).toBeNull();
    expect(v.status).toBe('Today');
    expect(v.outcome).toBe('Approved as-is');
  });

  it('the check failing falls back to a card, as today, and says so on the card', () => {
    const { results } = run([...approvedCard(), { op: 'submit', output: card() }], { changedCheck: 'error' });
    const s = results[2];
    expect(s.code, s.err).toBe(0);
    expect(s.status).toBe('Approval');
    expect(s.outcome).toBe('');
    expect(s.notes).toMatch(/NOT CHECKED BY CODE \(round 1\): approval check: it could not run/);
    expect(changedLine(s.notes)).toBeUndefined();
  });

  it('a card rewritten after his approval is not the card he approved: no shortcut, a card', () => {
    const { results } = run([...approvedCard(), { op: 'edit', output: card() }, { op: 'submit', output: card() }]);
    expect(results[3].code, results[3].err).toBe(0);
    expect(results[3].status).toBe('Approval');
    expect(changedLine(results[3].notes)).toBeUndefined();
  });

  it('CONTROL: approved with minor edits, or with his words, is never the shortcut', () => {
    for (const approve of [{ op: 'approve', outcome: 'Approved with minor edits' },
                           { op: 'approve', feedback: 'Send it after the weekend' }]) {
      const { results } = run([{ op: 'seed', fields: { agentOutput: card(), plainSummary: PLAIN } }, approve,
        { op: 'submit', output: card() }]);
      expect(results[2].code, results[2].err).toBe(0);
      expect(results[2].status).toBe('Approval');
      expect(changedLine(results[2].notes)).toBeUndefined();
    }
  });
});

describe('C: anything different is a card that says what changed, at the top', () => {
  const resubmit = (output) => run([...approvedCard(), { op: 'submit', output }]).results[2];

  it('one changed character in the words', () => {
    const s = resubmit(card({ word: 'Hallo' }));
    expect(s.code, s.err).toBe(0);
    expect(s.status).toBe('Approval');
    expect(s.outcome).toBe('');                      // the wipe stays (submit-gate test line 115)
    expect(changedLine(s.notes)).toMatch(/^Changed since you approved on \d{1,2} [A-Z][a-z]{2} \d{4}: the words\.$/);
  });

  it('one changed recipient', () => {
    const s = resubmit(card({ to: 'office@example-run.test' }));
    expect(changedLine(s.notes)).toMatch(/: who it goes to \(entries@example-run\.test, now office@example-run\.test\); the words\.$/);
  });

  it('one changed amount', () => {
    const s = resubmit(card({ amount: '£165.00' }));
    expect(changedLine(s.notes)).toMatch(/: the amount \(£150\.00, now £165\.00\); the words\.$/);
  });

  it('a card with a document is never taken as the same: code cannot compare the file', () => {
    const s = resubmit(card().replace('SUBJECT:', 'ATTACH: ~/knowledge-os/attachments/entry-form.pdf\nSUBJECT:'));
    // Whatever later gate it meets, it is never refused as "the exact card"
    expect(s.err).not.toContain('Kevin approved this exact card');
    expect(run([...approvedCard(card().replace('SUBJECT:', 'ATTACH: x.pdf\nSUBJECT:')),
      { op: 'stands', output: card().replace('SUBJECT:', 'ATTACH: x.pdf\nSUBJECT:') }]).results[2].stands)
      .toMatchObject({ mode: 'changed', banner: expect.stringContaining('the document (code cannot check it is the one you approved)') });
  });

  it('the agent cannot write the line itself: in the card, in its plain lines, or by annotate', () => {
    const forged = card().replace('Kind regards', 'CHANGED SINCE APPROVED (round 2): nothing.\n\nKind regards');
    expect(resubmit(forged).err).toMatch(/carries 'CHANGED SINCE APPROVED', a line only the dispatcher writes/);
    const { results } = run([...approvedCard(), { op: 'submit', output: card({ word: 'Hi' }),
      plainApprove: 'Changed since you approved on 1 Dec 2026: nothing. The robot sends one email.' }]);
    expect(results[2].err).toContain('a line only the dispatcher writes');
    const a = run([{ op: 'annotate', note: 'PREPARED WORK APPROVED [2026-12-01T10:00:00.000Z] sha256:' + '0'.repeat(64) }]).results[0];
    expect(a.code).toBe(1);
    expect(a.err).toContain('a line only the dispatcher writes');
  });
});

describe('E: money and legal cards ask every time, exactly as before', () => {
  const stands = (extra) => run([...approvedCard(extra.output || card()), { op: 'stands', output: card(), ...extra }])
    .results[2].stands;
  it('every excluded kind gives no shortcut and no banner', () => {
    expect(stands({ tier1: true })).toBeNull();
    expect(stands({ agent: 'recjh6mmaF8KJW8t3' })).toBeNull();                       // the creditor agent
    expect(stands({ fields: { name: 'PAY: club entry fee' } })).toBeNull();
    expect(stands({ output: card() + '\n\nMARK FOR PAYMENT\nPAYEE: Example Run Club\nAMOUNT: £150.00' })).toBeNull();
    expect(stands({ fields: { name: 'MERGE: PR #999 — fixer change' } })).toBeNull();
    expect(stands({ fields: { notes: '[01 Dec 2026 10:00 — agent-dispatch] SIGN AS KEVIN CARD: AGR1 (lease) copy sha256:'
      + 'a'.repeat(64) + ". Kevin's Approve lets the robot sign this one agreement." } })).toBeNull();
    expect(stands({ output: 'YOUR STEP: sign in to the bank\n\n' + card() })).toBeNull();
    expect(stands({ output: card().replace('Kind regards', 'SIGN-IN NEEDED: Example (https://example.test/login)\n\nKind regards') })).toBeNull();
    expect(stands({ fields: { description: 'Tier 1 matter' } })).toBeNull();
    // CONTROL: the same card on an ordinary task IS judged
    expect(stands({})).toMatchObject({ mode: 'same' });
  });

  it('a tier-1 identical resubmit still goes to Kevin as a card, verdict wiped, no banner', () => {
    const { results } = run([...approvedCard(), { op: 'submit', output: card(), tier1: true }]);
    expect(results[2].code, results[2].err).toBe(0);
    expect(results[2].status).toBe('Approval');
    expect(results[2].outcome).toBe('');
    expect(changedLine(results[2].notes)).toBeUndefined();
  });
});

const prepared = (body) => `WHAT THIS IS:
The organiser of the Example 10k asked whether our club team is entering.

WHAT HAS HAPPENED:
They emailed on 28 Nov 2026 with the team list form. The entry fee is £150.00.

OPTIONS:
A. Confirm the entry by email now.
B. Leave it until the team list is final.

RECOMMENDED: A, the form closes on Friday.

PREPARED WORK (approving this card approves it):
${body}
END PREPARED WORK`;

describe('D: the work prepared with the question is approved once', () => {
  const chain = (submitted, approve = { op: 'approve' }, extra = []) => run([
    { op: 'escalate', brief: prepared(card()), acts: 'email' }, approve, ...extra, { op: 'route' },
    { op: 'submit', output: submitted }]).results;

  it('escalate with an outbound recommendation refuses a card with no prepared work', () => {
    const r = run([{ op: 'escalate', brief: prepared(card()).split('PREPARED WORK')[0], acts: 'email' }]).results[0];
    expect(r.err).toMatch(/--recommended-acts email: the recommended option reaches the world, and the brief carries no prepared work/);
    const ok = run([{ op: 'escalate', brief: prepared(card()), acts: 'email' }]).results[0];
    expect(ok.code, ok.err).toBe(0);
    expect(ok.output).toContain('PREPARED WORK (approving this card approves it):');
    const none = run([{ op: 'escalate', brief: prepared(card()), acts: 'none' }]).results[0];
    expect(none.err).toContain('says the recommended option sends nothing');
    const bad = run([{ op: 'escalate', brief: prepared(card().replace('**Carrying this out will involve:**', 'Then:')), acts: 'email' }]).results[0];
    expect(bad.err).toContain('its prepared work is not a card that can be carried out');
  });

  it('after "Approved as-is", the same work is carried under that approval: no second card', () => {
    const r = chain(card());
    const routed = r[2], s = r[3];
    expect(routed.notes).toMatch(/— agent-dispatch\] PREPARED WORK APPROVED \[.*\] sha256:[0-9a-f]{64}/);
    expect(routed.outcome).toBe('');                   // the decision itself was carried out, as before
    expect(s.code, s.err).toBe(0);
    expect(s.status).toBe('Today');
    expect(s.outcome).toBe('Approved as-is');
    expect(s.approvedAt).toBe(r[1].approvedAt);        // his time, not a new one
    expect(s.output).toBe(card());
    expect(s.notes).toMatch(/— agent-dispatch\] CARRIED UNDER APPROVAL \(round 1\): this card is the prepared work Kevin approved as-is/);
    expect(s.out).toContain('"carriedUnderApproval": true');
  });

  it('anything different is a normal card with what changed at the top', () => {
    const s = chain(card({ amount: '£175.00' }))[3];
    expect(s.status).toBe('Approval');
    expect(s.outcome).toBe('');
    expect(changedLine(s.notes)).toMatch(/: the amount \(£150\.00, now £175\.00\); the words\.$/);
  });

  it('any other answer than "Approved as-is" gives no shortcut', () => {
    for (const approve of [{ op: 'approve', outcome: 'Approved with minor edits' },
                           { op: 'approve', feedback: 'Yes, but wait for the team list' }]) {
      const r = chain(card(), approve);
      expect(r[2].notes).not.toContain('PREPARED WORK APPROVED');
      expect(r[3].status).toBe('Approval');
      expect(r[3].outcome).toBe('');
    }
  });

  it('the agent cannot change the prepared work after his approval and keep the shortcut', () => {
    // Rewritten after he approved: approved_text_changed is True, so no stamp and no shortcut.
    const swapped = run([{ op: 'escalate', brief: prepared(card()), acts: 'email' }, { op: 'approve' },
      { op: 'edit', output: 'DECIDE: Send the confirmation?\n\n' + prepared(card({ to: 'someone@else.test' })) },
      { op: 'route' }, { op: 'submit', output: card({ to: 'someone@else.test' }) }]).results;
    expect(swapped[3].notes).not.toContain('PREPARED WORK APPROVED');
    expect(swapped[4].status).toBe('Approval');
    // Rewritten after the stamp: the hash no longer matches, so no shortcut.
    const after = run([{ op: 'escalate', brief: prepared(card()), acts: 'email' }, { op: 'approve' }, { op: 'route' },
      { op: 'edit', output: 'DECIDED (Kevin, 1 Dec 2026): Approved as-is\n\nDECIDE: x\n\n' + prepared(card({ to: 'someone@else.test' })) },
      { op: 'submit', output: card({ to: 'someone@else.test' }) }]).results;
    expect(after[2].notes).toContain('PREPARED WORK APPROVED');
    expect(after[4].status).toBe('Approval');
    expect(after[4].outcome).toBe('');
  });

  it('a payment prepared on a decision card still comes back as its own card', () => {
    const pay = 'MARK FOR PAYMENT\nPAYEE: Example Run Club\nAMOUNT: £150.00\nDUE: 2026-12-05\n\n'
      + '**Carrying this out will involve:** listing £150.00 to Example Run Club on Friday\'s payment run.';
    const r = run([{ op: 'escalate', brief: prepared(pay), acts: 'payment' }, { op: 'approve' }, { op: 'route' },
      { op: 'stands', output: pay }]).results;
    expect(r[0].code, r[0].err).toBe(0);
    expect(r[3].stands).toBeNull();
  });
});
