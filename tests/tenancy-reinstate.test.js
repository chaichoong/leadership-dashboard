// The reinstate door: scripts/tenancy-record.py reinstate (finding 20261120-agent-dispatch-1388).
//
// A tenancy was ended as a move-out, Kevin ruled two days later that the tenant had not gone, and nothing could put
// it back: move-out had no reverse, the Cash Flow Voids page has no undo, and the rules forbid a hand PATCH on a unit's
// Void state. The approved task sat on that wall for twelve days.
//
// This runs the REAL command (python3 scripts/tenancy-record.py reinstate ...) as a child process against a fake
// Airtable served over HTTP on 127.0.0.1 (AIRTABLE_API_BASE, the override scripts/check-data-invariants.py uses), so
// the door's own reads, pagination, read-backs and the "no records key" case go through the code that runs for real.
//
// BACK-TEST: on the script from before the change every test that runs `reinstate` fails (argparse: "invalid
// choice: 'reinstate'"). The copy must sit beside the modules it imports:
//   git show origin/main:scripts/tenancy-record.py > scripts/_pre.py
//   TENANCY_RECORD_PY=$PWD/scripts/_pre.py npx vitest run tests/tenancy-reinstate.test.js; rm scripts/_pre.py
//
// Every record id, name, date and amount below is invented.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFile } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DOOR = process.env.TENANCY_RECORD_PY || resolve(ROOT, 'scripts/tenancy-record.py');

const T = { tenancies: 'tblN51a88qTDB6iMH', tenants: 'tblX4elTuu01gwBYh', units: 'tblM3mZCR5kiEdWMj',
            legacy: 'tblCGmeUTyx1N7LNe', tasks: 'tblqB8b22hKBL4PF1', tx: 'tbln0gzhCAorFc3zB' };
const F = { end: 'fldwHhhKAq4f1nY9e', status: 'fldxU3dPUnbK0SCDq', start: 'fld2rPXwwV8dXb1zF', ref: 'fldyNVvFn4x8GY14q',
            customers: 'fld1i5bDoHL3B6rUf', unit: 'fld7cjLLEHKAx49OK',
            tenantName: 'fldxBKW7QnujSDWqA', tenantStatus: 'fldAXzP9SGIHiAhrv', tenantUnit: 'fldeLsZYqbKS77S2V',
            tenantTenancies: 'fldWijr5nOIcKJMP4',
            unitName: 'fldr8sliyu8h2jw9t', unitStatus: 'fldBvqysXBm9rIm0E', unitTenancies: 'fldxOnUDg49C2PNVW',
            unitTenanciesCopy: 'fldmpIYp1cN0eQgWt', unitTenants: 'fldQO09UAFRf07V7q',
            taskName: 'fldgFjGBw6bTKJFCD', output: 'fldzswp8fx6PqpLQ5', outcome: 'fldrHBSr6qoUfaKuZ',
            sentFor: 'fld30Yw8SWYVp049g', approvedAt: 'fldr4Mvf2RzKvhZhi', taskTenancies: 'fldmne4RYJU22ICub',
            txTenancy: 'fldPmAMmxwqs4SdPa', txDate: 'fldoyQ6Rr9cHp3bgQ', taskStatus: 'fldx4qCw17UfrKpaN',
            taskNotes: 'fldR7apBzSp3oxFxz', legacyStart: 'fldR2a1ih3MB9cuAc', legacyEnd: 'fldliClwlyIDdoraL' };

const TEN = 'recTENANCY0000001';
const TASK = 'recTASK0000000001';
const TENANT = 'recTENANT00000001';
const TENANT_B = 'recTENANT00000002';
const STRANGER = 'recTENANT00000099';
const UNIT = 'recUNIT0000000001';
const UNIT2 = 'recUNIT0000000002';
const OTHER = 'recOTHERTEN000001';
const LEGACY = 'recLEGACYROW00001';
const GHOST = 'recGHOSTTEN000001';
const OLDTASK = 'recOLDTASK0000001';
const UNIT_NAME = 'Unit 1 - 18 Example Road';
const END = '2026-01-15';
const MOVED_AT = '2026-01-18T08:00:00.000Z';
// What the Cash Flow Voids page's Moved out button leaves on the tenancy (js/cfv.js moRun), in shape.
const PAGE = `18 Jan 2026: moved out on 15 Jan 2026, ended from the Cash Flow Voids page.
Task cancelled: RENT LATE: ${UNIT_NAME}, rent due 15 Jan (reminder) (${OLDTASK}).
${UNIT_NAME}: Void.
A Tenant: Former, unlinked from the unit.
End date ${END}, payment status cleared (was In Payment).`;
const VALUE = `unit ${UNIT} (${UNIT_NAME}), In Payment, move-out ${END} undone, tenants ${TENANT}`;
const LINE = `RECORD CHANGE: ${TEN} Reinstate = ${VALUE}`;
const EVIDENCE = 'the tenant answered the door on 20 January and still has the keys';

