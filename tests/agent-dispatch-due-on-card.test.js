import { describe, it, expect } from 'vitest';
import { execFileSync } from 'child_process';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';

// A DATE KEVIN APPROVED HAD NO DOOR (findings 20261124-agent-dispatch-1434 and 20261119-agent-dispatch-1376).
//
// `due --quote` reads Kevin's own words in the TARGET task's newest note. A DEADLINE FIX card gives neither:
// he approves the card as-is with an empty box, and the date belongs to the task the card is ABOUT. On 19 and
// 24 Nov 2026 two such cards were approved and refused (exit 2, nothing written), one of them to a date already
// past, which `due` refuses by design. Both tasks sat behind a TOOL wall for days.
//
// `due TARGET DATE --on-card CARD` is the door, on the same terms as `decided --on-card`: a real approval as
// it stands, no words of his with it, and ONE LINE of the card's own approved output naming THIS record id
// AND this exact date with its year. A past date is allowed on this route only.
//
// These tests drive the real cmd_due against in-memory tasks. Ids, names and sums are invented.

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DISPATCH = resolve(ROOT, 'scripts/agent-dispatch.py');

const TARGET = 'recTARGETCARDxx1';
const CARD = 'recFIXCARDxxxxx1';
const OTHER = 'recOTHERTASKxxx1';

const goodCard = [
  'DEADLINE FIX, the chase card: its Due Date and the date in its own description disagree.',
  '',
  'What I read (live record):',
  `- Record ${TARGET}, field Due Date, old 2026-11-23, new 2026-11-05.`,
  '',
  '**Carrying this out will involve:** moving one date on one card. Nothing is sent or paid.',
].join('\n');

function run(args, over = {}) {
  const out = execFileSync('python3', ['-c', `
import importlib.util, json, sys, urllib.request
from datetime import datetime, timezone
def boom(*a, **k): raise RuntimeError("network call in a test")
urllib.request.urlopen = boom
sys.path.insert(0, ${JSON.stringify(resolve(ROOT, 'scripts'))})
spec = importlib.util.spec_from_file_location("m", ${JSON.stringify(DISPATCH)})
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
AF = m.AF
m.today_london = lambda: "2026-11-24"
over = json.loads(sys.argv[2])
TASKS = {
  "${TARGET}": {"id": "${TARGET}", "createdTime": "2026-10-01T09:00:00.000Z",
                "fields": {AF["name"]: "INBOUND (follow-up): a chase", AF["status"]: "Today",
                           AF["dueDate"]: "2026-11-23", AF["notes"]: ""}},
  "${CARD}": {"id": "${CARD}", "createdTime": "2026-11-24T07:13:21.000Z",
              "fields": {AF["name"]: "DEADLINE FIX: the chase card's due date disagrees",
                         AF["status"]: "Today", AF["dueDate"]: "2026-11-24",
                         AF["agentOutput"]: over.get("card", ${JSON.stringify(goodCard)}),
                         AF["approvalOutcome"]: "Approved as-is",
                         AF["approvedAt"]: "2026-11-24T12:23:06.596Z",
                         AF["sentForApprovalBy"]: ["recAGENTxxxxxxxx1"], AF["notes"]: ""}},
}
for k, v in (over.get("target") or {}).items():
    TASKS["${TARGET}"]["fields"][AF[k]] = v
for k, v in (over.get("cardFields") or {}).items():
    TASKS["${CARD}"]["fields"][AF[k]] = v
for k in (over.get("clearCard") or []):
    TASKS["${CARD}"]["fields"].pop(AF[k], None)
m.get_task = lambda tid: json.loads(json.dumps(TASKS[tid]))
written = []
def patch_task(tid, fields):
    written.append({"task": tid, "fields": {k: v for k, v in fields.items()}})
    TASKS[tid]["fields"].update(fields)
    return TASKS[tid]
m.patch_task = patch_task
m.datetime = datetime
import io, contextlib, types
a = json.loads(sys.argv[1])
args = types.SimpleNamespace(task=a["task"], date=a["date"], why=a["why"],
                             quote=a.get("quote"), on_card=a.get("on_card"))
buf = io.StringIO()
code = 0
err = ""
try:
    with contextlib.redirect_stdout(buf):
        code = m.cmd_due(args)
except SystemExit as e:
    code = e.code if isinstance(e.code, int) else 1
    err = "" if isinstance(e.code, int) else str(e.code)
except Exception as e:                                                  # a crash is never a refusal
    code = 99; err = f"{type(e).__name__}: {e}"
print(json.dumps({"code": code, "out": buf.getvalue().strip(), "err": err,
                  "writes": written,
                  "due": TASKS["${TARGET}"]["fields"].get(AF["dueDate"]),
                  "status": TASKS["${TARGET}"]["fields"].get(AF["status"]),
                  "notes": TASKS["${TARGET}"]["fields"].get(AF["notes"], "")}))
`, JSON.stringify(args), JSON.stringify(over)], { encoding: 'utf8' });
  return JSON.parse(String(out).trim().split('\n').pop());
}

