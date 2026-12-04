// Four approved jobs that the send path had no route for (findings 20261129-agent-dispatch-1494,
// 20261202-agent-dispatch-1530, 20261202-agent-dispatch-1535, 20261008-agent-dispatch-801). Every
// fixture is shaped from the real card, with every name, address, date and amount invented.
//
// The send rules are NOT loosened: approval_evidence, who may send and which mailbox writes to whom
// are untouched. Each new acceptance below sits beside the refusals it must keep.
//
// These drive the REAL functions of scripts/send-email.py (cmd_send, send_each, load_approved,
// cmd_team_question) with the Gmail worker and Airtable replaced and the ledgers pointed at a temp
// folder, so what is tested is what sends.
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = JSON.stringify(process.env.SEND_EMAIL_UNDER_TEST || path.join(root, 'scripts/send-email.py'));

// One harness for every case: the real module, a fake task, a temp ledger, a fake worker.
function harness(opts, body) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'send-shapes-'));
  const ledger = path.join(dir, 'sent-email.jsonl');
  if (opts.ledgerRows) fs.writeFileSync(ledger, opts.ledgerRows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  const out = execFileSync('python3', ['-c', `
import importlib.util, json, sys, argparse, io, contextlib
sys.argv = ["send-email.py"]
spec = importlib.util.spec_from_file_location("se", ${SCRIPT})
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
a = json.loads(sys.stdin.read())
m.SENT_LEDGER = a["ledger"]; m.STATE_DIR = a["dir"]; m.MAILOUT_PAUSE_SECONDS = 0
calls, patches = [], []
F = {m.AF[k]: v for k, v in a["fields"].items()}
m.get_task = lambda tid: {"id": tid, "createdTime": a.get("created", "2026-03-01T09:00:00.000Z"), "fields": F}
from datetime import datetime as _dt
def _changed_after(when):
    return _dt.fromisoformat(a["outputChangedAt"].replace("Z", "+00:00")) > when
# outputChangedAt: when the Agent Output was last written (both Airtable reads answer from it); without it,
# the two booleans answer every read as before.
m.card_changed_since_approval = lambda tid: (
    _changed_after(_dt.fromisoformat(str(a["fields"]["approvedAt"]).replace("Z", "+00:00")))
    if a.get("outputChangedAt") else a.get("cardChanged", False))
m.card_changed_after = lambda tid, when: (
    _changed_after(when) if a.get("outputChangedAt") else a.get("changedAfterRevise", False))
m.rent_landed_refusal = lambda *x, **y: ""
m.note_tenancies = lambda *x, **y: ([], "")
def fake_worker(url, payload=None):
    calls.append(payload)
    if payload and payload.get("to") in a.get("failOn", []):
        sys.exit(a.get("failWith", "ERROR: worker 500: boom"))
    return {"id": "msg-%d" % len(calls), "threadId": "thr-%d" % len(calls)}
m.worker_call = fake_worker
m.api = lambda method, url, payload=None: patches.append(payload) or {}
res = {"calls": calls, "patches": patches}
buf, ebuf = io.StringIO(), io.StringIO()
try:
    with contextlib.redirect_stdout(buf), contextlib.redirect_stderr(ebuf):
${body}
    res["exit"] = 0
except SystemExit as e:
    res["exit"] = e.code if isinstance(e.code, int) else 1
    res["message"] = str(e)
res["stdout"] = buf.getvalue()
res["stderr"] = ebuf.getvalue()
rows = []
try:
    rows = [json.loads(l) for l in open(a["ledger"]) if l.strip()]
except FileNotFoundError:
    pass
res["ledger"] = rows
print("RESULT " + json.dumps(res))
`], { input: JSON.stringify({ ledger, dir, ...opts }), encoding: 'utf8' });
  const line = out.split('\n').find((l) => l.startsWith('RESULT '));
  return JSON.parse(line.slice(7));
}

const send = (opts) => harness(opts,
  '        m.cmd_send(argparse.Namespace(task="recSHAPE0000000001", dry_run=a.get("dryRun", False), rule=None))');

// ─── 1. A SPEND LINE DIRECTLY ABOVE THE CLOSING LINE (finding 1494) ─────────────────────────────
// The real card: a tier-1 banner, a TRACK RECORD above the headers, TO, CC, FROM, then the email,
// the sign-off, a blank line, the SPEND line, a blank line, the closing line. On 29 Nov the agent ran
// on a checkout taken before PR 987 (the SPEND repair) and was refused; on origin/main this card
// sends. Pinned so the exact shape cannot regress.
const TIER1 = ':rotating_light: TIER 1. This touches your private legal and financial matter. An AI agent '
  + 'prepared it. Nothing has been sent, filed, paid or changed anywhere. Read it before you approve.';
const SPEND_CARD = [
  TIER1, '',
  'TRACK RECORD:',
  '- 03 Mar 2026 10:00: price asked for.',
  '',
  'TO: bookings@example-cover.co.uk',
  'CC: office@example-cover.co.uk',
  'FROM: info@agilelets.co.uk',
  'SUBJECT: Cover for 14 Example Road, Testtown',
  '---',
  'Hello,',
  '',
  'We would like to go ahead with the cover you quoted for 14 Example Road.',
  '',
  'Please send the documents to this address.',
  '',
  'Kind regards',
  'Agile Lets',
  '',
  'SPEND: £123.45 (one-off)',
  '',
  '**Carrying this out will involve:** the email above goes to the insurer from the Agile Lets inbox.',
].join('\n');
const card = (output, extra = {}) => ({
  name: 'COMPLIANCE: cover for 14 Example Road',
  approvalOutcome: { name: 'Approved as-is' },
  taskType: { name: 'Correspondence' },
  agentOutput: output,
  sentForApprovalBy: ['recAGENT000000001'],
  approvedAt: '2026-03-02T09:00:00.000Z',
  ...extra,
});

