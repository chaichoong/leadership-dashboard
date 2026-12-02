// THE COST DOOR STORES EXPECTED COST AS A MONTHLY FIGURE (2 Dec 2026, finding 20261201-agent-dispatch-1517)
//
// Expected Cost holds a MONTHLY-equivalent for every cost, whatever its frequency, and the cash flow forecast
// turns it back into the real payment (js/cashflow.js costPerOccurrence, and the quarterly/annual lump). A
// RECORD NEW COST line carries the amount PER PAYMENT ("150 | Weekly" is 150 a week). `cost-record.py new`
// wrote the card's figure straight in, so a 150 weekly wage was stored as 150 a month and the forecast read
// 34.62 a week. Now the door stores the monthly equivalent, by the exact inverse of the forecast's own maths,
// and says both figures in words.
//
// Drives the REAL Python with the Airtable calls swapped for recorders (harness shaped from
// tests/cost-record-weekly-and-revise.test.js). Every id, name and amount is invented.
// BACK-TEST: COST_RECORD_PY=<a copy of the old script beside symlinks to scripts/*> npx vitest run <this file>
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import vm from 'node:vm';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DOOR = process.env.COST_RECORD_PY || resolve(ROOT, 'scripts/cost-record.py');
const TASK = 'recTASK0000000001';
const NEWID = 'recNEWC0000000001';
const BIZ = 'recBIZ00000000001';
const CAT = 'recCAT00000000001';
const SUB = 'recSUB00000000001';
const KNOWN = { tblpqkvWJJo8Uu25q: [BIZ], tbleWb8ioptnEwPR8: [CAT], tblOTdRcPf8AgRz25: [SUB], tbl6f0OkAmTC2jbuG: [] };
const EXPECTED_FLD = 'fld9JibXkMpTeMcxw';
const APPROVED = { outcome: 'Approved as-is', sentFor: ['recAGENT00000001'], approvedAt: '2026-11-19T06:00:00.000Z' };

// The forecast's own conversion, read out of js/cashflow.js so a change there is caught here.
function forecast() {
  const sb = { window: {}, document: { getElementById: () => null, querySelectorAll: () => [] },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} }, console, Math, Date, Number, String,
    Object, Array, Set, JSON, isNaN, isFinite, parseFloat, parseInt, WAGES_TARGET_GBP: 650, F: {}, getField: () => undefined };
  vm.createContext(sb);
  vm.runInContext(fs.readFileSync(resolve(ROOT, 'js/cashflow.js'), 'utf8'), sb);
  vm.runInContext('Object.assign(globalThis, { costPerOccurrence })', sb);
  // What one payment is, from a stored monthly Expected Cost: costPerOccurrence for the sub-monthly
  // frequencies, and the lump (monthly x months in the cycle) for Quarterly and Annually.
  return (monthly, freq) => (freq === 'Quarterly' ? monthly * 3 : freq === 'Annually' ? monthly * 12 : sb.costPerOccurrence(monthly, freq));
}
const perPayment = forecast();

