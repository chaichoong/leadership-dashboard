// The no-reimport-duplicates invariant must key on the BANK's transaction id,
// never on the feed provider's.
//
// Regression origin: 20 Aug 2026. The guard written after the July re-import
// incident keyed on the suffix of **Plaid TX ID ("<accountId>--<providerTxId>"),
// assuming a re-import changes only the account-id prefix. Fintable then migrated
// Santander onto a "gocardless_v3_<sha256>" id scheme, which changed the suffix
// too. Both halves were different, so the two copies of one payment hashed to two
// different keys and the check reported 0 violations while 201 duplicates sat in
// the Transactions table — £31,443.90 in and £31,650.67 out, across Feb, Mar, May
// and Jun 2026. Nothing errored. It read as a clean pass.
//
// The bank's own transactionId inside **Raw was byte-identical on both copies.
//
// These tests drive the real check_reimport_duplicates() against a local stub
// serving the exact shape of that pair. Back-tested: restoring the Plaid-suffix
// key makes the first test return 0 violations and this file goes red.

import { describe, it, expect, afterAll } from 'vitest';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const SCRIPT = resolve(__dirname, '../scripts/check-data-invariants.py');

const raw = (bankTxId, amount, date) =>
  JSON.stringify({
    transactionId: bankTxId,
    bookingDate: date,
    transactionAmount: { amount: String(amount), currency: 'GBP' },
    normalized_tx_id: bankTxId,
  });

// The real 27 Feb 2026 Admiral Insurance pair: same bank transactionId, and a
// **Plaid TX ID whose account id AND provider tx id both differ.
const REIMPORT_PAIR = [
  {
    id: 'recORIGINAL0001',
    fields: {
      '**Raw': raw('8b4c0205-3183-3999-9948-f66a0a2c2c3b', -66.73, '2026-02-27'),
      '**Plaid TX ID': '3841395802969376057--8b4c0205-3183-3999-9948-f66a0a2c2c3b',
      'Account Alias (from **Account)': ['Santander'],
      '**GBP': -66.73,
      '**Date': '2026-02-27',
    },
  },
  {
    id: 'recREIMPORT0001',
    fields: {
      '**Raw': raw('8b4c0205-3183-3999-9948-f66a0a2c2c3b', -66.73, '2026-02-27'),
      '**Plaid TX ID':
        '2455566022641499009--gocardless_v3_b5218439e25706c0e0277d110cc2bbe09f7c138adeb0e66cc9847c375a820368',
      'Account Alias (from **Account)': ['Santander'],
      '**GBP': -66.73,
      '**Date': '2026-02-27',
    },
  },
];

// Two real £56.99 Amazon charges on the same day — same date, same amount,
// different bank transaction ids. A date+amount key would call these duplicates.
const GENUINE_SAME_DAY_PAIR = [
  {
    id: 'recAMAZON0001',
    fields: {
      '**Raw': raw('aaaaaaaa-1111-1111-1111-aaaaaaaaaaaa', -56.99, '2026-03-20'),
      '**Plaid TX ID': '3841395802969376057--aaaaaaaa-1111-1111-1111-aaaaaaaaaaaa',
      'Account Alias (from **Account)': ['Santander'],
      '**GBP': -56.99,
      '**Date': '2026-03-20',
    },
  },
  {
    id: 'recAMAZON0002',
    fields: {
      '**Raw': raw('bbbbbbbb-2222-2222-2222-bbbbbbbbbbbb', -56.99, '2026-03-20'),
      '**Plaid TX ID': '3841395802969376057--bbbbbbbb-2222-2222-2222-bbbbbbbbbbbb',
      'Account Alias (from **Account)': ['Santander'],
      '**GBP': -56.99,
      '**Date': '2026-03-20',
    },
  },
];

let payload = [];

const server = createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ records: payload }));
});
const listening = new Promise((r) => server.listen(0, '127.0.0.1', r));
afterAll(() => server.close());