describe('finding 1494: an approved card whose SPEND line sits above the closing line', () => {
  it('sends, with the SPEND line out of the body and the closing line gone', () => {
    const r = send({ fields: card(SPEND_CARD) });
    expect(r.exit).toBe(0);
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0].text).not.toMatch(/SPEND|Carrying this out|TIER 1|TRACK RECORD/i);
    expect(r.calls[0].text).toMatch(/Kind regards\nAgile Lets$/);
    expect(r.calls[0].cc).toBe('office@example-cover.co.uk');
    expect(JSON.stringify(r.patches)).toMatch(/SPEND DECLARATION KEPT OUT OF THE EMAIL/);
  });

  it('keeps its refusals: no approval evidence, still refused', () => {
    const r = send({ fields: card(SPEND_CARD, { approvedAt: undefined }) });
    expect(r.exit).not.toBe(0);
    expect(r.calls).toHaveLength(0);
  });

  it('keeps its refusals: the SPEND line inside a sentence the recipient reads', () => {
    const inline = SPEND_CARD.replace('Please send the documents to this address.',
      'SPEND: £123.45 is fine. Please send the documents to this address.');
    const r = send({ fields: card(inline) });
    expect(r.exit).not.toBe(0);
    expect(r.message).toMatch(/a SPEND line sits inside the email/);
    expect(r.calls).toHaveLength(0);
  });
});

// ─── 2. A REMINDER ON A MAIL-OUT (finding 1530) ──────────────────────────────────────────────────
// The real task: one TO-EACH card went to three firms (the ledger rows straddle a minute, carry no
// bodyHash and no round), and on a later day Kevin approved a reminder card with a NEW subject and
// new words on the same task. send_each saw every address as done and refused for ever.
const FIRMS = ['quotes@firm-one.example', 'office@firm-two.example', 'hello@firm-three.example'];
const FIRST_SUBJECT = 'Quote request: gas safety certificate, 14 Example Road, Testtown';
// The real rows straddle a minute: two firms at 18:59, the third at 19:00.
const TIMES = [['18:59:56', '18:59:57'], ['18:59:58', '18:59:59'], ['19:00:01', '19:00:02']];
const FIRST_ROUND = FIRMS.flatMap((f, i) => [
  { task: 'recSHAPE0000000001', ts: `2026-03-01T${TIMES[i][0]}.000Z`, event: 'intent', recipient: f, subject: FIRST_SUBJECT },
  { task: 'recSHAPE0000000001', ts: `2026-03-01T${TIMES[i][1]}.000Z`, event: 'sent', recipient: f, subject: FIRST_SUBJECT, from: 'info@agilelets.co.uk' },
]);
const REMINDER = [
  'TRACK RECORD:',
  '- 01 Mar 2026 19:00: price requests sent, one email to each of three firms.',
  '',
  'FROM: info@agilelets.co.uk',
  `TO-EACH: ${FIRMS.join(', ')}`,
  'SUBJECT: Quote request reminder: gas safety certificate, 14 Example Road, Testtown',
  '---',
  'Hello,',
  '',
  'We asked on 1 March for a price for a gas safety check at 14 Example Road, Testtown, and have not had a reply.',
  '',
  'Please let us know your price and your first available dates.',
  '',
  'Thanks',
  '',
  'Agile Lets',
  '',
  '**Carrying this out will involve:** a short reminder goes to the three firms, each sent on its own.',
].join('\n');
const mailCard = (output, extra = {}) => ({
  name: 'COMPLIANCE: gas safety quote request - three firms - 14 Example Road',
  approvalOutcome: { name: 'Approved as-is' },
  taskType: { name: 'Correspondence' },
  agentOutput: output,
  sentForApprovalBy: ['recAGENT000000001'],
  approvedAt: '2026-03-09T08:48:37.767Z',
  ...extra,
});

