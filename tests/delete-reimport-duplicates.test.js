// scripts/delete-reimport-duplicates.py deletes bank transactions, so a wrong match
// destroys real money records and a missed one leaves money counted twice.
//
// Regression origin: 24 Nov 2026 (approved build rec3hrP7jaG36Xv5k). A dry run showed it
// matching on the bank transactionId alone: it would have deleted real legs of Monese pot
// transfers (one id, opposite signs) and read a 0.00 line as a copy, while missing 14
// Lloyds re-imports that came back with a NEW transactionId and the same entryReference.
//
// These tests run the REAL script against a local stub that records every DELETE.
// Every id and amount is invented. Back-tested: grouping on the bank id alone turns the
// Monese, zero-line and Lloyds cases red.

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const SCRIPT = resolve(__dirname, '../scripts/delete-reimport-duplicates.py');
const TX = 'tbln0gzhCAorFc3zB';
const ACCOUNTS = 'tbl1nr0EcX2T62KME';

const INSTITUTIONS = {
  recAccLloyds: 'Lloyds Personal',
  recAccMonzoCB: 'Monzo',
  recAccMonzoPot: 'Monzo',
  recAccRevolut: 'Revolut',
  recAccMoneseMain: 'Monese',
  recAccMonesePot: 'Monese',
  recAccSantander: 'Santander',
  recAccSantanderP: 'Santander Personal',
  recAccBlank: undefined,
};

let transactions = [];
let overrides = {}; // table id -> reply body, to stand in for an error reply
let pageSize = 100;
let deletes = [];
let server;
let dir;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'reimport-'));
  writeFileSync(join(dir, 'pat'), 'fake-pat\n');
  server = createServer((req, res) => {
    const url = new URL(req.url, 'http://stub');
    const table = url.pathname.split('/').pop();
    const reply = (body) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.method === 'DELETE') {
      const ids = url.searchParams.getAll('records[]');
      deletes.push(ids);
      return reply({ records: ids.map((id) => ({ id, deleted: true })) });
    }
    if (overrides[table]) return reply(overrides[table]);
    const rows = table === ACCOUNTS
      ? Object.entries(INSTITUTIONS).map(([id, name]) => ({ id, fields: { '**Institution': name } }))
      : transactions;
    const start = Number(url.searchParams.get('offset') || 0);
    const next = start + pageSize;
    return reply({ records: rows.slice(start, next), ...(next < rows.length ? { offset: String(next) } : {}) });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
});

afterAll(() => {
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  transactions = [];
  overrides = {};
  pageSize = 100;
  deletes = [];
});

let seq = 0;
function tx(id, { bank = `bank-${++seq}`, ref, amount, date = '2026-01-27', account = 'recAccLloyds', created = '2026-01-28', ...extra }) {
  return {
    id,
    fields: {
      '**Raw': JSON.stringify({
        transactionId: bank,
        ...(ref ? { entryReference: ref } : {}),
        transactionAmount: { amount: String(amount), currency: 'GBP' },
      }),
      ...(account ? { '**Account': [account] } : {}),
      '**GBP': amount,
      '**Date': date,
      Created: `${created}T09:00:00.000Z`,
      ...extra,
    },
  };
}

function runScript(args = []) {
  return new Promise((done) => {
    execFile('python3', [SCRIPT, ...args], {
      encoding: 'utf8',
      timeout: 30000,
      env: {
        ...process.env,
        // These tests pass --confirm. The merge gate also runs this file against the OLD
        // script, which ignores both settings below and would delete from live Airtable. An
        // empty home (no PAT to find) and a dead https proxy make the real API unreachable.
        HOME: dir,
        HTTPS_PROXY: 'http://127.0.0.1:9',
        https_proxy: 'http://127.0.0.1:9',
        AIRTABLE_API_BASE: `http://127.0.0.1:${server.address().port}`,
        OD_AIRTABLE_PAT_FILE: join(dir, 'pat'),
      },
    }, (err, stdout, stderr) => done({ code: err ? err.code : 0, stdout, stderr }));
  });
}