async function checkAgainst(records) {
  await listening;
  payload = records;
  const port = server.address().port;
  const py = `
import importlib.util, json
spec = importlib.util.spec_from_file_location("cdi", ${JSON.stringify(SCRIPT)})
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
violations, control = m.check_reimport_duplicates("fake-pat")
print(json.dumps({"violations": violations, "control": control}))
`;
  const { stdout } = await run('python3', ['-c', py], {
    encoding: 'utf8',
    timeout: 30000,
    env: { ...process.env, AIRTABLE_API_BASE: `http://127.0.0.1:${port}` },
  });
  return JSON.parse(stdout.trim().split('\n').pop());
}

describe('no-reimport-duplicates keys on the bank transaction id', () => {
  it('catches a re-import whose feed id changed on BOTH sides of the --', async () => {
    const r = await checkAgainst(REIMPORT_PAIR);
    expect(r.violations).toHaveLength(1);
    expect(r.violations[0].copies).toBe(2);
    expect(r.violations[0].ids.sort()).toEqual(['recORIGINAL0001', 'recREIMPORT0001']);
    // The evidence a human needs: one bank payment, two provider ids.
    expect(r.violations[0].bank_transaction_id).toBe('8b4c0205-3183-3999-9948-f66a0a2c2c3b');
    expect(r.violations[0].feed_ids).toHaveLength(2);
  });

  it('does not flag two real payments of the same value on the same day', async () => {
    const r = await checkAgainst(GENUINE_SAME_DAY_PAIR);
    expect(r.violations).toHaveLength(0);
  });

  it('counts every record carrying a bank id as control, so a blind check fails loudly', async () => {
    const r = await checkAgainst([...REIMPORT_PAIR, ...GENUINE_SAME_DAY_PAIR]);
    expect(r.control).toBe(4);
    expect(r.violations).toHaveLength(1);
  });

  it('ignores records with no raw feed payload rather than pairing them up', async () => {
    const manual = [
      { id: 'recMANUAL0001', fields: { '**GBP': -10, '**Date': '2026-03-01' } },
      { id: 'recMANUAL0002', fields: { '**GBP': -10, '**Date': '2026-03-01' } },
    ];
    const r = await checkAgainst(manual);
    expect(r.violations).toHaveLength(0);
    expect(r.control).toBe(0);
  });
});

// The pair must NAME an account a human can go and look at.
//
// Regression origin: 7 Nov 2026 (finding 20261107-phase-2-1235). The duplicate
// halves sit on two DIFFERENT Airtable Account records for one real bank account,
// and only one of them carries an alias. The check read the alias off copies[0]
// alone, so 20 of the 36 reported pairs printed "(unknown account)" and nobody
// could tell which account to open. Back-tested: restoring `copies[0]` makes the
// first test below return "(unknown account)" and this block goes red.
const SPLIT_ACCOUNT_PAIR = [
  {
    // The aliasless Account record comes FIRST, which is what broke it.
    id: 'recNOALIAS0001',
    fields: {
      '**Raw': raw('cccccccc-3333-3333-3333-cccccccccccc', -12.5, '2026-10-02'),
      '**Plaid TX ID': 'acctA--cccccccc-3333-3333-3333-cccccccccccc',
      '**Account': ['recACCOUNTNOALIAS'],
      '**GBP': -12.5,
      '**Date': '2026-10-02',
    },
  },
  {
    id: 'recHASALIAS0001',
    fields: {
      '**Raw': raw('cccccccc-3333-3333-3333-cccccccccccc', -12.5, '2026-10-02'),
      '**Plaid TX ID': 'acctB--cccccccc-3333-3333-3333-cccccccccccc',
      'Account Alias (from **Account)': ['Monzo CB'],
      '**Account': ['recACCOUNTWITHALIAS'],
      '**GBP': -12.5,
      '**Date': '2026-10-02',
    },
  },
];