// ─── the fake Airtable ──────────────────────────────────────────────
let server, port;
let world;          // the tables, comments and faults for the run in progress

function fresh(o = {}) {
  const task = { [F.taskName]: 'TENANCY REINSTATE: the tenant has not moved out', [F.taskTenancies]: [TEN],
                 [F.output]: `The tenant has not gone. If you approve:\n${LINE}`, [F.outcome]: 'Approved as-is',
                 [F.sentFor]: ['recAGENT00000001'], [F.approvedAt]: '2026-01-21T10:00:00.000Z', ...o.task };
  for (const k of Object.keys(task)) if (task[k] === null) delete task[k];
  const tables = {
    [T.tenancies]: {
      [TEN]: { [F.end]: END, [F.start]: '2025-01-15', [F.ref]: 'REF/MINE', [F.customers]: [TENANT], [F.unit]: [UNIT], ...o.tenancy },
      ...(o.others || {}),
    },
    [T.tasks]: { [TASK]: task, ...(o.rentTasks || {}) },
    [T.tenants]: {
      [TENANT]: { [F.tenantName]: 'A Tenant', [F.tenantStatus]: 'Former', [F.tenantTenancies]: [TEN], ...o.tenant },
      ...(o.tenants || {}),
    },
    [T.units]: {
      [UNIT]: { [F.unitName]: UNIT_NAME, [F.unitStatus]: 'Void', [F.unitTenancies]: [TEN], [F.unitTenanciesCopy]: [],
                ...o.unit },
    },
    [T.legacy]: Object.fromEntries((o.legacy || []).map(i => (typeof i === 'string' ? [i, {}] : [i.id, i.fields]))),
    [T.tx]: o.tx || {},
  };
  for (const t of Object.values(tables)) for (const r of Object.values(t)) {
    for (const k of Object.keys(r)) if (r[k] === null || r[k] === undefined) delete r[k];
  }
  return { tables, comments: o.comments || [{ id: 'comMOVE', text: PAGE, createdTime: MOVED_AT }],
           noRecords: o.noRecords || null, nonJson: o.nonJson || null, failRead: o.failRead || null, noComments: !!o.noComments,
           failAt: o.failAt || null, taskCreated: o.taskCreated || '2026-01-20T08:00:00.000Z', errorAt: o.errorAt || null, pageSize: o.pageSize || 100,
           writes: [], posted: [], reads: [] };
}