// The ids listed under each heading of the report.
function section(out, heading) {
  const lines = out.split('\n');
  const at = lines.findIndex((l) => l.startsWith(heading));
  expect(at, `no "${heading}" line in:\n${out}`).toBeGreaterThan(-1);
  const body = [];
  for (let i = at + 1; i < lines.length && lines[i].startsWith('   '); i++) body.push(lines[i]);
  return body;
}
async function dryRun(records) {
  transactions = records;
  const r = await runScript();
  expect(r.code, r.stderr).toBe(0);
  expect(deletes).toEqual([]);
  const idOf = (l) => l.trim().split(' ')[0];
  return {
    out: r.stdout,
    doomed: section(r.stdout, 'deletable extra copies').map(idOf).sort(),
    refused: section(r.stdout, 'REFUSED'),
    notDuplicates: section(r.stdout, 'same bank id, NOT duplicates').join('\n'),
  };
}

const LLOYDS_REIMPORT = () => [
  // Newer first, so "keep the oldest" cannot pass by reading order.
  tx('recLloydsNew', { bank: 'VT900000000000000001999', ref: 'VT900000000000000001', amount: -302.96, created: '2026-02-10' }),
  tx('recLloydsOld', { bank: 'VT900000000000000001', ref: 'VT900000000000000001', amount: -302.96 }),
];

describe('what counts as a copy', () => {
  it('never treats the two legs of one transfer as copies, and says so', async () => {
    const r = await dryRun([
      tx('recLegOut', { bank: '7001', amount: -45, account: 'recAccMoneseMain' }),
      tx('recLegIn', { bank: '7001', amount: 45, account: 'recAccMonesePot', created: '2026-01-29' }),
    ]);
    expect(r.doomed).toEqual([]);
    expect(r.refused).toEqual([]);
    expect(r.notDuplicates).toContain('recLegOut');
    expect(r.notDuplicates).toContain('recLegIn');
  });

  it('never treats a zero line as a copy, by bank id or by reference', async () => {
    const r = await dryRun([
      tx('recZeroA', { bank: 'zero-1', ref: 'VT900000000000000002', amount: 0 }),
      tx('recZeroB', { bank: 'zero-1', ref: 'VT900000000000000002', amount: 0, created: '2026-02-10' }),
    ]);
    expect(r.doomed).toEqual([]);
    expect(r.refused).toEqual([]);
    expect(r.notDuplicates).toContain('recZeroB');
  });

  it('catches a re-import that came back with a new transactionId, by its entry reference', async () => {
    const r = await dryRun(LLOYDS_REIMPORT());
    expect(r.doomed).toEqual(['recLloydsNew']);
    expect(r.out).toContain('keeping recLloydsOld');
  });

  it('leaves a shared reference alone when the amount, sign or date differs', async () => {
    const ref = 'VT900000000000000003';
    const r = await dryRun([
      tx('recBase', { ref, amount: -20 }),
      tx('recOtherAmount', { ref, amount: -21 }),
      tx('recOtherSign', { ref, amount: 20 }),
      tx('recOtherDate', { ref, amount: -20, date: '2026-01-28' }),
    ]);
    expect(r.doomed).toEqual([]);
    expect(r.refused).toEqual([]);
  });

  it('ignores a reference too short to identify a payment', async () => {
    const r = await dryRun([
      tx('recShortA', { ref: 'RENT JAN', amount: -20 }),
      tx('recShortB', { ref: 'RENT JAN', amount: -20 }),
    ]);
    expect(r.doomed).toEqual([]);
  });

  it('leaves two genuine payments of the same value on the same day alone', async () => {
    const r = await dryRun([
      tx('recShopA', { ref: 'VT900000000000000004', amount: -56.99 }),
      tx('recShopB', { ref: 'VT900000000000000005', amount: -56.99 }),
    ]);
    expect(r.doomed).toEqual([]);
    expect(r.refused).toEqual([]);
  });

  it('matches across two accounts of one bank, and never across two banks', async () => {
    const r = await dryRun([
      tx('recMonzoMain', { bank: 'm-1', amount: -19.5, account: 'recAccMonzoCB' }),
      tx('recMonzoPot', { bank: 'm-1', amount: -19.5, account: 'recAccMonzoPot', created: '2026-02-10' }),
      tx('recSantOld', { bank: 's-1', amount: -8, account: 'recAccSantander' }),
      tx('recSantNew', { bank: 's-1', amount: -8, account: 'recAccSantanderP', created: '2026-02-10' }),
      tx('recCrossA', { bank: 'x-1', amount: -30, account: 'recAccMonzoCB' }),
      tx('recCrossB', { bank: 'x-1', amount: -30, account: 'recAccRevolut', created: '2026-02-10' }),
    ]);
    expect(r.doomed).toEqual(['recMonzoPot', 'recSantNew']);
    expect(r.notDuplicates).toContain('recCrossB');
  });

  it('never matches a record whose account is missing or has no bank, and counts them', async () => {
    const r = await dryRun([
      tx('recNoAccA', { bank: 'n-1', amount: -5, account: null }),
      tx('recNoAccB', { bank: 'n-1', amount: -5, account: null, created: '2026-02-10' }),
      tx('recBlankBank', { bank: 'n-1', amount: -5, account: 'recAccBlank', created: '2026-02-11' }),
    ]);
    expect(r.doomed).toEqual([]);
    expect(r.out).toContain('account not mapped to a bank (never matched): 3');
  });

  it('puts an id match and a reference match in one group and keeps only the oldest', async () => {
    const ref = 'VT900000000000000006';
    const r = await dryRun([
      tx('recThird', { bank: 'three-2', ref, amount: -12, created: '2026-08-18' }),
      tx('recSecond', { bank: 'three-1', amount: -12, created: '2026-02-10' }),
      tx('recFirst', { bank: 'three-1', ref, amount: -12 }),
    ]);
    expect(r.out).toContain('duplicate groups: 1');
    expect(r.doomed).toEqual(['recSecond', 'recThird']);
    expect(r.out).not.toMatch(/keeping rec(Second|Third)/);
  });

  it('refuses a reconciled or categorised copy, with the reason', async () => {
    const r = await dryRun([
      tx('recKeep', { bank: 'r-1', amount: -9 }),
      tx('recReconciled', { bank: 'r-1', amount: -9, created: '2026-02-10', Reconciled: true }),
      tx('recCategorised', { bank: 'r-1', amount: -9, created: '2026-02-11', Costs: ['recCost'] }),
    ]);
    expect(r.doomed).toEqual([]);
    expect(r.refused.find((l) => l.includes('recReconciled'))).toContain('already reconciled');
    expect(r.refused.find((l) => l.includes('recCategorised'))).toContain('carries Costs');
  });

  it('reads every page before judging', async () => {
    pageSize = 1;
    const r = await dryRun(LLOYDS_REIMPORT());
    expect(r.doomed).toEqual(['recLloydsNew']);
  });
});

