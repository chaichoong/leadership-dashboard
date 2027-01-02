// A BANK LINE WITH NO TENANCY (approved build recAjAUrGsrJqfDZK). On 3 Dec 2026 two rent payments were reconciled but
// had no Tenancy link, so the rent check counted the rent as unpaid, and no door wrote that link.
// `tenancy-record.py link-payment` does, and refuses anything that could put a stranger's money on a tenancy. These
// drive the REAL door with Airtable swapped for recorders. Every id, name, date and figure below is invented.
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DOOR = resolve(ROOT, 'scripts/tenancy-record.py');
const TEN = 'recTENANCYlink001';
const OTHER = 'recTENANCYother01';
const TASK = 'recTASKlink000001';
const TX = 'recTXlink00000001';
const TENANCY_LINK = 'fldPmAMmxwqs4SdPa';
// The Transactions fields by id, as js/config.js names them (txReportAmount, txReconciled, txName, txSplitCount, txDate).
const LINE = {
  fldot7iisZeL3WrdR: 450, fldxKX1IbIFcAOnn5: true, fldsbuAJCTsXHug4C: 'FASTER PAYMENT A EXAMPLE',
  fld20FWX7yjM8P2Kz: 1, fldoyQ6Rr9cHp3bgQ: '2026-11-20',
};