function door(argv, output, costFields = {}) {
  const dir = fs.mkdtempSync(join(os.tmpdir(), 'cost-monthly-'));
  const cfg = { argv, dir, TASK, NEWID, KNOWN, costFields, task: { name: 'PAYMENT: a recurring cost', output, created: '2026-11-18T08:00:00.000Z', ...APPROVED } };
  const script = `
import importlib.util, json, os, io, contextlib
cfg = json.loads(${JSON.stringify(JSON.stringify(cfg))})
os.environ["COST_RECORD_LEDGER"] = cfg["dir"] + "/ledger.jsonl"
spec = importlib.util.spec_from_file_location("cr", ${JSON.stringify(DOOR)})
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
m.LEDGER = cfg["dir"] + "/ledger.jsonl"
rc, tr = m.rc, m.tr
costs = [{"id": "recCOST0000000001", "fields": {m.COST_NAME: "An existing cost", **cfg["costFields"]}}]
t = cfg["task"]; creates, comments = [], []
def task_row():
    f = {tr.TK["name"]: t["name"], tr.TK["agentOutput"]: t["output"], tr.TK["approvalOutcome"]: t["outcome"],
         "fld30Yw8SWYVp049g": t["sentFor"], "fldr4Mvf2RzKvhZhi": t["approvedAt"]}
    return {"id": cfg["TASK"], "createdTime": t["created"], "fields": f}
def fetch_all(table, params=None):
    formula = (params or {}).get("filterByFormula") or ""
    if table == m.T_COSTS: return [dict(r) for r in costs if not formula or r["id"] in formula]
    if table == rc.T_TASKS: return [task_row()] if cfg["TASK"] in formula else []
    return [{"id": x, "fields": {}} for x in cfg["KNOWN"].get(table, []) if x in formula]
def api(method, path, payload=None, params=None):
    if method == "POST" and path == m.T_COSTS:
        creates.append(payload); costs.append({"id": cfg["NEWID"], "fields": dict(payload["fields"])}); return {"id": cfg["NEWID"]}
    if method == "PATCH" and path.startswith(m.T_COSTS + "/"):
        row = next(r for r in costs if r["id"] == path.split("/")[1]); row["fields"].update(payload["fields"]); return row
    if method == "POST" and path.endswith("/comments"):
        comments.append(payload["text"]); return {"id": "comX"}
    raise AssertionError("unexpected call " + method + " " + path)
rc.fetch_all = fetch_all; rc.api = api
buf = io.StringIO(); code = None
with contextlib.redirect_stdout(buf):
    code = m.main(cfg["argv"])
made = next((r for r in costs if r["id"] == cfg["NEWID"]), {"fields": {}})
print(json.dumps({"code": code, "out": buf.getvalue(), "creates": creates, "comments": comments, "made": made["fields"],
                  "ledger": open(m.LEDGER).read().splitlines() if os.path.exists(m.LEDGER) else []}))
`;
  const res = JSON.parse(execFileSync('python3', ['-c', script], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim().split('\n').pop());
  res.json = (() => { try { return JSON.parse(res.out); } catch { return null; } })();
  return res;
}

// 9 Oct 2026 is a Friday, so a weekday due day agrees with the first payment.
const CASES = [
  // [frequency, per payment, due, monthly stored, words]
  ['Weekly', '150', 'Friday', 650.00, '£150.00 a week, stored as £650.00 a month'],
  ['Fortnightly', '300', 'Friday', 650.00, '£300.00 a fortnight, stored as £650.00 a month'],
  ['4-Weekly', '600', 'Friday', 650.00, '£600.00 every 4 weeks, stored as £650.00 a month'],
  ['Daily', '10', '9', 304.17, '£10.00 a day, stored as £304.17 a month'],
  ['Monthly', '31.27', '9', 31.27, null],
  ['Quarterly', '90', '9', 30.00, '£90.00 a quarter, stored as £30.00 a month'],
  ['Annually', '29.99', '9', 2.50, '£29.99 a year, stored as £2.50 a month'],
];
const lineFor = (freq, amt, due) => `RECORD NEW COST: Example cost - ${freq} | ${amt} | ${freq} | due ${due} | first 2026-10-09 | no end date`;
const argsFor = (freq, amt, due, extra = []) => ['new', '--name', `Example cost - ${freq}`, '--expected', amt, '--frequency', freq,
  '--due-day', due, '--first-payment', '2026-10-09', '--no-end-date', '--business', BIZ, '--category', CAT, '--sub-category', SUB,
  '--task', TASK, '--why', 'Kevin approved this recurring cost line', ...extra];

describe('cost-record.py new stores the MONTHLY equivalent of the per-payment amount', () => {
  it('the approved weekly wage line: 150 a week is stored as 650.00, and the forecast reads 150.00 a week back', () => {
    const r = door(argsFor('Weekly', '150', 'Friday'), lineFor('Weekly', '150', 'Friday'));
    expect(r.code).toBe(0);
    expect(r.made[EXPECTED_FLD]).toBe(650);
    expect(perPayment(r.made[EXPECTED_FLD], 'Weekly')).toBe(150);
    expect(r.json).toMatchObject({ amountPerPayment: '£150.00', expectedCost: '£650.00', readBack: 'Expected Cost reads £650.00 a month' });
    expect(r.json.storedAs).toBe('£150.00 a week, stored as £650.00 a month, because Expected Cost holds a monthly figure');
    expect(r.comments[0]).toMatch(/£150\.00 a week, stored as £650\.00 a month, because Expected Cost holds a monthly figure/);
    expect(JSON.parse(r.ledger[r.ledger.length - 1])).toMatchObject({ kind: 'create', amountPerPayment: '£150.00', expectedCost: '£650.00' });
  });

  for (const [freq, amt, due, stored, words] of CASES) {
    it(`${freq}: ${amt} per payment is stored as ${stored.toFixed(2)} a month, and the forecast reads ${amt} back`, () => {
      const r = door(argsFor(freq, amt, due), lineFor(freq, amt, due));
      expect(r.code).toBe(0);
      expect(r.made[EXPECTED_FLD]).toBe(stored);
      expect(Math.abs(perPayment(r.made[EXPECTED_FLD], freq) - Number(amt))).toBeLessThan(0.02);   // a penny of rounding at most
      if (words) expect(r.json.storedAs).toContain(words);
      else expect(r.json.storedAs).toMatch(/stored as it is because Expected Cost holds a monthly figure/);
    });
  }

  it('the dry run shows both figures and writes nothing', () => {
    const r = door(argsFor('Weekly', '150', 'Friday', ['--dry-run']), lineFor('Weekly', '150', 'Friday'));
    expect(r.code).toBe(0);
    expect(r.json).toMatchObject({ dryRun: true, amountPerPayment: '£150.00', expectedCost: '£650.00' });
    expect(r.json.storedAs).toMatch(/£150\.00 a week, stored as £650\.00 a month/);
    expect(r.creates).toEqual([]);
  });

  it('the card check still compares the PER-PAYMENT amount Kevin approved (control)', () => {
    // --expected 650 is the monthly figure, not what the card says: refused, nothing written.
    const r = door(argsFor('Weekly', '650', 'Friday'), lineFor('Weekly', '150', 'Friday'));
    expect(r.code).toBe(2);
    expect(r.json.refused).toMatch(/has no line/);
    expect(r.creates).toEqual([]);
  });

  it('every factor is the exact inverse of the forecast (control for drift in js/cashflow.js)', () => {
    for (const [freq] of CASES) {
      const back = JSON.parse(execFileSync('python3', ['-c', `
import importlib.util, json, sys
sys.path.insert(0, ${JSON.stringify(resolve(ROOT, 'scripts'))})
spec = importlib.util.spec_from_file_location("cr", ${JSON.stringify(DOOR)})
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
print(json.dumps(float(m.monthly_equivalent("1200", ${JSON.stringify(freq)}))))`], { encoding: 'utf8' }).trim().split('\n').pop());
      expect(Math.abs(perPayment(back, freq) - 1200)).toBeLessThan(0.05);
    }
  });

  // S1 (2 Dec 2026): for a cost that is not Monthly, only the MONTHLY figure answers the line. A row holding the
  // per-payment figure is the old bug, written: the forecast reads 150 a month (34.62 a week). It is reported
  // with both figures, never counted as written, even when this task's ledger shows the create.
  const owedFor = (line, live, ledger = []) => JSON.parse(execFileSync('python3', ['-c', `
import importlib.util, json, os, sys, tempfile
os.environ["COST_RECORD_LEDGER"] = os.path.join(tempfile.mkdtemp(), "ledger.jsonl")
sys.path.insert(0, ${JSON.stringify(resolve(ROOT, 'scripts'))})
spec = importlib.util.spec_from_file_location("m", ${JSON.stringify(DOOR)})
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
print(json.dumps(m.owed_new_costs(${JSON.stringify(TASK)}, ${JSON.stringify(line)}, "", ${JSON.stringify(live)}, ${JSON.stringify(ledger)})))`],
  { encoding: 'utf8' }).trim().split('\n').pop());
  const WEEKLY = lineFor('Weekly', '150', 'Friday');

  it('owed: a row holding the monthly figure answers the per-payment line', () => {
    expect(owedFor(WEEKLY, [['Example cost - Weekly', 650]])).toEqual([]);
  });

  it('owed: a Weekly row holding the per-payment figure is NOT written; it is reported with both figures', () => {
    const r = owedFor(WEEKLY, [['Example cost - Weekly', 150]]);
    expect(r).toHaveLength(1);
    expect(r[0]).toMatch(/is in the Costs table at £150\.00, which is the figure per payment/);
    expect(r[0]).toMatch(/must read £650\.00 a month \(£150\.00 a week\)/);
    expect(r[0]).toMatch(/Expected Cost = 650\.00/);
  });

  it('owed: the ledger showing the create does not excuse a row at the per-payment figure', () => {
    const made = [{ kind: 'create', task: TASK, name: 'Example cost - Weekly' }];
    expect(owedFor(WEEKLY, [['Example cost - Weekly', 150]], made)).toHaveLength(1);
    expect(owedFor(WEEKLY, [['Some other cost', 5]], made)).toEqual([]);   // renamed since: the ledger still answers
  });

  it('owed controls: a Monthly row at the card figure is written; a row at neither figure is still owed', () => {
    expect(owedFor(lineFor('Monthly', '31.27', '9'), [['Example cost - Monthly', 31.27]])).toEqual([]);
    expect(owedFor(lineFor('Annually', '29.99', '9'), [['Example cost - Annually', 2.5]])).toEqual([]);
    expect(owedFor(lineFor('Annually', '29.99', '9'), [['Example cost - Annually', 29.99]])[0]).toMatch(/£2\.50 a month \(£29\.99 a year\)/);
    const neither = owedFor(WEEKLY, [['Example cost - Weekly', 34.62]]);
    expect(neither).toHaveLength(1);
    expect(neither[0]).toMatch(/is not in the Costs table/);
  });
});

// S2 (2 Dec 2026): `expected` and RECORD CHANGE ... Expected Cost stay MONTHLY. For a cost that is not Monthly the
// dry run, the result and the comment say what the figure means per payment.
describe('cost-record.py expected says what a monthly figure means per payment', () => {
  const CHANGE = 'RECORD CHANGE: recCOST0000000001 Expected Cost = 160';
  const FREQ_FLD = 'fldvozTHvs5VH3lNi';
  const args = (extra = []) => ['expected', 'recCOST0000000001', '160', '--task', TASK, '--why', 'Kevin approved the new figure', ...extra];

  it('Weekly: the dry run says "£160.00 a month, which is £36.92 a week on this Weekly cost" and writes nothing', () => {
    const r = door(args(['--dry-run']), CHANGE, { [EXPECTED_FLD]: 150, [FREQ_FLD]: 'Weekly' });
    expect(r.code).toBe(0);
    expect(r.json).toMatchObject({ dryRun: true, to: '£160.00', means: '£160.00 a month, which is £36.92 a week on this Weekly cost' });
  });

  it('Weekly: the result and the comment carry the same words, and the stored value is the monthly 160', () => {
    const r = door(args(), CHANGE, { [EXPECTED_FLD]: 150, [FREQ_FLD]: 'Weekly' });
    expect(r.code).toBe(0);
    expect(r.json.means).toBe('£160.00 a month, which is £36.92 a week on this Weekly cost');
    expect(r.comments[0]).toMatch(/changed from £150\.00 to £160\.00 a month, which is £36\.92 a week on this Weekly cost/);
  });

  it('Quarterly and Annually say the lump; Monthly says nothing extra (control)', () => {
    expect(door(args(['--dry-run']), CHANGE, { [EXPECTED_FLD]: 150, [FREQ_FLD]: 'Quarterly' }).json.means)
      .toBe('£160.00 a month, which is £480.00 a quarter on this Quarterly cost');
    expect(door(args(['--dry-run']), CHANGE, { [EXPECTED_FLD]: 150, [FREQ_FLD]: 'Annually' }).json.means)
      .toBe('£160.00 a month, which is £1920.00 a year on this Annually cost');
    const monthly = door(args(['--dry-run']), CHANGE, { [EXPECTED_FLD]: 150, [FREQ_FLD]: 'Monthly' });
    expect(monthly.code).toBe(0);
    expect(monthly.json.means).toBeUndefined();
    expect(monthly.json.to).toBe('£160.00');
  });
});