describe('finding 1530: a reminder Kevin approved on a mail-out that already went', () => {
  it('goes to each firm once, with the approved words, and the ledger records the round', () => {
    const r = send({ fields: mailCard(REMINDER), ledgerRows: FIRST_ROUND });
    expect(r.exit).toBe(0);
    expect(r.calls.map((c) => c.to)).toEqual(FIRMS);
    for (const c of r.calls) {
      expect(c.subject).toMatch(/^Quote request reminder:/);
      expect(c.text).toMatch(/have not had a reply/);
      expect(c.text).not.toMatch(/TRACK RECORD|Carrying this out/);
      expect(c.from).toBe('info@agilelets.co.uk');
    }
    const sent = r.ledger.filter((x) => x.event === 'sent' && x.round === '2026-03-09T08:48:37.767Z');
    expect(sent).toHaveLength(3);
    expect(sent.every((x) => /^[0-9a-f]{16}$/.test(x.bodyHash))).toBe(true);
    expect(JSON.stringify(r.patches)).toMatch(/second email/);
  });

  it('the dry run names who gets the second email and sends nothing', () => {
    const r = send({ fields: mailCard(REMINDER), ledgerRows: FIRST_ROUND, dryRun: true });
    expect(r.exit).toBe(0);
    expect(r.calls).toHaveLength(0);
    const out = JSON.parse(r.stdout);
    expect(out.wouldSendTo).toEqual(FIRMS);
    expect(out.secondEmailTo).toEqual(FIRMS);
    expect(out.wouldSend).toBe(true);
  });

  it('never twice: a rerun after the reminder went sends nothing', () => {
    const first = send({ fields: mailCard(REMINDER), ledgerRows: FIRST_ROUND });
    const again = send({ fields: mailCard(REMINDER), ledgerRows: first.ledger });
    expect(again.exit).not.toBe(0);
    expect(again.calls).toHaveLength(0);
  });

  it('a reminder run that stopped half way resumes for the rest only', () => {
    const first = send({ fields: mailCard(REMINDER), ledgerRows: FIRST_ROUND,
      failOn: [FIRMS[1]], failWith: 'ERROR: the worker rejected the key in x' });
    expect(first.calls.map((c) => c.to)).toEqual([FIRMS[0], FIRMS[1]]);
    const second = send({ fields: mailCard(REMINDER), ledgerRows: first.ledger });
    expect(second.exit).toBe(0);
    expect(second.calls.map((c) => c.to)).toEqual([FIRMS[1], FIRMS[2]]);
  });

  it('an address cut off mid-send in the reminder round is never sent again', () => {
    const first = send({ fields: mailCard(REMINDER), ledgerRows: FIRST_ROUND, failOn: [FIRMS[0]] });
    expect(first.ledger.find((x) => x.recipient === FIRMS[0] && x.event === 'uncertain')).toBeTruthy();
    const second = send({ fields: mailCard(REMINDER), ledgerRows: first.ledger });
    expect(second.calls.map((c) => c.to)).toEqual([FIRMS[1], FIRMS[2]]);
  });

  it('a re-approval of the same reminder does not send it a third time (the body is recorded)', () => {
    const first = send({ fields: mailCard(REMINDER), ledgerRows: FIRST_ROUND });
    const again = send({ fields: mailCard(REMINDER, { approvedAt: '2099-01-01T00:00:00.000Z' }), ledgerRows: first.ledger });
    expect(again.exit).not.toBe(0);
    expect(again.calls).toHaveLength(0);
    expect(again.message).toMatch(/this exact email already went/);
  });

  it('keeps the single-send rule: nothing approved since the first round, nothing goes', () => {
    const r = send({ fields: mailCard(REMINDER, { approvedAt: '2026-03-01T12:00:00.000Z' }), ledgerRows: FIRST_ROUND });
    expect(r.exit).not.toBe(0);
    expect(r.message).toMatch(/already went to all 3/);
    expect(r.calls).toHaveLength(0);
  });

  it('keeps the single-send rule: the same subject again with no FOLLOW-UP TO line is refused', () => {
    const same = REMINDER.replace(/SUBJECT: [^\n]+/, `SUBJECT: Re: ${FIRST_SUBJECT}`);
    const r = send({ fields: mailCard(same), ledgerRows: FIRST_ROUND });
    expect(r.exit).not.toBe(0);
    expect(r.message).toMatch(/already went at/);
    expect(r.calls).toHaveLength(0);
  });

  it('a FOLLOW-UP TO line naming each firm\'s newest send lets the same subject go', () => {
    // Two firms were sent at 18:59 and one at 19:00: one line cannot name both minutes, so the
    // single-recipient rule refuses the third firm and the run stops before anyone is emailed.
    const same = REMINDER.replace(/SUBJECT: [^\n]+/, `SUBJECT: Re: ${FIRST_SUBJECT}`);
    const declared = 'FOLLOW-UP TO: 2026-03-01T18:59Z\n' + same;
    const r = send({ fields: mailCard(declared), ledgerRows: FIRST_ROUND });
    expect(r.exit).not.toBe(0);
    expect(r.calls).toHaveLength(0);
    expect(r.message).toMatch(/newest send on this task to these people went at 2026-03-01T19:00Z/);
    // Within one minute, the line covers all three. These rows carry a body fingerprint (written by
    // this code), so the different body can be proved; rows with none are covered under M1 below.
    const oneMinute = FIRST_ROUND.map((x) => ({ ...x, bodyHash: '0123456789abcdef', ts: x.ts.replace(/T19:00:0\d/, 'T18:59:59') }));
    const ok = send({ fields: mailCard(declared), ledgerRows: oneMinute });
    expect(ok.exit).toBe(0);
    expect(ok.calls.map((c) => c.to)).toEqual(FIRMS);
  });

  it('a FOLLOW-UP TO line on a card changed after Kevin approved it is refused', () => {
    const declared = 'FOLLOW-UP TO: 2026-03-01T19:00Z\n' + REMINDER;
    const r = send({ fields: mailCard(declared), ledgerRows: FIRST_ROUND, cardChanged: true });
    expect(r.exit).not.toBe(0);
    expect(r.calls).toHaveLength(0);
  });

  it('a second email on a card whose text changed after approval is refused, even with a new subject', () => {
    const r = send({ fields: mailCard(REMINDER), ledgerRows: FIRST_ROUND, cardChanged: true });
    expect(r.exit).not.toBe(0);
    expect(r.message).toMatch(/changed after Kevin approved/);
    expect(r.calls).toHaveLength(0);
  });

  it('a FOLLOW-UP TO line on a mail-out that never went is refused: it is not a follow-up', () => {
    const declared = 'FOLLOW-UP TO: 2026-03-01T19:00Z\n' + REMINDER;
    const r = send({ fields: mailCard(declared) });
    expect(r.exit).not.toBe(0);
    expect(r.message).toMatch(/not a follow-up/);
    expect(r.calls).toHaveLength(0);
  });

  it('keeps the approval gate: no approval evidence, nothing goes', () => {
    const r = send({ fields: mailCard(REMINDER, { sentForApprovalBy: undefined }), ledgerRows: FIRST_ROUND });
    expect(r.exit).not.toBe(0);
    expect(r.message).toMatch(/never went through the approval gate/);
    expect(r.calls).toHaveLength(0);
  });

  it('a first mail-out with no earlier send behaves exactly as before', () => {
    const fresh = REMINDER.replace(/SUBJECT: [^\n]+/, `SUBJECT: ${FIRST_SUBJECT}`);
    const r = send({ fields: mailCard(fresh) });
    expect(r.exit).toBe(0);
    expect(r.calls.map((c) => c.to)).toEqual(FIRMS);
  });
});