describe('the run guard', () => {
  const pairs = (n) => Array.from({ length: n }, (_, i) => [
    tx(`recOld${i}`, { bank: `g-${i}`, amount: -(i + 1) }),
    tx(`recNew${i}`, { bank: `g-${i}`, amount: -(i + 1), created: '2026-02-10' }),
  ]).flat();

  it('is a dry run by default', async () => {
    const r = await dryRun(pairs(2));
    expect(r.out).toContain('DRY RUN');
    expect(r.out).toContain('--confirm --expect 2');
  });

  it.each([
    ['no --expect', ['--confirm'], '--expect'],
    ['a wrong --expect', ['--confirm', '--expect', '3'], 'changed since the dry run'],
    ['more than --max-delete', ['--confirm', '--expect', '2', '--max-delete', '1'], 'over the limit'],
    ['a shortened flag', ['--conf', '--expect', '2'], 'unrecognized'],
  ])('deletes nothing with %s', async (_name, args, why) => {
    transactions = pairs(2);
    const r = await runScript(args);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain(why);
    expect(deletes).toEqual([]);
  });

  it('caps one run at 150 unless told otherwise', async () => {
    transactions = pairs(151);
    const r = await runScript(['--confirm', '--expect', '151']);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain('over the limit of 150');
    expect(deletes).toEqual([]);
  });

  it('deletes exactly the listed copies, at most 10 per call, with the right --expect', async () => {
    transactions = [...pairs(12), tx('recLegOut', { bank: 't-1', amount: -45 }), tx('recLegIn', { bank: 't-1', amount: 45 })];
    const r = await runScript(['--confirm', '--expect', '12']);
    expect(r.code, r.stderr).toBe(0);
    expect(deletes.map((d) => d.length)).toEqual([10, 2]);
    expect(deletes.flat().sort()).toEqual(Array.from({ length: 12 }, (_, i) => `recNew${i}`).sort());
  });

  it.each([['transactions', TX], ['accounts', ACCOUNTS]])(
    'stops when the %s reply has no records list, never reading it as an empty table',
    async (_name, table) => {
      transactions = pairs(1);
      overrides = { [table]: { error: { type: 'SOMETHING' } } };
      const r = await runScript(['--confirm', '--expect', '0']);
      expect(r.code).not.toBe(0);
      expect(r.stderr).toContain('no records list');
      expect(deletes).toEqual([]);
    },
  );
});