function send(res, code, body) {
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

function handle(req, res) {
  let body = '';
  req.on('data', c => { body += c; });
  req.on('end', () => {
    const url = new URL(req.url, 'http://x');
    const parts = url.pathname.split('/').filter(Boolean);       // v0, app, table, [record], [comments]
    const [, , table, rec, sub] = parts;
    if (sub === 'comments') {
      if (req.method === 'GET') return send(res, 200, world.noComments ? {} : { comments: world.comments });
      const text = JSON.parse(body).text;
      world.posted.push(text);
      world.comments.push({ id: `com${world.posted.length}`, text, createdTime: new Date().toISOString() });
      return send(res, 200, { id: `com${world.posted.length}` });
    }
    const rows = world.tables[table];
    if (req.method === 'PATCH') {
      const fields = JSON.parse(body).fields;
      if (Object.keys(fields).includes(world.errorAt)) return send(res, 422, { error: { type: 'INVALID_VALUE' } });
      world.writes.push({ table, rec, fields });
      for (const [k, v] of Object.entries(fields)) {
        if (k === world.failAt) continue;                       // a write Airtable answered 200 to and did not keep
        if (v === null || (Array.isArray(v) && !v.length)) delete rows[rec][k]; else rows[rec][k] = v;
      }
      return send(res, 200, { id: rec, fields: rows[rec] });
    }
    if (req.method !== 'GET' || !rows) return send(res, 404, { error: 'NOT_FOUND' });
    const formula = url.searchParams.get('filterByFormula') || '';
    world.reads.push({ table, formula });
    if (world.failRead === table) return send(res, 503, { error: 'SERVICE_UNAVAILABLE' });
    if (world.noRecords === table) return send(res, 200, { error: 'a reply with no records key' });
    if (world.nonJson === table) { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end('<html>gateway</html>'); }
    const find = formula.match(/FIND\('([^']+)'/);
    if (find) {
      const hits = Object.entries(rows).filter(([, f]) => String(f[F.taskName] || '').startsWith('RENT LATE: ')
        && String(f[F.taskNotes] || '').includes(find[1])).map(([id, f]) => ({ id, fields: f }));
      return send(res, 200, { records: hits });
    }
    const ids = [...formula.matchAll(/RECORD_ID\(\)='(rec\w+)'/g)].map(m => m[1]);
    const wanted = url.searchParams.getAll('fields[]');
    const all = Object.entries(rows).filter(([id]) => formula.startsWith('IS_AFTER') || ids.includes(id))
      .map(([id, f]) => ({ id, createdTime: id === TASK ? world.taskCreated : '2025-01-01T00:00:00.000Z',
                           fields: wanted.length ? Object.fromEntries(Object.entries(f).filter(([k]) => wanted.includes(k))) : f }));
    const from = Number(url.searchParams.get('offset') || 0);
    const page = all.slice(from, from + world.pageSize);
    return send(res, 200, { records: page, ...(from + world.pageSize < all.length ? { offset: String(from + world.pageSize) } : {}) });
  });
}

beforeAll(async () => {
  server = http.createServer(handle);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  port = server.address().port;
});
afterAll(() => new Promise(r => server.close(r)));

// Runs the real command. A refusal exits 2, a stopped write 1.
async function door(argv, o = {}) {
  world = fresh(o);
  const dir = fs.mkdtempSync(join(os.tmpdir(), 'tenancy-reinstate-'));
  const ledger = join(dir, 'ledger.jsonl');
  if (o.preLedger) fs.writeFileSync(ledger, o.preLedger.map(r => JSON.stringify(r)).join('\n') + '\n');
  const before = o.preLedger ? o.preLedger.length : 0;
  const { code, stdout, stderr } = await new Promise(done => execFile('python3', [DOOR, ...argv], {
    encoding: 'utf8', timeout: 25000,
    env: { ...process.env, AIRTABLE_API_BASE: `http://127.0.0.1:${port}`, TENANCY_RECORD_LEDGER: ledger },
  }, (err, so, se) => done({ code: err ? err.code : 0, stdout: so, stderr: se })));
  const rows = fs.existsSync(ledger) ? fs.readFileSync(ledger, 'utf8').split('\n').filter(Boolean).slice(before).map(l => JSON.parse(l)) : [];
  fs.rmSync(dir, { recursive: true, force: true });
  let json = null;
  try { json = JSON.parse(stdout); } catch { /* left null: the assertion on it says what came back */ }
  return { code, stdout, stderr, json, rows, writes: world.writes, posted: world.posted, reads: world.reads, tables: world.tables };
}

const CMD = ['reinstate', TEN, '--task', TASK, '--evidence', EVIDENCE];
const dry = (o) => door(CMD, o);
const apply = (o) => door([...CMD, '--apply'], o);

// A refusal exits 2, says why, and has written nothing anywhere: no field, no comment, no ledger line.
const stubLine = () => `STUB BASE IN USE: http://127.0.0.1:${port}\n`;
function refused(r, why) {
  expect(r.stderr).toBe(stubLine());
  expect(r.json.stubBase).toBe(true);
  expect(r.code, r.stdout).toBe(2);
  expect(r.json.refused).toMatch(why);
  expect([...r.writes, ...r.posted, ...r.rows]).toEqual([]);
}
// The records as a live tenancy reads them.
function live(r) {
  const t = r.tables;
  expect(t[T.tenancies][TEN][F.end]).toBeUndefined();
  expect(t[T.tenancies][TEN][F.status]).toBe('In Payment');
  expect(t[T.tenants][TENANT][F.tenantStatus]).toBe('Active');
  expect(t[T.tenants][TENANT][F.tenantUnit]).toEqual([UNIT]);
  expect(t[T.units][UNIT][F.unitStatus]).toBe('Occupied');
}

describe('tenancy-record.py reinstate: the gap (finding 1388)', () => {
  it('puts a moved-out tenancy back as live on an approved card, in reverse order, each write read back', async () => {
    const r = await apply();
    expect(r.stderr).toBe(stubLine());
    expect(r.code, r.stdout).toBe(0);
    expect(r.json.stubBase).toBe(true);
    expect(r.writes).toEqual([
      { table: T.units, rec: UNIT, fields: { [F.unitStatus]: 'Occupied' } },
      { table: T.tenants, rec: TENANT, fields: { [F.tenantStatus]: 'Active', [F.tenantUnit]: [UNIT] } },
      { table: T.tenancies, rec: TEN, fields: { [F.status]: 'In Payment' } },
      { table: T.tenancies, rec: TEN, fields: { [F.end]: null } },
    ]);
    live(r);
    // Every write is read back off its own table, by a list, after it lands.
    for (const [table, id] of [[T.units, UNIT], [T.tenants, TENANT], [T.tenancies, TEN]]) {
      expect(r.reads.filter(x => x.table === table && x.formula === `RECORD_ID()='${id}'`).length, table).toBeGreaterThan(1);
    }
    expect(r.posted).toHaveLength(1);
    for (const s of [/^\d{2} \w{3} \d{4} \d{2}:\d{2}: reinstated: the move-out of 15 Jan 2026 is undone/, TASK,
                     'was 2026-01-15', 'back to In Payment', `A Tenant Active and on ${UNIT_NAME}`, `${UNIT_NAME} Occupied`,
                     'still has the keys', `left cancelled: ${OLDTASK}`]) expect(r.posted[0]).toMatch(s);
    expect(r.rows.map(x => x.kind)).toEqual(['reinstate-start', 'reinstate']);
    expect(r.rows[1]).toMatchObject({ tenancy: TEN, task: TASK, moveOut: END, why: EVIDENCE });
  });

  it('is a dry run by default: every change by field name, old and new, and nothing written', async () => {
    const r = await dry();
    expect(r.code, r.stdout).toBe(0);
    expect(r.json).toMatchObject({ dryRun: true, approved: true, tenancy: TEN, unit: UNIT, status: 'In Payment',
                                   moveOut: END, cancelledTasks: [OLDTASK], cardLine: LINE });
    expect(r.json.changes).toEqual([
      { table: 'Rental Units', record: UNIT, field: 'Unit Status', from: 'Void', to: 'Occupied' },
      { table: 'Tenants', record: TENANT, field: 'Tenant Status', from: 'Former', to: 'Active' },
      { table: 'Tenants', record: TENANT, field: 'Current Unit', from: [], to: [UNIT] },
      { table: 'Tenancies', record: TEN, field: 'Payment Status (Unified)', from: '', to: 'In Payment' },
      { table: 'Tenancies', record: TEN, field: 'Tenancy End Date', from: END, to: '' },
    ]);
    expect([...r.writes, ...r.posted, ...r.rows]).toEqual([]);
  });

  it('says which payments on this tenancy are dated after the move-out', async () => {
    const tx = { recTX00000000001: { [F.txTenancy]: [TEN], [F.txDate]: '2026-01-20' },
                 recTX00000000002: { [F.txTenancy]: [OTHER], [F.txDate]: '2026-01-20' } };
    const r = await dry({ tx });
    expect(r.json.paymentsSince).toEqual(['recTX00000000001']);
  });
});

describe('tenancy-record.py reinstate: no approval, no write', () => {
  it('without the approved card the dry run says what the card must carry, and --apply refuses', async () => {
    const none = { task: { [F.outcome]: null, [F.sentFor]: null, [F.approvedAt]: null, [F.output]: '' } };
    const d = await dry(none);
    expect(d.code).toBe(0);
    expect(d.json).toMatchObject({ dryRun: true, approved: false, cardLine: LINE });
    expect(d.json.approvalProblem).toMatch(/has not approved/);
    expect([...d.writes, ...d.posted, ...d.rows]).toEqual([]);
    const r = await apply(none);
    refused(r, /has not approved/);
    expect(r.json.refused).toContain(LINE);
  });

  it('refuses a card without the real approval marks, approved with edits, or before the move-out was recorded', async () => {
    refused(await apply({ task: { [F.sentFor]: null } }), /never went through the approval gate/);
    refused(await apply({ task: { [F.approvedAt]: null } }), /no approval was ever recorded/);
    refused(await apply({ task: { [F.outcome]: 'Approved with minor edits' } }), /not Approved as-is/);
    refused(await apply({ task: { [F.approvedAt]: '2026-01-17T10:00:00.000Z' } }), /earlier than the task itself/);
    // A card made and approved before the move-out was recorded is not an approval to undo it, even at that moment.
    for (const at of ['2026-01-17T10:00:00.000Z', MOVED_AT]) {
      refused(await apply({ taskCreated: '2026-01-10T08:00:00.000Z', task: { [F.approvedAt]: at } }), /before this move-out was recorded/);
    }
  });

  it('refuses a card whose quote does not name this tenancy, this unit, this status and this move-out', async () => {
    for (const bad of [LINE.replace(TEN, OTHER), LINE.replace(UNIT, UNIT2), LINE.replace('In Payment', 'CFV'),
                       LINE.replace(END, '2026-01-16'), LINE.replace('Example', 'Sample'), 'Please put the tenancy back.']) {
      const r = await apply({ task: { [F.output]: bad } });
      refused(r, /has no line 'RECORD CHANGE/);
      expect(r.json.refused).toContain(LINE);
    }
  });
});

describe('tenancy-record.py reinstate: each refusal writes nothing', () => {
  it('the tenancy is not ended', async () => {
    refused(await apply({ tenancy: { [F.end]: null } }), /has no end date, so it is not ended/);
  });

  it('the unit has another live tenancy through its Tenancies link', async () => {
    const r = await apply({ unit: { [F.unitTenancies]: [TEN, OTHER] }, others: { [OTHER]: { [F.ref]: 'REF/OTHER' } } });
    refused(r, /has another live tenancy/);
    expect(r.json.refused).toContain(OTHER);
    // A tenancy that ends in the future is still live.
    refused(await apply({ unit: { [F.unitTenancies]: [TEN, OTHER] }, others: { [OTHER]: { [F.end]: '2099-01-01' } } }),
            /has another live tenancy/);
  });

  it('the unit has another live tenancy through its Tenancies copy link', async () => {
    refused(await apply({ unit: { [F.unitTenanciesCopy]: [OTHER] }, others: { [OTHER]: {} } }), /has another live tenancy/);
  });

  it('a tenancy on the unit in neither the Tenancies table nor the legacy one is a doubt', async () => {
    refused(await apply({ unit: { [F.unitTenanciesCopy]: [GHOST] } }), /not in the Tenancies table or the legacy one/);
  });

  it('the controls: an ENDED other tenancy, and a row proved to be in the dead legacy table, do not stop it', async () => {
    expect((await apply({ unit: { [F.unitTenancies]: [TEN, OTHER] }, others: { [OTHER]: { [F.end]: '2025-01-10' } } })).code).toBe(0);
    expect((await apply({ unit: { [F.unitTenanciesCopy]: [LEGACY] }, legacy: [LEGACY] })).code).toBe(0);
  });

  it('someone else is on the unit with no tenancy yet', async () => {
    refused(await apply({ unit: { [F.unitTenants]: [STRANGER] },
                          tenants: { [STRANGER]: { [F.tenantName]: 'Someone Else', [F.tenantStatus]: 'Active' } } }),
            /room has been given to someone else/);
    // The control: a Former tenant still linked to the unit is not living there.
    expect((await apply({ unit: { [F.unitTenants]: [STRANGER] },
                          tenants: { [STRANGER]: { [F.tenantName]: 'Someone Else', [F.tenantStatus]: 'Former' } } })).code).toBe(0);
  });

  it('the unit is not linked, or two are', async () => {
    refused(await apply({ tenancy: { [F.unit]: null } }), /links 0 rental units/);
    refused(await apply({ tenancy: { [F.unit]: [UNIT, UNIT2] } }), /links 2 rental units/);
  });

  it('the tenant now has a different current unit', async () => {
    refused(await apply({ tenant: { [F.tenantUnit]: [UNIT2] } }), /has a different current unit now/);
  });

  it('the tenant is on another live tenancy', async () => {
    refused(await apply({ tenant: { [F.tenantTenancies]: [TEN, OTHER] }, others: { [OTHER]: {} } }), /has another live tenancy/);
  });

  it('a field no longer reads what the move-out left', async () => {
    refused(await apply({ unit: { [F.unitStatus]: 'Rent Ready' } }), /not the Void the move-out left/);
    refused(await apply({ tenant: { [F.tenantStatus]: 'Pending' } }), /not the Former the move-out left/);
    refused(await apply({ tenancy: { [F.status]: 'CFV' } }), /Payment Status reads 'CFV'/);
  });

  it('there is no move-out on record: a formal end is never undone here', async () => {
    refused(await apply({ comments: [] }), /no move-out on record/);
    refused(await apply({ comments: [{ id: 'c', text: `Roy writes: ${PAGE}`, createdTime: MOVED_AT }] }), /no move-out on record/);
  });

  it('a hand comment can never write the record this door reads', async () => {
    refused(await door(['comment', TEN, '--task', TASK, '--text', 'reinstated: the move-out of 15 Jan 2026 is undone, on a card.']),
            /record the move-out and reinstate doors write/);
  });
});

describe('tenancy-record.py reinstate: a blank read is a STOP', () => {
  for (const [name, table] of Object.entries({ tenancy: T.tenancies, task: T.tasks, unit: T.units, tenant: T.tenants,
                                                payments: T.tx })) {
    it(`a ${name} read with no records key refuses`, async () => {
      refused(await apply({ noRecords: table }), /no records list/);
    });
  }

  it('the legacy-table read with no records key refuses, so "that link is dead" is never read from an error', async () => {
    refused(await apply({ unit: { [F.unitTenanciesCopy]: [LEGACY] }, legacy: [LEGACY], noRecords: T.legacy }), /no records list/);
  });

  it('a failed read refuses, and a record that is not in its own table refuses', async () => {
    refused(await apply({ failRead: T.units }), /the read of rental unit .* failed/);
    refused(await apply({ tenancy: { [F.unit]: [UNIT2] } }), /is not in the Rental Units table/);
    refused(await apply({ tenancy: { [F.customers]: [STRANGER] }, task: { [F.output]: LINE.replace(TENANT, STRANGER) } }),
            /is not in the Tenants table/);
  });

  it('comments that come back without a comments list refuse', async () => {
    refused(await apply({ noComments: true }), /comments on tenancy .* could not be read/);
  });

  it('a list that runs to a second page is read to the end', async () => {
    const r = await apply({ pageSize: 1, unit: { [F.unitTenancies]: [TEN, OTHER, 'recOTHERTEN000002'] },
                            others: { [OTHER]: { [F.end]: '2025-01-10' }, recOTHERTEN000002: {} } });
    refused(r, /recOTHERTEN000002/);
  });
});

describe('tenancy-record.py reinstate: never half a reinstate reported as done', () => {
  const stops = [[F.unitStatus, /Occupied did not land/, 0], [F.tenantStatus, /Active and on .* did not land/, 1],
                 [F.tenantUnit, /Active and on .* did not land/, 1], [F.status, /Payment Status In Payment did not land/, 2],
                 [F.end, /End Date removed did not land/, 3]];
  for (const [field, what, landed] of stops) {
    it(`a read-back that differs after writing ${field} stops, says what landed, and leaves the end date`, async () => {
      const r = await apply({ failAt: field });
      expect(r.code, r.stdout).toBe(1);
      expect(r.json.failed).toMatch(what);
      expect(r.json.failed).toMatch(/NOT confirmed: /);
      expect(r.writes).toHaveLength(landed + 1);
      expect(r.posted).toEqual([]);
      expect(r.rows.map(x => x.kind)).toEqual(['reinstate-start', 'partial']);
      expect(r.rows[1].done).toHaveLength(landed);
      expect(r.tables[T.tenancies][TEN][F.end]).toBe(END);
    });
  }

  it('a write Airtable rejects stops the same way', async () => {
    const r = await apply({ errorAt: F.status });
    expect(r.code).toBe(1);
    expect(r.json.failed).toMatch(/Payment Status In Payment did not land/);
    expect(r.tables[T.tenancies][TEN][F.end]).toBe(END);
  });

  it('the same command finishes a stopped run, and without its own start on record a live-looking field refuses', async () => {
    const half = { unit: { [F.unitStatus]: 'Occupied' }, tenant: { [F.tenantStatus]: 'Active', [F.tenantUnit]: [UNIT] } };
    const start = { kind: 'reinstate-start', tenancy: TEN, at: '2026-01-21T12:00:00+00:00' };
    const r = await apply({ ...half, preLedger: [start] });
    expect(r.code, r.stdout).toBe(0);
    expect(r.writes.map(w => w.fields)).toEqual([{ [F.status]: 'In Payment' }, { [F.end]: null }]);
    live(r);
    refused(await apply(half), /reads 'Occupied', not the Void/);
  });

  it('a move-out already undone is never undone twice', async () => {
    const said = { id: 'c2', text: '22 Jan 2026 12:00: reinstated: the move-out of 15 Jan 2026 is undone, on a card.',
                   createdTime: '2026-01-22T12:00:00.000Z' };
    refused(await apply({ comments: [{ id: 'c', text: PAGE, createdTime: MOVED_AT }, said] }), /undone already/);
  });
});

describe('tenancy-record.py move-out after a reinstatement', () => {
  // The move-out door keys "never twice" on its ledger. Without this, a tenancy it moved out and this door reinstated
  // could never be moved out again, and the approval of the move-out that was undone would still stand on its card.
  const ROW = { kind: 'move-out', tenancy: TEN, end: END, at: '2026-01-18T09:00:00+00:00' };
  const UNDONE = { kind: 'reinstate', tenancy: TEN, at: '2026-01-21T12:00:00+00:00' };
  const liveNow = { tenancy: { [F.end]: null, [F.status]: 'In Payment' },
                    tenant: { [F.tenantStatus]: 'Active', [F.tenantUnit]: [UNIT] }, unit: { [F.unitStatus]: 'Occupied' },
                    comments: [] };
  const moveOut = (approvedAt, preLedger) => door(['move-out', TEN, '--end', '2026-02-01', '--task', TASK, '--evidence',
                                                   'the keys came back on 1 February', '--dry-run'],
    { ...liveNow, preLedger, task: { [F.output]: `RECORD CHANGE: ${TEN} Move-out = 2026-02-01`, [F.approvedAt]: approvedAt } });

  it('a new move-out, approved since the reinstatement, goes through', async () => {
    const r = await moveOut('2026-01-25T10:00:00.000Z', [ROW, UNDONE]);
    expect(r.code, r.stdout).toBe(0);
    expect(r.json.dryRun).toBe(true);
  });

  it('an approval from before the reinstatement never moves the tenant out again', async () => {
    refused(await moveOut('2026-01-21T10:00:00.000Z', [ROW, UNDONE]), /before tenancy .* was reinstated/);
  });

  it('the control: with no reinstatement, a second move-out is still refused', async () => {
    refused(await moveOut('2026-01-25T10:00:00.000Z', [ROW]), /was moved out already/);
  });
});

describe('review of PR 1072: the card names the people (M1)', () => {
  // A joint tenancy. B was ALREADY Former before the move-out and only lost the unit, but the page wrote the same
  // words it writes for a tenant it marked Former. Only the ids on Kevin's card are put back.
  const joint = (o = {}) => ({
    tenancy: { [F.customers]: [TENANT, TENANT_B] },
    tenants: { [TENANT_B]: { [F.tenantName]: 'B Tenant', [F.tenantStatus]: 'Former', [F.tenantTenancies]: [TEN] } },
    comments: [{ id: 'm', text: PAGE.replace('A Tenant: Former, unlinked from the unit.',
                 'A Tenant: Former, unlinked from the unit.\nB Tenant: Former, unlinked from the unit.'), createdTime: MOVED_AT }],
    ...o,
  });

  it('puts back only the tenant the card names; the other stays Former and off the unit', async () => {
    const r = await apply(joint());
    expect(r.code, r.stdout).toBe(0);
    expect(r.tables[T.tenants][TENANT][F.tenantStatus]).toBe('Active');
    expect(r.tables[T.tenants][TENANT_B][F.tenantStatus]).toBe('Former');
    expect(r.tables[T.tenants][TENANT_B][F.tenantUnit]).toBeUndefined();
    expect(r.writes.filter(w => w.rec === TENANT_B)).toEqual([]);
  });

  it('a dry run with no names on the card says the card must name them; --apply refuses', async () => {
    const card = { task: { [F.output]: `RECORD CHANGE: ${TEN} Reinstate = unit ${UNIT} (${UNIT_NAME}), In Payment, move-out ${END} undone` } };
    const d = await dry(joint(card));
    expect(d.json.needsNames).toMatch(/card must name only the tenant ids/);
    expect(d.json.cardLine).toBe(`${LINE.replace(TENANT, `${TENANT} ${TENANT_B}`)}`);
    // A card with no tenant ids can never match the line, which always names them.
    refused(await apply(joint(card)), /has no line 'RECORD CHANGE/);
  });

  it('refuses a card naming a tenant not on the tenancy, or one the move-out did not change', async () => {
    refused(await apply(joint({ task: { [F.output]: LINE.replace(TENANT, `${TENANT} recTENANT00000077`) } })), /not on tenancy/);
    const unchanged = joint({ comments: [{ id: 'm', text: PAGE.replace('A Tenant: Former, unlinked from the unit.',
      'A Tenant: Former, unlinked from the unit.\nB Tenant: no change needed.'), createdTime: MOVED_AT }],
      task: { [F.output]: LINE.replace(TENANT, `${TENANT} ${TENANT_B}`) } });
    refused(await apply(unchanged), /did not change them/);
  });

  it('the card names fewer tenants than the move-out door changed: refused, the people must match', async () => {
    const row = { kind: 'move-out', tenancy: TEN, end: END, at: '2026-01-18T09:00:00+00:00',
                  tenants: [{ id: TENANT, status: 'Active', unit: [UNIT] }, { id: TENANT_B, status: 'Active', unit: [UNIT] }],
                  written: [`tenancy ${TEN} End Date ${END}`, `tenant ${TENANT} (A Tenant) Former and off ${UNIT_NAME}`,
                            `tenant ${TENANT_B} (B Tenant) Former and off ${UNIT_NAME}`, `unit ${UNIT} (${UNIT_NAME}) Void`] };
    const text = `18 Jan 2026 09:00: moved out 15 Jan 2026. Tenancy ended and its payment status cleared (was In Payment); the rest.`;
    const o = { tenancy: { [F.customers]: [TENANT, TENANT_B] }, preLedger: [row],
                tenants: { [TENANT_B]: { [F.tenantName]: 'B Tenant', [F.tenantStatus]: 'Former', [F.tenantTenancies]: [TEN] } },
                comments: [{ id: 'm', text, createdTime: '2026-01-18T09:00:00.000Z' }] };
    refused(await apply(o), /Kevin approves the people/);
    // The control: the card that names both goes through.
    expect((await apply({ ...o, task: { [F.output]: LINE.replace(TENANT, `${TENANT} ${TENANT_B}`) } })).code).toBe(0);
  });

  it('on a single tenancy the card must name the same tenant the door would write', async () => {
    refused(await apply({ task: { [F.output]: `RECORD CHANGE: ${TEN} Reinstate = unit ${UNIT} (${UNIT_NAME}), In Payment, move-out ${END} undone` } }),
            /has no line 'RECORD CHANGE/);
  });
});

describe('review of PR 1072: an old move-out card over a stopped reinstate (M2)', () => {
  const START = { kind: 'reinstate-start', tenancy: TEN, at: '2026-01-21T12:00:00+00:00' };
  const stopped = (approvedAt) => ({
    unit: { [F.unitStatus]: 'Occupied' }, tenant: { [F.tenantStatus]: 'Active', [F.tenantUnit]: [UNIT] },
    preLedger: [START], taskCreated: '2026-01-10T08:00:00.000Z',
    task: { [F.output]: `RECORD CHANGE: ${TEN} Move-out = ${END}`, [F.approvedAt]: approvedAt } });
  const moveOut = (o) => door(['move-out', TEN, '--end', END, '--task', TASK, '--evidence', 'the keys came back on 15 January'], o);

  it('the approval of the move-out being undone never re-voids the unit', async () => {
    const r = await moveOut(stopped('2026-01-17T10:00:00.000Z'));
    refused(r, /before tenancy .* was reinstated/);
    expect(r.tables[T.units][UNIT][F.unitStatus]).toBe('Occupied');
  });

  it('the control: a fresh move-out approval dated after the reinstate started still goes through', async () => {
    const r = await door(['move-out', TEN, '--end', END, '--task', TASK, '--evidence', 'the keys came back on 15 January', '--dry-run'],
                         stopped('2026-01-25T10:00:00.000Z'));
    expect(r.code, r.stdout).toBe(0);
  });
});

describe('review of PR 1072: a room let again in the gap (S1)', () => {
  it('refuses a tenancy on the unit that started after the move-out, even one that has ended', async () => {
    refused(await apply({ unit: { [F.unitTenancies]: [TEN, OTHER] },
                          others: { [OTHER]: { [F.start]: '2026-01-20', [F.end]: '2026-02-10' } } }), /started after the move-out/);
    refused(await apply({ unit: { [F.unitTenanciesCopy]: [LEGACY] },
                          legacy: [{ id: LEGACY, fields: { [F.legacyStart]: '2026-01-20', [F.legacyEnd]: '2026-02-10' } }] }),
            /started after the move-out/);
  });

  it('refuses a later tenancy on the tenant, even one that has ended', async () => {
    refused(await apply({ tenant: { [F.tenantTenancies]: [TEN, OTHER] },
                          others: { [OTHER]: { [F.start]: '2026-01-20', [F.end]: '2026-02-01' } } }), /started after the move-out/);
  });

  it('refuses an ended tenancy with no start date that ran past the move-out', async () => {
    refused(await apply({ unit: { [F.unitTenancies]: [TEN, OTHER] }, others: { [OTHER]: { [F.end]: '2026-02-10' } } }),
            /no start date that ran past the move-out/);
  });

  it('the control: an older tenancy that ended before the move-out does not stop it', async () => {
    expect((await apply({ unit: { [F.unitTenancies]: [TEN, OTHER] },
                          others: { [OTHER]: { [F.start]: '2024-01-01', [F.end]: '2025-01-10' } } })).code).toBe(0);
  });
});

describe('review of PR 1072: smaller points', () => {
  it('S4: a 200 reply that is not JSON refuses with a plain line', async () => {
    refused(await apply({ nonJson: T.units }), /not JSON/);
  });

  it('S5: a move-out record naming a status that is not a known choice refuses', async () => {
    refused(await apply({ comments: [{ id: 'm', text: PAGE.replace('(was In Payment)', '(was Void)'), createdTime: MOVED_AT }],
                          task: { [F.output]: LINE.replace('In Payment', 'Void') } }), /does not say what the payment status was/);
  });

  it('S3: only a local stub root is taken; anything else is ignored and said', async () => {
    const probe = (base) => new Promise(done => execFile('python3', ['-c',
      `import importlib.util,json\nspec=importlib.util.spec_from_file_location("rc", ${JSON.stringify(resolve(ROOT, 'scripts/rent-check.py'))})\n`
      + `m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m);print(json.dumps([m.API_ROOT, m.STUB]))`],
      { encoding: 'utf8', env: { ...process.env, AIRTABLE_API_BASE: base } }, (e, so, se) => done({ out: JSON.parse(so.trim()), se })));
    for (const bad of ['http://example.com', 'https://127.0.0.1:9', 'http://127.0.0.1.evil.test', 'http://localhost@evil.test']) {
      const r = await probe(bad);
      expect(r.out, bad).toEqual(['https://api.airtable.com', false]);
      expect(r.se).toMatch(/AIRTABLE_API_BASE ignored/);
    }
    for (const ok of ['http://127.0.0.1:8123', 'http://localhost:8123', 'http://localhost']) {
      const r = await probe(ok);
      expect(r.out).toEqual([ok, true]);
      expect(r.se).toBe(`STUB BASE IN USE: ${ok}\n`);
    }
  });

  it('S7: the dry run says what the rent check raises next, read from the rent-late tasks', async () => {
    const cancelled = { recRENTLATE000001: { [F.taskName]: 'RENT LATE: somewhere, rent due 15 Feb (reminder)',
      [F.taskStatus]: 'Cancelled', [F.taskNotes]: `RENT CHECK KEY: ${TEN}:2026-02-15:1` },
      recRENTLATE000002: { [F.taskName]: 'RENT LATE: somewhere, rent due 15 Dec (reminder)', [F.taskStatus]: 'Completed',
      [F.taskNotes]: `RENT CHECK KEY: ${TEN}:2025-12-15:3` } };
    const r = await dry({ rentTasks: cancelled });
    expect(r.json.rentChaseNext).toBe('If rent due 2026-02-15 is still unpaid, the next rent check raises the follow-up '
      + '(stage 2), because task recRENTLATE000001 (Cancelled) holds the reminder.');
    expect(r.json.cardText).toBe(`${LINE}\n${r.json.rentChaseNext}`);
    // A missed payment plan's arrears key (stage 4, build 1424) is no stage of the rent check's: it holds nothing.
    const plan = await dry({ rentTasks: { recRENTLATE000003: { ...cancelled.recRENTLATE000001,
      [F.taskNotes]: `RENT CHECK KEY: ${TEN}:2026-02-15:4` } } });
    expect(plan.json.rentChaseNext).toMatch(/^No rent-late task holds a key/);
    const none = await dry();
    expect(none.json.rentChaseNext).toMatch(/^No rent-late task holds a key for rent due on or after 2026-01-15: .* raises the reminder \(stage 1\)\.$/);
    expect([...r.writes, ...none.writes]).toEqual([]);
  });
});