describe('no-reimport-duplicates names an account a human can open', () => {
  it('takes the alias from the copy that HAS one, not from the first copy', async () => {
    const r = await checkAgainst(SPLIT_ACCOUNT_PAIR);
    expect(r.violations).toHaveLength(1);
    expect(r.violations[0].account).toBe('Monzo CB');
  });

  it('falls back to the Account record ids when no copy carries an alias', async () => {
    const neither = SPLIT_ACCOUNT_PAIR.map((rec) => ({
      ...rec,
      fields: { ...rec.fields, 'Account Alias (from **Account)': undefined },
    }));
    const r = await checkAgainst(neither);
    expect(r.violations).toHaveLength(1);
    expect(r.violations[0].account).toContain('recACCOUNTNOALIAS');
    expect(r.violations[0].account).toContain('recACCOUNTWITHALIAS');
    expect(r.violations[0].account).not.toBe('(unknown account)');
  });

  it('still says (unknown account) when there is no account link at all', async () => {
    const unlinked = SPLIT_ACCOUNT_PAIR.map((rec) => {
      const fields = { ...rec.fields };
      delete fields['Account Alias (from **Account)'];
      delete fields['**Account'];
      return { ...rec, fields };
    });
    const r = await checkAgainst(unlinked);
    expect(r.violations).toHaveLength(1);
    expect(r.violations[0].account).toBe('(unknown account)');
  });
});

// The bank id alone is not the whole key: a bank issues ONE transactionId for BOTH
// legs of a transfer between two accounts it holds.
//
// Regression origin: finding 20261117-agent-dispatch-1339, raised 17 Nov 2026 and
// re-raised on six mornings (high by 22 Dec). Read live on 23 Dec 2026, the check
// reported 17 violations and 16 of them were Monese moves between Kevin's current
// account and his Presents pot: one transactionId, +5 on one account and -5 on the
// other, net zero, nothing double counted. The 17th was a 0.00 foreign-currency memo
// line Lloyds sends beside a real charge. The invariant had failed on exit 1 every
// morning since at least 1 Dec on a clean population, which buries the next real
// re-import inside a count nobody reads.
//
// Back-tested: grouping on the bank id alone makes both of the first two tests below
// report 1 violation, and the fixed check reports 0 against the live table where the
// old one reported 17.
const TRANSFER_LEGS = [
  {
    // The real 20 Dec 2026 pair, bank id 710185737.
    id: 'rec293PuotcHwyjkk',
    fields: {
      '**Raw': raw('710185737', 5.0, '2026-12-20'),
      '**Plaid TX ID': 'monese_pot--710185737',
      'Account Alias (from **Account)': ['Monese Presents Pot'],
      '**Account': ['recdQqXbLYkKIRbST'],
      '**GBP': 5,
      '**Date': '2026-12-20',
    },
  },
  {
    id: 'reccP9VRBngf71GlX',
    fields: {
      '**Raw': raw('710185737', -5.0, '2026-12-20'),
      '**Plaid TX ID': 'monese_current--710185737',
      'Account Alias (from **Account)': ['Monese Current'],
      '**Account': ['rec5EllLDQ2QXGB5q'],
      '**GBP': -5,
      '**Date': '2026-12-20',
    },
  },
];

// The real 27 Oct 2026 Lloyds pair: a -37.43 charge and the 0.00 memo line carrying
// its "44.60 EUR" conversion note. The memo carries no money, so it copies nothing.
const ZERO_MEMO_LINE = [
  {
    id: 'rec7EUtyquuQLztAe',
    fields: {
      '**Raw': raw('VT263000354000390000195', -37.43, '2026-10-27'),
      '**Plaid TX ID': 'lloyds--VT263000354000390000195-1',
      'Account Alias (from **Account)': ['Lloyds Credit Card'],
      '**Account': ['recPdnCnL0QvUQOiX'],
      '**GBP': -37.43,
      '**Date': '2026-10-27',
    },
  },
  {
    id: 'recAsVz9l8StGbpTY',
    fields: {
      '**Raw': raw('VT263000354000390000195', '-0.00', '2026-10-27'),
      '**Plaid TX ID': 'lloyds--VT263000354000390000195-990',
      'Account Alias (from **Account)': ['Lloyds Credit Card'],
      '**Account': ['recPdnCnL0QvUQOiX'],
      '**GBP': 0,
      '**Date': '2026-10-27',
    },
  },
];