// line: changes to the bank line (null drops the field). txReply: 'none' (no such row) or 'error' (no records key).
// afterPatch: 'blank' or 'error', what the read-back sees. commentFails: the comment POST raises.
function door(argv, { line = {}, linked = true, end = null, txReply = '', afterPatch = '', commentFails = false } = {}) {
  const fields = Object.fromEntries(Object.entries({ ...LINE, ...line }).filter(([, v]) => v !== null));
  const dir = fs.mkdtempSync(join(os.tmpdir(), 'link-payment-'));
  const cfg = { argv, dir, fields, linked, end, txReply, afterPatch, commentFails, TEN, TASK, TX };
  const script = `
import importlib.util, json, io, contextlib, os
cfg = json.loads(${JSON.stringify(JSON.stringify(cfg))})
os.environ["TENANCY_RECORD_LEDGER"] = cfg["dir"] + "/ledger.jsonl"
spec = importlib.util.spec_from_file_location("tr", ${JSON.stringify(DOOR)})
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
rc = m.rc
patches, posted, fields = [], [], dict(cfg["fields"])
def fetch_all(table, params=None):
    formula = (params or {}).get("filterByFormula") or ""
    if table == rc.T_TENANCIES and cfg["TEN"] in formula:
        return [{"id": cfg["TEN"], "fields": {rc.TY["start"]: "2026-01-10", rc.TY["end"]: cfg["end"]}}]
    if table == rc.T_TASKS and cfg["TASK"] in formula:
        return [{"id": cfg["TASK"], "createdTime": "2026-11-21T08:00:00.000Z", "fields": {
            m.TK["name"]: "RENT LATE: Unit 1 - 2 Example Street", m.TK["tenancies"]: [cfg["TEN"]] if cfg["linked"] else []}}]
    return []
def api(method, path, payload=None, params=None):
    if method == "GET" and path == "tbln0gzhCAorFc3zB":
        assert params["returnFieldsByFieldId"] == "true"
        if cfg["txReply"] == "error" or (patches and cfg["afterPatch"] == "error"):
            return {"error": "UNKNOWN"}
        if cfg["txReply"] == "none" or cfg["TX"] not in params["filterByFormula"]:
            return {"records": []}
        return {"records": [{"id": cfg["TX"], "fields": {k: v for k, v in fields.items() if k in params["fields[]"]}}]}
    if method == "PATCH":
        patches.append([path, payload])
        if not cfg["afterPatch"]:
            fields.update(payload["fields"])
        return {"id": cfg["TX"]}
    if method == "POST" and path == rc.T_TENANCIES + "/" + cfg["TEN"] + "/comments":
        if cfg["commentFails"]:
            raise RuntimeError("Airtable POST comments 500: down")
        posted.append(payload["text"]); return {"id": "comLINK0001"}
    raise AssertionError("unexpected call " + method + " " + path)
rc.fetch_all, rc.api = fetch_all, api
buf = io.StringIO()
with contextlib.redirect_stdout(buf):
    code = m.main(cfg["argv"])
rows = [json.loads(x) for x in open(m.LEDGER)] if os.path.exists(m.LEDGER) else []
print(json.dumps({"code": code, "out": json.loads(buf.getvalue()), "patches": patches, "posted": posted, "ledger": rows}))`;
  try {
    return JSON.parse(execFileSync('python3', ['-c', script], { encoding: 'utf8' }).trim().split('\n').pop());
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const ARGS = (tx = TX) => ['link-payment', TEN, '--transaction', tx, '--task', TASK, '--why', 'the payer name is the tenant on this tenancy'];
const PATCH = [`tbln0gzhCAorFc3zB/${TX}`, { fields: { [TENANCY_LINK]: [TEN] } }];

describe('tenancy-record link-payment: a reconciled rent payment with no tenancy is linked to the right one', () => {
  it('writes only the Tenancy link, reads it back, comments once and logs it', () => {
    const r = door(ARGS());
    expect(r.code).toBe(0);
    expect(r.patches).toEqual([PATCH]);
    expect(r.out).toEqual({ tenancy: TEN, transaction: TX, date: '2026-11-20', amount: 450, linked: true, task: TASK, commented: true });
    expect(r.posted).toHaveLength(1);
    for (const part of [TX, '£450.00', '20 Nov 2026', 'FASTER PAYMENT A EXAMPLE', TASK, 'Why: the payer name is the tenant']) {
      expect(r.posted[0]).toContain(part);
    }
    expect(r.posted[0]).not.toContain('after the tenancy ended');
    expect(r.ledger).toHaveLength(1);
    expect(r.ledger[0]).toMatchObject({ kind: 'link-payment', tenancy: TEN, transaction: TX, date: '2026-11-20', amount: 450, task: TASK });
    expect(r.ledger[0].why).toMatch(/payer name/);
  });

  it('a line already linked to this tenancy is left alone, so a re-run is safe', () => {
    const r = door(ARGS(), { line: { [TENANCY_LINK]: [TEN] } });
    expect([r.code, r.patches, r.posted, r.ledger]).toEqual([0, [], [], []]);
    expect(r.out.unchanged).toBe('already linked to this tenancy');
  });

  const refusals = {
    'linked to another tenancy': [{ line: { [TENANCY_LINK]: [OTHER] } }, /already linked to another tenancy \(recTENANCYother01\).*card/],
    'linked to this tenancy and another': [{ line: { [TENANCY_LINK]: [TEN, OTHER] } }, /already linked to another tenancy/],
    'money out': [{ line: { fldot7iisZeL3WrdR: -450 } }, /only money in can be rent/],
    'a zero amount': [{ line: { fldot7iisZeL3WrdR: 0 } }, /only money in can be rent/],
    'a blank amount': [{ line: { fldot7iisZeL3WrdR: null } }, /amount reads blank/],
    'not reconciled': [{ line: { fldxKX1IbIFcAOnn5: null } }, /not reconciled/],
    'a split parent': [{ line: { fld20FWX7yjM8P2Kz: 2 } }, /split parent/],
    'a blank date': [{ line: { fldoyQ6Rr9cHp3bgQ: null } }, /date is blank or unreadable/],
    'dated 40 days before the tenancy began': [{ line: { fldoyQ6Rr9cHp3bgQ: '2025-12-01' } }, /before the tenancy began/],
    'a task that does not name the tenancy': [{ linked: false }, /does not name tenancy/],
    'an id that is not in Transactions': [{ txReply: 'none' }, /is not in the Transactions table/],
    'a Transactions reply with no records list': [{ txReply: 'error' }, /no records list, so it cannot be trusted/],
  };
  it.each(Object.entries(refusals))('refuses %s and writes nothing', (_, [opts, why]) => {
    const r = door(ARGS(), opts);
    expect([r.code, r.patches, r.posted, r.ledger]).toEqual([2, [], [], []]);
    expect(r.out.refused).toMatch(why);
  });

  it('refuses a --transaction that is not a record id', () => {
    const r = door(ARGS("recTXlink00000001' or 1"));
    expect([r.code, r.patches, r.posted]).toEqual([2, [], []]);
    expect(r.out.refused).toMatch(/is not a record id/);
  });

  it('a first payment up to 31 days before the start is linked', () => {
    expect(door(ARGS(), { line: { fldoyQ6Rr9cHp3bgQ: '2025-12-10' } }).patches).toEqual([PATCH]);
  });

  it('a link that did not land, or could not be read back, fails loudly with no comment', () => {
    const blank = door(ARGS(), { afterPatch: 'blank' });
    expect([blank.code, blank.patches, blank.posted]).toEqual([1, [PATCH], []]);
    expect(blank.ledger.map((x) => x.kind)).toEqual(['unlanded']);
    expect(blank.out.failed).toMatch(/did not land/);
    const unread = door(ARGS(), { afterPatch: 'error' });
    expect([unread.code, unread.posted, unread.ledger.map((x) => x.kind)]).toEqual([1, [], ['unlanded']]);
    expect(unread.out.failed).toMatch(/was sent but could not be read back/);
  });

  it('a comment that fails is said and the link stands', () => {
    const r = door(ARGS(), { commentFails: true });
    expect([r.code, r.patches]).toEqual([1, [PATCH]]);
    expect(r.out.linked).toBe(true);
    expect(r.out.commentProblem).toMatch(/was linked but the tenancy comment failed/);
  });

  it('--dry-run writes nothing', () => {
    const r = door([...ARGS(), '--dry-run']);
    expect([r.code, r.patches, r.posted, r.ledger]).toEqual([0, [], [], []]);
    expect(r.out).toMatchObject({ date: '2026-11-20', amount: 450, from: 'blank', to: TEN, dryRun: true });
  });

  it('arrears paid after the tenancy ended are linked, and the comment says so', () => {
    const r = door(ARGS(), { end: '2026-10-31' });
    expect([r.code, r.patches]).toEqual([0, [PATCH]]);
    expect(r.posted[0]).toContain('(paid after the tenancy ended)');
  });
});
