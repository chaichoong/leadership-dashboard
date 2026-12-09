// ORDINARY ENGLISH FOR A FREQUENCY IS STILL THAT FREQUENCY
// (9 Dec 2026, finding 20261204-agent-dispatch-1576)
//
// Kevin approved a GoDaddy domain renewal on 4 Dec 2026 written "| 18.00 | Annual |". The Airtable
// select option is "Annually", the parse demanded an exact match, so parse_new_line returned None:
// `owed` reported the line HE HAD ALREADY APPROVED as unreadable, `cost-record.py new` refused with
// exit 2, and the task sat blocked for five days behind a word. Nobody writes "Annually" by choice.
//
// The aliases are READ ONLY — the stored value is always a canonical FREQUENCIES member, so Airtable
// still gets a known option with no typecast. "bi-weekly" is deliberately NOT an alias: in English it
// means both twice a week and every two weeks, and the two differ by a factor of four in the forecast.
//
// Drives the REAL python functions. Every name and amount below is invented except the frequency word.
// BACK-TEST: COST_RECORD_PY=<a copy of the old script> npx vitest run <this file>
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DOOR = process.env.COST_RECORD_PY || resolve(ROOT, 'scripts/cost-record.py');

/** Calls one function of the real module and gives back its JSON. */
function py(expr) {
  const src = `
import importlib.util, json, decimal
spec = importlib.util.spec_from_file_location('cr', ${JSON.stringify(DOOR)})
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
def enc(o):
    return str(o) if isinstance(o, decimal.Decimal) else o
print(json.dumps(${expr}, default=enc))
`;
  return JSON.parse(execFileSync('python3', ['-c', src], { encoding: 'utf8' }));
}

const freq = (t) => py(`m.resolve_frequency(${JSON.stringify(t)})`);
const parse = (t) => py(`m.parse_new_line(${JSON.stringify(t)})`);

describe('a frequency written in ordinary English', () => {
  it('reads the word Kevin actually approved: Annual is Annually', () => {
    // The exact word off the 4 Dec card.
    expect(freq('Annual')).toBe('Annually');
    expect(freq('annual')).toBe('Annually');
    expect(freq('Yearly')).toBe('Annually');
  });

  it('still reads every canonical option, whatever its case', () => {
    for (const f of ['Daily', 'Weekly', 'Monthly', '4-Weekly', 'Fortnightly', 'Quarterly', 'Annually']) {
      expect(freq(f)).toBe(f);
      expect(freq(f.toUpperCase())).toBe(f);
      expect(freq(f.toLowerCase())).toBe(f);
    }
  });

  it('reads the spellings agents and Kevin write for the awkward ones', () => {
    expect(freq('4 Weekly')).toBe('4-Weekly');
    expect(freq('four-weekly')).toBe('4-Weekly');
    expect(freq('every 4 weeks')).toBe('4-Weekly');
    expect(freq('fortnight')).toBe('Fortnightly');
    expect(freq('every two weeks')).toBe('Fortnightly');
    expect(freq('per quarter')).toBe('Quarterly');
    expect(freq('per month')).toBe('Monthly');
  });

  it('strips the markdown an agent writes round it', () => {
    expect(freq('`Annual`')).toBe('Annually');
    expect(freq('**Monthly**')).toBe('Monthly');
    expect(freq('  Annual  ')).toBe('Annually');
  });

  it('REFUSES bi-weekly, because English does not say which one it means', () => {
    // Twice a week or every two weeks: a factor of four in the forecast. Refused, never guessed.
    expect(freq('bi-weekly')).toBe(null);
    expect(freq('biweekly')).toBe(null);
    expect(freq('Bi-Weekly')).toBe(null);
  });

  it('refuses a blank and a word that is not a frequency at all', () => {
    expect(freq('')).toBe(null);
    expect(freq('   ')).toBe(null);
    expect(freq('Annualy')).toBe(null);        // a typo is refused, not guessed at
    expect(freq('whenever')).toBe(null);
  });
});

describe('the RECORD NEW COST line Kevin approved', () => {
  const line = 'Acme widgets domain renewal (card 19) | 16.50 | Annual | due 30 '
             + '| first 2026-11-30 | ends 2026-11-30';

  it('parses, and stores the canonical option so Airtable gets a known value', () => {
    const got = parse(line);
    expect(got).not.toBe(null);
    expect(got.frequency).toBe('Annually');
    expect(got.expected).toBe('16.50');
    expect(got.dueDay).toBe(30);
    expect(got.first).toBe('2026-11-30');
  });

  it('a line whose frequency is ambiguous is still unreadable, so nothing is written', () => {
    expect(parse(line.replace('Annual', 'bi-weekly'))).toBe(null);
  });

  it('one reader answers the line and the owed report, so they cannot disagree', () => {
    // They were separate expressions before, which is how a line the report called unreadable
    // could still have been written by hand, and the other way about.
    const src = `
import importlib.util, inspect, json
spec = importlib.util.spec_from_file_location('cr', ${JSON.stringify(DOOR)})
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
body = inspect.getsource(m)
print(json.dumps({"calls": body.count("resolve_frequency("),
                  "inline": body.count("for f in FREQUENCIES if f.casefold()")}))
`;
    const { calls, inline } = JSON.parse(execFileSync('python3', ['-c', src], { encoding: 'utf8' }));
    expect(calls).toBeGreaterThanOrEqual(4);   // the def plus its three callers
    expect(inline).toBe(0);                    // no site reads FREQUENCIES by hand any more
  });
});