describe('no-reimport-duplicates is not red every morning on a clean population', () => {
  it('never pairs the two legs of one transfer, which share a bank id and oppose in sign', async () => {
    const r = await checkAgainst(TRANSFER_LEGS);
    expect(r.violations).toHaveLength(0);
    // Both rows still count as control, so a blind check cannot read as a pass.
    expect(r.control).toBe(2);
  });

  it('never counts a 0.00 memo line as a copy of the charge it sits beside', async () => {
    const r = await checkAgainst(ZERO_MEMO_LINE);
    expect(r.violations).toHaveLength(0);
    expect(r.control).toBe(2);
  });

  it('still catches a real re-import sitting among both of those shapes', async () => {
    const r = await checkAgainst([...TRANSFER_LEGS, ...ZERO_MEMO_LINE, ...REIMPORT_PAIR]);
    expect(r.violations).toHaveLength(1);
    expect(r.violations[0].ids.sort()).toEqual(['recORIGINAL0001', 'recREIMPORT0001']);
    expect(r.control).toBe(6);
  });

  it('names the account RECORD ids, so a pair cannot read as a transfer or a copy by its alias alone', async () => {
    const r = await checkAgainst(SPLIT_ACCOUNT_PAIR);
    expect(r.violations).toHaveLength(1);
    // The Jul 2026 shape: one real bank account re-linked under a NEW account id, so
    // the key must NOT be split by account.
    expect(r.violations[0].account_ids.sort()).toEqual(['recACCOUNTNOALIAS', 'recACCOUNTWITHALIAS']);
  });
});

// The DELETE script shares the invariant's key, and a wrong key there deletes money.
//
// scripts/delete-reimport-duplicates.py removes the newer copy of each group. Keyed on
// the bank id alone it would have deleted the +5 leg of every Monese pot move, which is
// real data, not a copy. The two keys must not drift, so this drives the real
// duplicate_groups() out of that script's own source.
describe('the delete script groups copies the same way the invariant does', () => {
  const groupsOf = async (records) => {
    const py = `
import ast, json, re, sys
src = open(${JSON.stringify(resolve(__dirname, '../scripts/delete-reimport-duplicates.py'))}).read()
# Only the function definitions: the script's top level reads the PAT and the live table.
tree = ast.parse(src)
defs = [n for n in tree.body if isinstance(n, ast.FunctionDef)
        and n.name in ("bank_id", "amount_key", "duplicate_groups")]
assert len(defs) == 3, [d.name for d in defs]
ns = {"re": re}
exec(compile(ast.Module(body=defs, type_ignores=[]), "<defs>", "exec"), ns)
records = json.loads(sys.argv[1])
print(json.dumps([[r["id"] for r in g] for g in ns["duplicate_groups"](records).values() if len(g) > 1]))
`;
    const { stdout } = await run('python3', ['-c', py, JSON.stringify(records)],
      { encoding: 'utf8', timeout: 30000 });
    return JSON.parse(stdout.trim().split('\n').pop());
  };

  it('never groups the two legs of one transfer, and never a 0.00 memo line', async () => {
    expect(await groupsOf([...TRANSFER_LEGS, ...ZERO_MEMO_LINE])).toEqual([]);
  });

  it('still groups a real re-import whose feed id changed on both sides', async () => {
    const got = await groupsOf([...TRANSFER_LEGS, ...REIMPORT_PAIR]);
    expect(got).toHaveLength(1);
    expect(got[0].sort()).toEqual(['recORIGINAL0001', 'recREIMPORT0001']);
  });
});
