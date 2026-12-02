// A chase approved together with its first email (Kevin, 1 Dec 2026, fix 2 piece 3: "Crack on", chases included).
//
// 15 chases went out from 17 Nov to 1 Dec 2026 as a SECOND card Kevin had to approve again. An email card may
// now carry its chase ("CHASE AFTER: N days" above the `---`, the chase under "--- CHASE IF NO REPLY ---"),
// and `send-email.py chase` sends it only when every check holds. Each refusal below is paired with the
// success path (the control), which passes with every check in place.
//
// These drive the REAL cmd_send and cmd_chase with the worker, Airtable and the mailbox search replaced by
// fakes and the ledger pointed at a temp file. Every name and address is invented.
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = JSON.stringify(path.join(root, 'scripts/send-email.py'));
const TASK = 'recCHASE000000001';

const CARD = 'TO: office@example-plumbing.test\nSUBJECT: Boiler service at 12 Sample Street\nCHASE AFTER: 7 days\n---\n'
  + 'Hello,\n\nCould you book the annual boiler service at 12 Sample Street?\n\nKind regards,\nKevin\n'
  + '--- CHASE IF NO REPLY ---\n'
  + 'Hello,\n\nJust following up on my email below about the boiler service.\n\nKind regards,\nKevin\n\n'
  + '**Carrying this out will involve:** sending the email now, and the follow-up after 7 days if nobody replies.';

const NOTES = '[01 Dec 2026 09:00 — agent-dispatch] SUBMITTED (round 1) as Correspondence with no new file\n'
  + '[01 Dec 2026 09:00 — agent-dispatch] CHASE APPROVED WITH THIS CARD (round 1): after 7 days, {SHA}';