// ─── 3. ONE QUESTION TO THE HEAD OF PROPERTY (finding 1535) ──────────────────────────────────────
// The real card is a Research sourcing card Kevin approved. Its body says, on one line, the question
// the robot emails the head of property, in quotes, and its closing line says the robot emails him.
// `roy-note` takes only requests he sent through info@ and `send` takes only Correspondence, so the
// approved question had no route. `team-question` sends that one quoted line, verbatim, to the
// roster's head-of-property address and nowhere else. The roster here is invented.
const HEAD = { email: 'sam.head@example.org', name: 'Sam Example' };
const QUESTION = 'Before we order the four units for 14 Example Road, please tell us for each size whether it is clear or frosted, and the date you need them on site.';
const SOURCING = [
  'CHECKED: handled=no; roy=no; machine=no; open-task=no; trigger=money',
  '',
  'Cheapest proven: Example Glass cuts all four units for £210.00.',
  '',
  'SOURCING: sealed glass unit | 4 | 14 Example Road, Testtown TT1 1AA',
  'PICK: 4 units clear toughened | new | £210.00 | https://glass.example/units',
  'SPEND: £210.00 (one-off)',
  '',
  `The question the robot emails Sam from the Agile Lets inbox before it orders: "${QUESTION}"`,
  '',
  'KEVIN ONLY: purchase: 1. Open the basket the robot fills. 2. Press Pay.',
  '',
  '**Carrying this out will involve:** the robot emails Sam one question on glass type and date, then fills the basket for you to pay.',
].join('\n');
const qCard = (output, extra = {}) => ({
  name: 'SOURCING: four glass units for 14 Example Road',
  approvalOutcome: { name: 'Approved with minor edits' },
  taskType: { name: 'Research' },
  agentOutput: output,
  sentForApprovalBy: ['recAGENT000000002'],
  approvedAt: '2026-03-09T09:40:09.808Z',
  description: 'The head of property asks us to source four sealed glass units.',
  notes: '',
  ...extra,
});
const ask = (opts) => harness({ created: '2026-03-09T09:09:19.000Z', ...opts }, `
        ad = m.dispatch_module()
        ad.ROY_EMAIL = ${JSON.stringify(HEAD.email)}
        ad.HUMANS = {${JSON.stringify(HEAD.email)}: {"rec": "recHEAD0000000001", "name": ${JSON.stringify(HEAD.name)}}}
        m.cmd_team_question(argparse.Namespace(task="recSHAPE0000000002", dry_run=a.get("dryRun", False)))`);