// cmd_due's own stdout is captured inside the runner, so the line this reads is the runner's report.
const due = (task, date, why, auth = {}, over = {}) => run({ task, date, why, ...auth }, over);

describe('due --on-card: a date Kevin approved as-is', () => {
  it('moves a PAST date when one line of his approved card names the record and the date', () => {
    const r = due(TARGET, '2026-11-05', 'the letter deadline its own description gives', { on_card: CARD });
    expect(r.code).toBe(0);
    expect(r.due).toBe('2026-11-05');
    expect(r.status).toBe('Today');                       // a past date is due now, never Upcoming
    expect(r.notes).toContain('DUE MOVED from 2026-11-23 to 2026-11-05');
    expect(r.notes).toContain(`approved card ${CARD} as-is`);
    expect(r.notes).not.toContain('Kevin: "');            // no quote is invented on this route
  });

  it('takes a date written out with its year, and a future date stays Upcoming', () => {
    const card = `- Record ${TARGET}, field Due Date: move it to Wednesday 2 December 2026, the hearing day.`;
    const r = due(TARGET, '2026-12-02', 'the day of the court hearing', { on_card: CARD }, { card });
    expect(r.code).toBe(0);
    expect(r.due).toBe('2026-12-02');
    expect(r.status).toBe('Upcoming');
  });

  it('refuses a card that never names the record: a task NAME is not a record', () => {
    const card = 'RECOMMENDED: change the 18 Example Street council tax card\'s due date to Wednesday 2 December 2026.';
    const r = due(TARGET, '2026-12-02', 'the day of the court hearing', { on_card: CARD }, { card });
    expect(r.code).toBe(2);
    expect(r.out).toContain('never name');
    expect(r.due).toBe('2026-11-23');
    expect(r.writes).toEqual([]);
  });

  it('refuses a date no line of the card names beside the record', () => {
    const r = due(TARGET, '2026-12-25', 'a date the card does not give', { on_card: CARD });
    expect(r.code).toBe(2);
    expect(r.out).toContain('names both');
    expect(r.writes).toEqual([]);
  });

  it('refuses the record and the date on SEPARATE lines', () => {
    const card = [`- Record ${TARGET}, field Due Date.`, '- The letter deadline is 2026-11-05.'].join('\n');
    const r = due(TARGET, '2026-11-05', 'the letter deadline', { on_card: CARD }, { card });
    expect(r.code).toBe(2);
    expect(r.out).toContain('names both');
    expect(r.writes).toEqual([]);
  });

  it('refuses a card Kevin has not approved as-is, or approved with words', () => {
    const notAsIs = due(TARGET, '2026-11-05', 'the letter deadline', { on_card: CARD },
                        { cardFields: { approvalOutcome: 'Approved with minor edits' } });
    expect(notAsIs.code).toBe(2);
    expect(notAsIs.out).toContain('as-is');
    const withWords = due(TARGET, '2026-11-05', 'the letter deadline', { on_card: CARD },
                          { cardFields: { approvalFeedback: 'use the 12th instead' } });
    expect(withWords.code).toBe(2);
    expect(withWords.out).toContain('his words decide');
    expect(withWords.writes).toEqual([]);
  });

  it('refuses a typed approval with no real marks on the card', () => {
    const r = due(TARGET, '2026-11-05', 'the letter deadline', { on_card: CARD },
                  { clearCard: ['sentForApprovalBy'] });
    expect(r.code).toBe(2);
    expect(r.out).toContain('no real approval');
    expect(r.writes).toEqual([]);
  });

  it('refuses a card approved BEFORE the target card it names was created', () => {
    const r = due(TARGET, '2026-11-05', 'the letter deadline', { on_card: CARD },
                  { cardFields: { approvedAt: '2026-11-24T07:00:00.000Z' } });
    expect(r.code).toBe(2);
    expect(r.out).toContain('no real approval');
  });

  it('keeps every status refusal: Kevin\'s own queue, a robot\'s hands, a closed task', () => {
    for (const [status, words] of [['Approval', 'knock-back'], ['In Progress', 'robot holds'],
                                   ['Completed', 'the task is Completed']]) {
      const r = due(TARGET, '2026-11-05', 'the letter deadline', { on_card: CARD }, { target: { status } });
      expect(r.code).toBe(2);
      expect(r.out).toContain(words);
      expect(r.writes).toEqual([]);
    }
  });

  it('needs exactly one authority, and leaves --quote exactly as it was', () => {
    const both = due(TARGET, '2026-11-05', 'the letter deadline',
                     { on_card: CARD, quote: 'move it to the 5th please' });
    expect(both.code).not.toBe(0);
    expect(both.err).toContain('never both');
    const neither = due(TARGET, '2026-11-05', 'the letter deadline');
    expect(neither.code).not.toBe(0);
    expect(neither.err).toContain('never both and never neither');
    // The quoted route still refuses a past date, and still needs his newest words on the task itself.
    const past = due(TARGET, '2026-11-05', 'the letter deadline',
                     { quote: 'move it back to the fifth of November please' });
    expect(past.code).toBe(2);
    expect(past.out).toContain('is in the past');
    expect(past.writes).toEqual([]);
  });
});