function run(opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chase-'));
  const ledger = path.join(dir, 'sent-email.jsonl');
  if (opts.rows) fs.writeFileSync(ledger, opts.rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  const out = execFileSync('python3', ['-c', `
import importlib.util, json, sys, argparse, io, contextlib
from datetime import datetime, timedelta, timezone
sys.argv = ["send-email.py"]
spec = importlib.util.spec_from_file_location("se", ${SCRIPT})
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
a = json.loads(sys.stdin.read())
m.SENT_LEDGER = a["ledger"]; m.STATE_DIR = a["dir"]
calls, queries, patches = [], [], []
card = a["card"]
sha = ""
try:
    sha = m.chase_sha(m.parse_email_output(card)["chaseBody"] or "")
except Exception:
    pass
F = {m.AF["name"]: a.get("name", "COMPLIANCE: boiler service, 12 Sample Street"), m.AF["agentOutput"]: card,
     m.AF["taskType"]: {"name": "Correspondence"}, m.AF["status"]: {"name": "Today"},
     m.AF["approvalOutcome"]: {"name": a.get("outcome", "Approved as-is")},
     m.AF["approvedAt"]: a.get("approvedAt", "2026-11-20T09:00:00.000Z"),
     m.AF["notes"]: a.get("notes", ${JSON.stringify(NOTES)}).replace("{SHA}", sha)}
m.get_task = lambda tid: {"id": tid, "createdTime": "2026-11-19T09:00:00.000Z", "fields": F}
m.load_approved.__globals__["approval_evidence_problem"] = lambda f, created: a.get("evidenceProblem", "")
def fake_worker(url, payload=None):
    calls.append(payload)
    if a.get("workerFail"):
        sys.exit("ERROR: worker 500: boom")
    return {"id": "msg-%d" % len(calls), "threadId": "thr-1"}
m.worker_call = fake_worker
def fake_api(method, url, payload=None):
    if method == "PATCH":
        patches.append(payload)
        F.update(payload["fields"])
    return {}
m.api = fake_api
m.search_accounts = lambda: {m.PERSONAL_SENDER.lower()}
def fake_search(q, account):
    queries.append([q, account])
    if a.get("searchFail"):
        raise RuntimeError("worker 503")
    if q.startswith("in:anywhere from:"):
        return (a.get("replies", []), False)
    if q.startswith("in:sent to:"):
        return (a.get("control", [{"id": "msg-1", "threadId": "thr-1"}]), False)
    return (a.get("thread", [{"id": "msg-1", "threadId": "thr-1", "headers": {"from": m.PERSONAL_SENDER}}]),
            bool(a.get("threadTruncated")))
m.mailbox_search = fake_search
res = {"calls": calls, "queries": queries}
def go(fn, ns):
    buf = io.StringIO()
    try:
        with contextlib.redirect_stdout(buf):
            fn(ns)
        return {"exit": 0, "out": buf.getvalue()}
    except SystemExit as e:
        return {"exit": e.code if isinstance(e.code, int) else 1, "message": str(e), "out": buf.getvalue()}
if a.get("firstSend", True):
    res["send"] = go(m.cmd_send, argparse.Namespace(task="${TASK}", dry_run=False, rule=None))
# What changes between the first send and the chase.
rows = [json.loads(l) for l in open(a["ledger"]) if l.strip()] if __import__("os").path.exists(a["ledger"]) else []
if a.get("mutateFirst") and rows:
    for r in rows:
        if r.get("event") == "sent":
            r.update(a["mutateFirst"])
    open(a["ledger"], "w").write("".join(json.dumps(r) + "\\n" for r in rows))
for row in a.get("extraRows", []):
    open(a["ledger"], "a").write(json.dumps(row) + "\\n")
for k, v in (a.get("after") or {}).items():
    key = m.AF[k]
    F[key] = {"name": v} if k in ("status", "approvalOutcome") else v
if a.get("cardAfter") is not None:
    F[m.AF["agentOutput"]] = a["cardAfter"]
sent_ts = next((r["ts"] for r in rows if r.get("event") == "sent"), None)
base = datetime.fromisoformat(sent_ts.replace("Z", "+00:00")) if sent_ts else datetime.now(timezone.utc)
m.utc_now = lambda: base + timedelta(days=a.get("laterDays", 8))
res["firstSentCalls"] = len(calls)
res["chase"] = go(m.cmd_chase, argparse.Namespace(task="${TASK}", dry_run=bool(a.get("dryRun"))))
if a.get("sendAfterCard"):
    F[m.AF["agentOutput"]] = a["sendAfterCard"]
    F[m.AF["approvedAt"]] = (m.utc_now() + timedelta(days=1)).strftime("%Y-%m-%dT%H:%M:%S.000Z")
if a.get("sendAfter") or a.get("sendAfterCard"):
    res["sendAfter"] = go(m.cmd_send, argparse.Namespace(task="${TASK}", dry_run=False, rule=None))
res["notes"] = F[m.AF["notes"]]
res["sha"] = sha
res["ledger"] = [json.loads(l) for l in open(a["ledger"]) if l.strip()] if __import__("os").path.exists(a["ledger"]) else []
print("---JSON---"); print(json.dumps(res))
`], { input: JSON.stringify({ card: CARD, ...opts, ledger, dir }), encoding: 'utf8' });
  return JSON.parse(out.split('---JSON---')[1]);
}

const chased = (r) => r.calls.length - r.firstSentCalls;

describe('the first email of a card with a chase', () => {
  it('sends only the text before the marker, and records the chase on the ledger row', () => {
    const r = run({ laterDays: 1 });
    expect(r.send.exit).toBe(0);
    expect(r.calls[0].text).toBe('Hello,\n\nCould you book the annual boiler service at 12 Sample Street?\n\nKind regards,\nKevin');
    expect(r.calls[0].text).not.toMatch(/following up|CHASE/);
    const sent = r.ledger.find((x) => x.event === 'sent' && x.kind === 'send');
    expect(sent).toMatchObject({ chaseAfterDays: 7, chaseSha: r.sha, approvedAt: '2026-11-20T09:00:00.000Z' });
    expect(sent.outputSha).toMatch(/^[0-9a-f]{16}$/);
  });
});

describe('send-email.py chase: the success path (the control for every refusal)', () => {
  it('sends the chase body and nothing else, as Re: to the same people, once', () => {
    const r = run();
    expect(r.chase.exit).toBe(0);
    expect(chased(r)).toBe(1);
    const c = r.calls[r.calls.length - 1];
    expect(c.text).toBe('Hello,\n\nJust following up on my email below about the boiler service.\n\nKind regards,\nKevin');
    expect(c.subject).toBe('Re: Boiler service at 12 Sample Street');
    expect(c.to).toBe('office@example-plumbing.test');
    const row = r.ledger.find((x) => x.kind === 'chase' && x.event === 'sent');
    expect(row).toMatchObject({ chaseSha: r.sha, chaseAfterDays: 7 });
    expect(row.evidence).toMatchObject({ replies: 0, searched: 1, controls: [1] });
    expect(r.notes).toMatch(/SENT: follow-up to office@example-plumbing\.test .*\(approved with the first email on 20 Nov 2026/);
    // The reply search, its control and the thread read, in the mailbox that sent the email.
    expect(r.queries.map((q) => q[0].replace(/\d{9,}/g, 'EPOCH'))).toEqual([
      'in:anywhere from:office@example-plumbing.test after:EPOCH',
      'in:sent to:office@example-plumbing.test after:EPOCH',
      'in:anywhere after:EPOCH subject:"Boiler service at 12 Sample Street"',
    ]);
  });

  it('--dry-run runs every check and sends nothing', () => {
    const r = run({ dryRun: true });
    expect(r.chase.exit).toBe(0);
    expect(chased(r)).toBe(0);
    expect(JSON.parse(r.chase.out)).toMatchObject({ dryRun: true, wouldSend: true });
    expect(r.ledger.filter((x) => x.kind === 'chase')).toHaveLength(0);
  });

  it('a second chase on the same card is refused: one chase per card, ever', () => {
    const r = run({ extraRows: [{ task: TASK, ts: '2026-11-30T09:00:00.000Z', kind: 'chase', event: 'sent', to: ['office@example-plumbing.test'] }] });
    expect(r.chase.message).toMatch(/already on record.*One chase per card/);
    expect(chased(r)).toBe(0);
  });
});

describe('(a) the approval', () => {
  it('a minor-edits approval is refused', () => {
    const r = run({ outcome: 'Approved with minor edits' });
    expect(r.chase.message).toMatch(/approved as-is/);
    expect(r.chase.message).toMatch(/Way forward: prepare the chase as a normal card/);
    expect(chased(r)).toBe(0);
  });
  it('no approval evidence is refused through load_approved', () => {
    const r = run({ firstSend: false, evidenceProblem: 'Approved At is blank' });
    expect(r.chase.message).toMatch(/chase not sent.*Approved At is blank/s);
    expect(r.calls).toHaveLength(0);
  });
  it('a rent chase is refused', () => {
    const r = run({ name: 'RENT LATE: 12 Sample Street' });
    expect(r.chase.message).toMatch(/rent chase/);
    expect(chased(r)).toBe(0);
  });
});

describe('(b) the stamp, the first send and the card agree', () => {
  it('no code-written stamp is refused', () => {
    const r = run({ notes: '[01 Dec 2026 09:00 — agent-dispatch] SUBMITTED (round 1) as Correspondence with no new file' });
    expect(r.chase.message).toMatch(/exactly one code-written/);
    expect(chased(r)).toBe(0);
  });
  it('a stamp for an earlier round is refused', () => {
    const r = run({ notes: NOTES + '\n[02 Dec 2026 09:00 — agent-dispatch] SUBMITTED (round 2) as Correspondence with no new file' });
    expect(r.chase.message).toMatch(/round 2/);
    expect(chased(r)).toBe(0);
  });
  it('a stamp naming another chase is refused', () => {
    const r = run({ notes: NOTES.replace('{SHA}', '0123456789abcdef') });
    expect(r.chase.message).toMatch(/not the chase stamped/);
    expect(chased(r)).toBe(0);
  });
  it('a typed copy of the mark beside the real stamp is refused', () => {
    const r = run({ notes: NOTES + '\n[01 Dec 2026 10:00 — agent] CHASE APPROVED WITH THIS CARD' });
    expect(r.chase.message).toMatch(/exactly one code-written/);
    expect(chased(r)).toBe(0);
  });
  it('a card edited after the first email is refused', () => {
    const r = run({ cardAfter: CARD.replace('Could you book', 'Could you please book') });
    expect(r.chase.message).toMatch(/changed after the first email/);
    expect(chased(r)).toBe(0);
  });
  it('an approval re-stamped after the first email is refused', () => {
    const r = run({ mutateFirst: { approvedAt: '2026-11-19T09:00:00.000Z' } });
    expect(r.chase.message).toMatch(/changed after the first email/);
    expect(chased(r)).toBe(0);
  });
  it('a first send that recorded no chase is refused', () => {
    const r = run({ mutateFirst: { chaseSha: null, chaseAfterDays: null } });
    expect(r.chase.message).toMatch(/does not record this chase/);
    expect(chased(r)).toBe(0);
  });
  it('a card whose chase was taken off is refused', () => {
    const plain = CARD.replace('CHASE AFTER: 7 days\n', '').replace(/--- CHASE IF NO REPLY ---[\s\S]*?\n\n\*\*/, '\n**');
    const r = run({ cardAfter: plain });
    expect(r.chase.message).toMatch(/carries no chase/);
    expect(chased(r)).toBe(0);
  });
});

describe('(c) exactly one first email, under this approval', () => {
  it('no first email is refused', () => {
    const r = run({ firstSend: false });
    expect(r.chase.message).toMatch(/holds 0 sent emails/);
    expect(r.calls).toHaveLength(0);
  });
  it('two earlier emails are refused', () => {
    const r = run({ extraRows: [{ task: TASK, ts: '2026-11-25T09:00:00.000Z', kind: 'send', event: 'sent', to: ['office@example-plumbing.test'], cc: [] }] });
    expect(r.chase.message).toMatch(/holds 2 sent emails/);
    expect(chased(r)).toBe(0);
  });
  it('a first email sent before the approval is refused', () => {
    const r = run({ approvedAt: '2027-01-01T09:00:00.000Z', mutateFirst: { approvedAt: '2027-01-01T09:00:00.000Z' }, firstSend: true });
    expect(r.chase.message).toMatch(/did not go under this approval/);
    expect(chased(r)).toBe(0);
  });
});

describe('(d) the wait', () => {
  it('before N days is refused, with the date to look again', () => {
    const r = run({ laterDays: 3 });
    expect(r.chase.message).toMatch(/due after 7 days/);
    expect(chased(r)).toBe(0);
  });
  it('more than N + 14 days is refused', () => {
    const r = run({ laterDays: 22 });
    expect(r.chase.message).toMatch(/more than 21 days ago/);
    expect(chased(r)).toBe(0);
  });
  it('at exactly N + 14 days it still goes (control)', () => {
    expect(run({ laterDays: 21 }).chase.exit).toBe(0);
  });
});

describe('(e) the task is open and Kevin has said nothing since', () => {
  it('a Completed task is refused', () => {
    const r = run({ after: { status: 'Completed' } });
    expect(r.chase.message).toMatch(/Completed/);
    expect(chased(r)).toBe(0);
  });
  it('words in Approval Feedback are refused', () => {
    const r = run({ after: { approvalFeedback: 'Hold off, I spoke to them.' } });
    expect(r.chase.message).toMatch(/Approval Feedback/);
    expect(chased(r)).toBe(0);
  });
  it('a Feedback History line after the approval is refused', () => {
    const r = run({ after: { feedbackHistory: '[2026-11-21 10:00] Leave this one.' } });
    expect(r.chase.message).toMatch(/wrote on this task at 2026-11-21 10:00/);
    expect(chased(r)).toBe(0);
  });
  it('a Feedback History line from before the approval does not stop it (control)', () => {
    expect(run({ after: { feedbackHistory: '[2026-11-19 10:00] Earlier round.' } }).chase.exit).toBe(0);
  });
});

describe('(f) nobody replied, proved in the mailbox that sent it', () => {
  it('a reply from a recipient stops the chase and says to handle the reply', () => {
    const r = run({ replies: [{ id: 'r1', threadId: 'thr-1' }] });
    expect(r.chase.message).toMatch(/a reply arrived/);
    expect(r.chase.message).toMatch(/read the reply and handle it/);
    expect(chased(r)).toBe(0);
  });
  it('a search that fails is refused, never read as no reply', () => {
    const r = run({ searchFail: true });
    expect(r.chase.message).toMatch(/mailbox search failed/);
    expect(chased(r)).toBe(0);
  });
  it('a control that cannot find the first email is refused', () => {
    const r = run({ control: [] });
    expect(r.chase.message).toMatch(/control search found no copy/);
    expect(chased(r)).toBe(0);
  });
  it('a control that finds other mail but not the first email is refused', () => {
    const r = run({ control: [{ id: 'other', threadId: 'thr-9' }] });
    expect(r.chase.message).toMatch(/control search found no copy/);
    expect(chased(r)).toBe(0);
  });
  it('someone else writing in the thread stops the chase', () => {
    const r = run({ thread: [{ id: 'x', threadId: 'thr-1', headers: { from: 'Office Manager <manager@example-plumbing.test>' } }] });
    expect(r.chase.message).toMatch(/someone else wrote in the first email's thread/);
    expect(chased(r)).toBe(0);
  });
  it('a thread read cut short is refused', () => {
    const r = run({ threadTruncated: true });
    expect(r.chase.message).toMatch(/one page holds/);
    expect(chased(r)).toBe(0);
  });
});

describe('(g) the exact-body rule still applies', () => {
  it('a chase whose words are the first email word for word is refused', () => {
    const same = CARD.replace(/--- CHASE IF NO REPLY ---\n[\s\S]*?\n\n\*\*/,
      '--- CHASE IF NO REPLY ---\nHello,\n\nCould you book the annual boiler service at 12 Sample Street?\n\nKind regards,\nKevin\n\n**');
    const r = run({ card: same });
    expect(r.chase.message).toMatch(/chase's words already went/);
    expect(chased(r)).toBe(0);
  });
});

describe('the script\'s own offline selftest', () => {
  it('passes, chase checks included', () => {
    const out = execFileSync('python3', [path.join(root, 'scripts/send-email.py'), 'selftest'], { encoding: 'utf8' });
    expect(out).toMatch(/PASS chase: first email stops at the marker/);
    expect(out).toMatch(/selftest OK/);
  });
});

describe('a chase is an email on the task for every later send', () => {
  it('after a chase, a plain send of the same card is refused', () => {
    const r = run({ sendAfter: true });
    expect(r.chase.exit).toBe(0);
    expect(r.sendAfter.message).toMatch(/already sent at .* nothing has been approved since/);
    expect(r.calls).toHaveLength(2);
  });

  it('a later card repeating the chase word for word is refused, under a new approval and a new subject', () => {
    const again = 'TO: office@example-plumbing.test\nSUBJECT: Boiler service, a second note\n---\n'
      + 'Hello,\n\nJust following up on my email below about the boiler service.\n\nKind regards,\nKevin';
    const r = run({ sendAfterCard: again });
    expect(r.chase.exit).toBe(0);
    expect(r.sendAfter.message).toMatch(/this exact email already went/);
    expect(r.calls).toHaveLength(2);
  });
});