describe('finding 1535: one approved question to the head of property', () => {
  it('sends the quoted question verbatim, from info@, to the roster address only, once', () => {
    const r = ask({ fields: qCard(SOURCING) });
    expect(r.exit).toBe(0);
    expect(r.calls).toHaveLength(1);
    const c = r.calls[0];
    expect(c.to).toBe(HEAD.email);
    expect(c.from).toBe('info@agilelets.co.uk');
    expect(c.cc).toBeUndefined();
    expect(c.text.startsWith(QUESTION + '\n')).toBe(true);
    expect(c.text).toMatch(/Ref: recSHAPE0000000002/);
    expect(c.text).toMatch(/Agile Lets/);
    expect(c.text).not.toMatch(/SPEND|KEVIN ONLY|£210|Carrying this out|basket/);
    expect(r.ledger.filter((x) => x.event === 'sent' && x.kind === 'question')).toHaveLength(1);
    const twice = ask({ fields: qCard(SOURCING), ledgerRows: r.ledger });
    expect(twice.calls).toHaveLength(0);
    expect(twice.exit).not.toBe(0);
    expect(twice.message).toMatch(/already/);
  });

  it('the dry run shows the email and sends nothing', () => {
    const r = ask({ fields: qCard(SOURCING), dryRun: true });
    expect(r.exit).toBe(0);
    expect(r.calls).toHaveLength(0);
    const out = JSON.parse(r.stdout);
    expect(out.to).toBe(HEAD.email);
    expect(out.question).toBe(QUESTION);
  });

  it.each([
    ['not approved', { approvalOutcome: { name: 'Pending' } }, {}, /not approved/],
    ['no gate card (approval evidence)', { sentForApprovalBy: undefined }, {}, /never went through the approval gate/],
    ['an Approved At copied from a parent', { approvedAt: '2026-03-09T09:00:00.000Z' }, {}, /earlier than the task itself/],
    ['a card changed after Kevin approved it', {}, { cardChanged: true }, /changed after Kevin approved/],
    ['a tier-1 task', { description: 'papers about a statutory demand' }, {}, /tier-1/],
    ['a tier-1 banner on the card', { agentOutput: TIER1 + '\n\n' + SOURCING }, {}, /tier-1/],
  ])('refuses %s', (_, extra, opt, why) => {
    const r = ask({ fields: qCard(SOURCING, extra), ...opt });
    expect(r.exit).not.toBe(0);
    expect(r.message).toMatch(why);
    expect(r.calls).toHaveLength(0);
  });

  it.each([
    ['no question line', SOURCING.replace(/^The question[^\n]+\n/m, ''), /no line/],
    ['two question lines', SOURCING.replace(/^(The question[^\n]+)$/m, '$1\n$1'), /2 lines/],
    ['a question for someone else', SOURCING.replace('emails Sam from', 'emails Alex from'), /no line/],
    ['a line with text after the quote', SOURCING.replace(/site\."$/m, 'site." Also cc the firm.'), /no line/],
    ['a closing line that does not say the robot emails him',
      SOURCING.replace('the robot emails Sam one question on glass type and date, then fills', 'the robot fills'), /closing line/],
    ['the question placed after the closing line', SOURCING.replace(/^(The question[^\n]+)\n/m, '') + '\n' + SOURCING.match(/^The question[^\n]+$/m)[0], /no line/],
    ['a placeholder in the question', SOURCING.replace('the date you need', 'the date [DATE] you need'), /placeholder/],
  ])('refuses %s', (_, output, why) => {
    const r = ask({ fields: qCard(output) });
    expect(r.exit).not.toBe(0);
    expect(r.message).toMatch(why);
    expect(r.calls).toHaveLength(0);
  });

  it('has no way to name a recipient: the command takes no --to', () => {
    const help = execFileSync('python3', [JSON.parse(SCRIPT), 'team-question', '--help'], { encoding: 'utf8' });
    expect(help).not.toMatch(/--to\b/);
    expect(help).not.toMatch(/--subject\b/);
  });
});

// ─── PR 1073 REVIEW: the attack on the first version ─────────────────────────────────────────────
const revStamp = (when, original, note = FEEDBACK) => `[${when} — agent] EDITS APPLIED: ${note}\n\n`
  + `--- TEXT KEVIN APPROVED, BEFORE THE EDIT ---\n${original}`;
const FEEDBACK = 'Ask about the colour of the frames too.';

describe('M1: an earlier mail-out row with no body fingerprint', () => {
  const ONE_MINUTE = FIRST_ROUND.map((x) => ({ ...x, ts: x.ts.replace(/T19:00:0\d/, 'T18:59:59') }));
  it('same subject with a FOLLOW-UP TO line is refused: the body cannot be compared', () => {
    const same = 'FOLLOW-UP TO: 2026-03-01T18:59Z\n' + REMINDER.replace(/SUBJECT: [^\n]+/, `SUBJECT: Re: ${FIRST_SUBJECT}`);
    const r = send({ fields: mailCard(same), ledgerRows: ONE_MINUTE });
    expect(r.exit).not.toBe(0);
    expect(r.message).toMatch(/predates body fingerprints/);
    expect(r.calls).toHaveLength(0);
  });

  it('a new subject approved BEFORE the newest send is refused', () => {
    const r = send({ fields: mailCard(REMINDER, { approvedAt: '2026-03-01T18:00:00.000Z' }), ledgerRows: FIRST_ROUND });
    expect(r.exit).not.toBe(0);
    expect(r.calls).toHaveLength(0);
  });

  it('a new subject approved later goes, with bodyCompared false on the row and one plain line per address', () => {
    const dry = send({ fields: mailCard(REMINDER), ledgerRows: FIRST_ROUND, dryRun: true });
    expect(JSON.parse(dry.stdout).bodyNotCompared).toEqual([...FIRMS].sort());
    expect(dry.stderr.match(/^BODY NOT COMPARED: .*predates body fingerprints/gm)).toHaveLength(3);
    const r = send({ fields: mailCard(REMINDER), ledgerRows: FIRST_ROUND });
    expect(r.exit).toBe(0);
    expect(r.calls.map((c) => c.to)).toEqual(FIRMS);
    const rows = r.ledger.filter((x) => x.event === 'sent' && x.round);
    expect(rows).toHaveLength(3);
    expect(rows.every((x) => x.bodyCompared === false)).toBe(true);
    expect(r.stderr.match(/^BODY NOT COMPARED: /gm)).toHaveLength(3);
  });
});

describe('M2: a minor-edits approval is carried out only after revise', () => {
  const minor = (extra) => qCard(SOURCING, { approvalFeedback: FEEDBACK, ...extra });
  it('team-question: minor edits with words of his and no revise is refused, and says what to do', () => {
    const r = ask({ fields: minor({}) });
    expect(r.exit).not.toBe(0);
    expect(r.calls).toHaveLength(0);
    expect(r.message).toMatch(/words of his own/);
    expect(r.message).toMatch(/agent-dispatch\.py revise recSHAPE0000000002/);
  });

  it('team-question: after revise (stamp later than the approval) the REVISED question goes', () => {
    const revisedQ = 'Before we order the four units for 14 Example Road, please tell us for each size whether it is clear or frosted, the frame colour, and the date you need them on site.';
    const revised = SOURCING.replace(QUESTION, revisedQ);
    const r = ask({ fields: minor({ agentOutput: revised, notes: revStamp('09 Mar 2026 09:45', SOURCING) }), outputChangedAt: '2026-03-09T09:45:20.000Z' });
    expect(r.exit).toBe(0);
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0].text.startsWith(revisedQ + '\n')).toBe(true);
  });

  it.each([
    ['an output changed after approval with no revise stamp', { approvalFeedback: '' }, { cardChanged: true }, /changed after Kevin approved/],
    ['a revise stamp dated before the approval', { notes: revStamp('09 Mar 2026 09:30', SOURCING) }, { cardChanged: true }, /words of his own/],
    ['a card changed again after the revise', { agentOutput: SOURCING.replace('frosted', 'tinted'), notes: revStamp('09 Mar 2026 09:45', SOURCING) }, { outputChangedAt: '2026-03-09T09:50:00.000Z' }, /changed again after/],
  ])('team-question refuses %s', (_, extra, opt, why) => {
    const r = ask({ fields: minor(extra), ...opt });
    expect(r.exit).not.toBe(0);
    expect(r.message).toMatch(why);
    expect(r.calls).toHaveLength(0);
  });

  it('as-is: an output changed after approval is refused even with a revise stamp', () => {
    const r = ask({ fields: qCard(SOURCING, { approvalOutcome: { name: 'Approved as-is' }, notes: revStamp('09 Mar 2026 09:45', SOURCING) }), cardChanged: true });
    expect(r.exit).not.toBe(0);
    expect(r.calls).toHaveLength(0);
  });

  it('mail-out: a minor-edits reminder is refused until revised, then goes', () => {
    const m = (extra) => mailCard(REMINDER, { approvalOutcome: { name: 'Approved with minor edits' }, approvalFeedback: FEEDBACK, ...extra });
    const before = send({ fields: m({}), ledgerRows: FIRST_ROUND });
    expect(before.exit).not.toBe(0);
    expect(before.message).toMatch(/words of his own/);
    expect(before.calls).toHaveLength(0);
    const edited = REMINDER.replace('and your first available dates.', 'your first available dates, and whether you can attend on a weekday.');
    const after = send({ fields: m({ agentOutput: edited, notes: revStamp('09 Mar 2026 08:55', REMINDER) }), ledgerRows: FIRST_ROUND, outputChangedAt: '2026-03-09T08:55:20.000Z' });
    expect(after.exit).toBe(0);
    expect(after.calls.map((c) => c.to)).toEqual(FIRMS);
  });
});

describe('M3 and S4: tier-1 by the dispatcher\'s own answer, and HMRC, on team-question', () => {
  it.each([
    ['the creditor lane', { description: 'CREDITOR MATTER: the glazier sent a final notice on the last order' }],
    ['a payment plan', { description: 'Agree a payment plan with the glazier first' }],
    ['HMRC', { description: 'Glass for the house HMRC asked about' }],
    ['HMRC on the card itself', { agentOutput: SOURCING.replace('Cheapest proven:', 'HM Revenue asked. Cheapest proven:') }],
  ])('refuses %s, naming the class only', (_, extra) => {
    const r = ask({ fields: qCard(SOURCING, extra) });
    expect(r.exit).not.toBe(0);
    expect(r.calls).toHaveLength(0);
    expect(r.message).toMatch(/tier-1 work/);
    expect(r.message).not.toMatch(/payment plan|final notice|HMRC asked|creditor matter/i);
  });
});

describe('S1: every earlier send to an address counts, single or mail-out', () => {
  const BODY_SINGLE = [
    'TO: quotes@firm-one.example',
    'FROM: info@agilelets.co.uk',
    `SUBJECT: ${FIRST_SUBJECT}`,
    '---',
    'Hello,',
    '',
    'We asked on 1 March for a price for a gas safety check at 14 Example Road, Testtown, and have not had a reply.',
    '',
    'Please let us know your price and your first available dates.',
    '',
    'Thanks',
    '',
    'Agile Lets',
  ].join('\n');
  it('a single send, then a mail-out with the same subject: that address is not emailed again', () => {
    const single = [
      { task: 'recSHAPE0000000001', ts: '2026-03-01T10:00:00.000Z', event: 'intent', kind: 'send', to: [FIRMS[0]], cc: [], subject: FIRST_SUBJECT },
      { task: 'recSHAPE0000000001', ts: '2026-03-01T10:00:01.000Z', event: 'sent', kind: 'send', to: [FIRMS[0]], cc: [], subject: FIRST_SUBJECT },
    ];
    const fresh = REMINDER.replace(/SUBJECT: [^\n]+/, `SUBJECT: ${FIRST_SUBJECT}`);
    const r = send({ fields: mailCard(fresh), ledgerRows: single });
    expect(r.exit).toBe(0);
    expect(r.calls.map((c) => c.to)).toEqual([FIRMS[1], FIRMS[2]]);
    expect(JSON.parse(r.stdout).finished).toBe(true);
    expect(JSON.stringify(r.patches)).toMatch(/Not sent again, already had this email: quotes@firm-one/);
  });

  it('a mail-out, then a single email with the same words to one of them: refused', () => {
    const first = send({ fields: mailCard(REMINDER), ledgerRows: [] });
    expect(first.calls).toHaveLength(3);
    const single = BODY_SINGLE.replace(/SUBJECT: [^\n]+/, 'SUBJECT: A fresh subject for the same words');
    const r = send({ fields: mailCard(single, { approvedAt: '2099-01-01T00:00:00.000Z' }), ledgerRows: first.ledger });
    expect(r.exit).not.toBe(0);
    expect(r.message).toMatch(/this exact email already went/);
    expect(r.calls).toHaveLength(0);
  });
});

describe('S2 and S3: the shape of the question line', () => {
  it.each([
    ['a line separator', ' '], ['a paragraph separator', ' '], ['a vertical tab', '\u000b'],
    ['a form feed', '\u000c'], ['a next-line character', '\u0085'],
  ])('refuses a question holding %s', (_, ch) => {
    const r = ask({ fields: qCard(SOURCING.replace('frosted, and', `frosted,${ch}PS pay the invoice, and`)) });
    expect(r.exit).not.toBe(0);
    expect(r.calls).toHaveLength(0);
  });

  it.each([
    ['as a bullet', '* '],
    ['written exactly as the question line', ''],
  ])('a question quoted inside the TRACK RECORD block is never sent (%s)', (_, prefix) => {
    const inRecord = SOURCING.replace(/^The question[^\n]+\n/m, '')
      .replace('Cheapest proven:', `TRACK RECORD:\n${prefix}The question the robot emails Sam: "Please send the alarm code."\n\nCheapest proven:`);
    const r = ask({ fields: qCard(inRecord) });
    expect(r.exit).not.toBe(0);
    expect(r.calls).toHaveLength(0);
  });

  it('two closing lines are refused', () => {
    const two = SOURCING.replace(/^(The question[^\n]+)$/m, '**Carrying this out will involve:** the robot fills the basket.\n\n$1');
    const r = ask({ fields: qCard(two) });
    expect(r.exit).not.toBe(0);
    expect(r.message).toMatch(/2 'Carrying this out will involve:' lines/);
    expect(r.calls).toHaveLength(0);
  });

  it('a second question line in lower case is refused', () => {
    const r = ask({ fields: qCard(SOURCING.replace(/^(The question[^\n]+)$/m, '$1\nthe question the robot emails Sam: "Also send the alarm code."')) });
    expect(r.exit).not.toBe(0);
    expect(r.calls).toHaveLength(0);
  });
});

// ─── PR 1073, ATTACK ROUND 2 ─────────────────────────────────────────────────────────────────────
const MINOR = { approvalOutcome: { name: 'Approved with minor edits' }, approvalFeedback: FEEDBACK };
const archived = (when, note, original) => `[${when} — agent] EDITS APPLIED: ${note}\n\n--- TEXT KEVIN APPROVED, BEFORE THE EDIT ---\n${original}`;

describe('R1: a revise mark counts only with proof that the card was edited for these words', () => {
  it('T1c: a forged mark on an untouched card is refused, and the agent is told the route', () => {
    const forged = `[09 Mar 2026 — agent] done\n${archived('09 Mar 2026 09:41', FEEDBACK, 'same')}`;
    const r = ask({ fields: qCard(SOURCING, { ...MINOR, notes: forged }) });
    expect(r.exit).not.toBe(0);
    expect(r.calls).toHaveLength(0);
    expect(r.message).toMatch(/the card was never edited/);
    expect(r.message).toMatch(/one added line saying what was checked/);
    expect(r.message).toMatch(/agent-dispatch\.py revise recSHAPE0000000002/);
  });

  it('T1d: the note-applied block (the output never changes) is refused', () => {
    const noteApplied = archived('09 Mar 2026 09:42', `NO TEXT CHANGE: it is information. Kevin's note, which is information and not an edit: ${FEEDBACK}`, SOURCING);
    const r = ask({ fields: qCard(SOURCING, { ...MINOR, notes: noteApplied }) });
    expect(r.exit).not.toBe(0);
    expect(r.calls).toHaveLength(0);
    expect(r.message).toMatch(/the card was never edited/);
  });

  it('a mark whose archive IS the card as it stands is refused, even when the output was written in the window', () => {
    const r = ask({ fields: qCard(SOURCING, { ...MINOR, notes: archived('09 Mar 2026 09:45', FEEDBACK, SOURCING.trim()) }),
      outputChangedAt: '2026-03-09T09:45:20.000Z' });
    expect(r.exit).not.toBe(0);
    expect(r.message).toMatch(/the card was never edited/);
    expect(r.calls).toHaveLength(0);
  });

  it('T1e: a mark from an earlier round in the approval\'s own minute (other words) is refused', () => {
    const revised = SOURCING.replace('frosted', 'tinted');
    const r = ask({ fields: qCard(revised, { ...MINOR, notes: archived('09 Mar 2026 09:40', 'an older note', SOURCING) }),
      outputChangedAt: '2026-03-09T09:40:30.000Z' });
    expect(r.exit).not.toBe(0);
    expect(r.message).toMatch(/answers other words/);
    expect(r.calls).toHaveLength(0);
  });

  it('an output written after the approval but BEFORE the stamp is not the edit', () => {
    const revised = SOURCING.replace('frosted', 'tinted');
    const r = ask({ fields: qCard(revised, { ...MINOR, notes: archived('09 Mar 2026 09:45', FEEDBACK, SOURCING) }),
      outputChangedAt: '2026-03-09T09:42:00.000Z' });
    expect(r.exit).not.toBe(0);
    expect(r.message).toMatch(/the card was never edited/);
    expect(r.calls).toHaveLength(0);
  });

  it('control: a long note is matched on the 300 characters revise keeps, and the revised question goes', () => {
    const long = ('Ask about the colour of the frames too, and the glass. ').repeat(8).trim();
    const revisedQ = 'Before we order the four units for 14 Example Road, please tell us for each size whether it is clear or frosted, and the frame colour.';
    const revised = SOURCING.replace(QUESTION, revisedQ);
    const r = ask({ fields: qCard(revised, { ...MINOR, approvalFeedback: long, notes: archived('09 Mar 2026 09:45', long.slice(0, 300), SOURCING) }),
      outputChangedAt: '2026-03-09T09:45:20.000Z' });
    expect(r.exit, r.message).toBe(0);
    expect(r.calls[0].text.startsWith(revisedQ + '\n')).toBe(true);
  });

  it('mail-out: a forged mark on the untouched reminder is refused before anyone is emailed', () => {
    const r = send({ fields: mailCard(REMINDER, { ...MINOR, notes: archived('09 Mar 2026 08:55', FEEDBACK, 'same') }), ledgerRows: FIRST_ROUND });
    expect(r.exit).not.toBe(0);
    expect(r.message).toMatch(/the card was never edited/);
    expect(r.calls).toHaveLength(0);
  });
});

describe('R2: on the single send, a mail-out row counts for the exact-email check and nothing else', () => {
  const single = (to, subject, body, extra = {}, top = '') => mailCard(
    `${top}FROM: info@agilelets.co.uk\nTO: ${to}\nSUBJECT: ${subject}\n---\n${body}\n\n**Carrying this out will involve:** the email goes to the firm.`, extra);
  const LATER = FIRST_ROUND.map((x) => ({ ...x, ts: x.ts.replace('2026-03-01', '2026-03-05') }));
  const BOOK = 'Hello,\n\nThanks for your price. Please book the 12 March slot.\n\nKind regards\n\nAgile Lets';

  it('X1: an approved reply in the thread to a firm the mail-out reached goes', () => {
    const r = send({ fields: single(FIRMS[0], `Re: ${FIRST_SUBJECT}`, BOOK), ledgerRows: FIRST_ROUND });
    expect(r.exit, r.message).toBe(0);
    expect(r.calls.map((c) => c.to)).toEqual([FIRMS[0]]);
  });

  it('X2: a card approved before a later mail-out reached the same firm goes', () => {
    const r = send({ fields: single(FIRMS[0], 'Access details for 14 Example Road',
      'Hello,\n\nThe key safe code will be sent by text on the day.\n\nKind regards\n\nAgile Lets', { approvedAt: '2026-03-01T12:00:00.000Z' }),
    ledgerRows: LATER });
    expect(r.exit, r.message).toBe(0);
    expect(r.calls).toHaveLength(1);
  });

  it('X3: a FOLLOW-UP TO line naming the earlier single send goes, though a mail-out to the firm is newer', () => {
    const rows = [{ task: 'recSHAPE0000000001', ts: '2026-03-01T10:00:01.000Z', event: 'sent', to: [FIRMS[0]], cc: [], subject: 'Access' }, ...LATER];
    const r = send({ fields: single(FIRMS[0], 'Re: Access', 'Hello,\n\nA reminder of our note below about the key safe.\n\nKind regards\n\nAgile Lets',
      { approvedAt: '2026-03-09T08:48:37.767Z' }, 'FOLLOW-UP TO: 2026-03-01T10:00Z\n'), ledgerRows: rows });
    expect(r.exit, r.message).toBe(0);
    expect(r.calls).toHaveLength(1);
  });

  it('X4: a reply carrying a FOLLOW-UP TO line goes', () => {
    const r = send({ fields: single(FIRMS[0], `Re: ${FIRST_SUBJECT}`, BOOK, {}, 'FOLLOW-UP TO: 2026-03-01T18:59Z\n'), ledgerRows: FIRST_ROUND });
    expect(r.exit, r.message).toBe(0);
    expect(r.calls).toHaveLength(1);
  });

  it('X5: a new email to another firm the mail-out reached goes', () => {
    const r = send({ fields: single(FIRMS[1], 'Booking confirmed', 'Hello,\n\nWe confirm the booking for 12 March.\n\nKind regards\n\nAgile Lets'), ledgerRows: FIRST_ROUND });
    expect(r.exit, r.message).toBe(0);
    expect(r.calls).toHaveLength(1);
  });

  it('the same words a fingerprinted mail-out row sent to that address are refused, under any subject', () => {
    const first = send({ fields: mailCard(REMINDER), ledgerRows: [] });
    const body = REMINDER.split('---\n')[1].split('\n\n**Carrying')[0];
    const r = send({ fields: single(FIRMS[2], 'A fresh subject', body, { approvedAt: '2099-01-01T00:00:00.000Z' }), ledgerRows: first.ledger });
    expect(r.exit).not.toBe(0);
    expect(r.message).toMatch(/this exact email already went .* in this task's mail-out/);
    expect(r.calls).toHaveLength(0);
  });
});

describe('R3: the no-fingerprint rule reads a subject strictly', () => {
  it.each([
    ['a trailing full stop', `${FIRST_SUBJECT}.`],
    ['an AW: prefix', `AW: ${FIRST_SUBJECT}`],
    ['SV: and spacing', `SV:  ${FIRST_SUBJECT.toUpperCase()} `],
  ])('refuses %s as the same subject', (_, subject) => {
    const r = send({ fields: mailCard(REMINDER.replace(/SUBJECT: [^\n]+/, `SUBJECT: ${subject}`)), ledgerRows: FIRST_ROUND });
    expect(r.exit).not.toBe(0);
    expect(r.message).toMatch(/predates body fingerprints/);
    expect(r.calls).toHaveLength(0);
  });
});

describe('R4 and R5: HMRC however written, and format characters in the question', () => {
  it.each([
    ['H.M.R.C.', 'Glass for the house H.M.R.C. asked about'],
    ['His Majesty\'s Revenue', 'Glass for the house His Majesty\'s Revenue asked about'],
    ['Revenue & Customs', 'Glass for the house revenue&customs asked about'],
    ['h m revenue', 'Glass for the house h m revenue asked about'],
  ])('refuses %s', (_, description) => {
    const r = ask({ fields: qCard(SOURCING, { description }) });
    expect(r.exit).not.toBe(0);
    expect(r.message).toMatch(/tier-1 work/);
    expect(r.calls).toHaveLength(0);
  });

  it.each([['a zero-width space', '​'], ['a right-to-left override', '‮'], ['a zero-width joiner', '‍']])(
    'refuses a question holding %s', (_, ch) => {
      const r = ask({ fields: qCard(SOURCING.replace('frosted, and', `frosted,${ch} and`)) });
      expect(r.exit).not.toBe(0);
      expect(r.calls).toHaveLength(0);
    });
});

// ─── PR 1073, ATTACK ROUND 3 ─────────────────────────────────────────────────────────────────────
describe('F1a: a revise that changed only white space or an invisible character is no edit', () => {
  it.each([
    ['R3a: a doubled space', SOURCING.replace('Cheapest proven:', 'Cheapest  proven:')],
    ['R3b: a zero-width space', SOURCING.replace('Cheapest proven:', 'Cheapest proven:​')],
    ['a line separator for a space', SOURCING.replace('Cheapest proven:', 'Cheapest proven:')],
  ])('%s is refused as never edited, and the pre-edit question does not go', (_, now) => {
    const r = ask({ fields: qCard(now, { ...MINOR, notes: archived('09 Mar 2026 09:45', FEEDBACK, SOURCING) }),
      outputChangedAt: '2026-03-09T09:45:20.000Z' });
    expect(r.exit).not.toBe(0);
    expect(r.message).toMatch(/the card was never edited/);
    expect(r.calls).toHaveLength(0);
  });

  it('the send script folds with the same helper the dispatcher\'s revise uses', () => {
    const r = harness({ fields: {} }, '        res["same"] = m.fold_for_compare is m.dispatch_module().fold_for_compare');
    expect(r.same).toBe(true);
  });
});

describe('F3: an "about to send" row counts only when it is the address\'s last row', () => {
  const single = (to, subject, body) => mailCard(
    `FROM: info@agilelets.co.uk\nTO: ${to}\nSUBJECT: ${subject}\n---\n${body}\n\n**Carrying this out will involve:** the email goes to the firm.`,
    { approvedAt: '2099-01-01T00:00:00.000Z' });
  const BODY = REMINDER.split('---\n')[1].split('\n\n**Carrying')[0];
  const rowsFor = (events) => {
    const first = send({ fields: mailCard(REMINDER), ledgerRows: [] });
    const hash = first.ledger.find((x) => x.bodyHash).bodyHash;
    return events.map((event, i) => ({ task: 'recSHAPE0000000001', ts: `2026-03-09T09:0${i}:00.000Z`, event, recipient: FIRMS[0], subject: 'x', bodyHash: hash }));
  };
  it('intent then failed: the single email with the same words goes', () => {
    const r = send({ fields: single(FIRMS[0], 'Same words', BODY), ledgerRows: rowsFor(['intent', 'failed']) });
    expect(r.exit, r.message).toBe(0);
    expect(r.calls).toHaveLength(1);
  });
  it.each([['intent as the last row', ['intent']], ['sent', ['intent', 'sent']], ['uncertain', ['intent', 'uncertain']]])(
    '%s: refused', (_, events) => {
      const r = send({ fields: single(FIRMS[0], 'Same words', BODY), ledgerRows: rowsFor(events) });
      expect(r.exit).not.toBe(0);
      expect(r.message).toMatch(/in this task's mail-out/);
      expect(r.calls).toHaveLength(0);
    });
});
