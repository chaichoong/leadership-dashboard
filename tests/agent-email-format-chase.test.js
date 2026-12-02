// The chase block on an email card (Kevin, 1 Dec 2026, fix 2 piece 3). Drives the REAL parse_output in
// scripts/agent_email_format.py, the one parser submit, preview and send all use. The rule: both or neither,
// N from 3 to 14, one marker, a chase with words in it, and the chase text NEVER inside the first email.
// Every address is invented.
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPTS = JSON.stringify(path.join(root, 'scripts'));

function parse(outputs) {
  const out = execFileSync('python3', ['-c', `
import json, sys
sys.path.insert(0, ${SCRIPTS})
import agent_email_format as f
res = []
for o in json.loads(sys.stdin.read()):
    try:
        p = f.parse_output(o)
        res.append({"ok": True, "body": p["body"], "chaseBody": p["chaseBody"], "days": p["chaseAfterDays"],
                    "sha": f.chase_sha(p["chaseBody"]) if p["chaseBody"] else None})
    except f.EmailFormatError as e:
        res.append({"ok": False, "error": str(e)})
print(json.dumps(res))
`], { input: JSON.stringify(outputs), encoding: 'utf8' });
  return JSON.parse(out);
}

const HEAD = 'TO: lettings@example-agent.test\nCC: accounts@example-agent.test\nSUBJECT: Rent statement for October\n';
const FIRST = 'Hello,\n\nCould you send the October rent statement for 3 Sample Road?\n\nThanks,\nKevin';
const CHASE = 'Hello,\n\nJust checking you saw my note below about the October statement.\n\nThanks,\nKevin';
const CLOSE = '\n\n**Carrying this out will involve:** sending the email, and the follow-up after 5 days if nobody replies.';
const card = (o = {}) => (o.head ?? HEAD) + (o.after ?? 'CHASE AFTER: 5 days\n') + '---\n' + (o.first ?? FIRST)
  + '\n' + (o.marker ?? '--- CHASE IF NO REPLY ---') + '\n' + (o.chase ?? CHASE) + (o.close ?? CLOSE);

describe('a card with a chase parses into two emails', () => {
  it('the first email is only the text between --- and the marker; the chase is its own key', () => {
    const [r] = parse([card()]);
    expect(r).toMatchObject({ ok: true, body: FIRST, chaseBody: CHASE, days: 5 });
    expect(r.sha).toMatch(/^[0-9a-f]{16}$/);
    expect(r.body).not.toMatch(/checking you saw|CHASE/);
  });

  it('a card with no chase parses exactly as before', () => {
    const plain = HEAD + '---\n' + FIRST + CLOSE;
    const [r] = parse([plain]);
    expect(r).toMatchObject({ ok: true, body: FIRST, chaseBody: null, days: null });
  });

  it('the bounds 3 and 14 days are accepted', () => {
    const r = parse([card({ after: 'CHASE AFTER: 3 days\n' }), card({ after: 'CHASE AFTER: 14 days\n' })]);
    expect(r.map((x) => x.days)).toEqual([3, 14]);
  });
});

describe('both or neither, and the shape is exact', () => {
  const cases = {
    'the line without the marker': HEAD + 'CHASE AFTER: 5 days\n---\n' + FIRST + CLOSE,
    'the marker without the line': card({ after: '' }),
    'the marker twice': card({ chase: CHASE + '\n--- CHASE IF NO REPLY ---\nAgain.' }),
    'the line twice': card({ after: 'CHASE AFTER: 5 days\nCHASE AFTER: 6 days\n' }),
    'an empty chase': card({ chase: '' }),
    'a chase that is only the closing line': card({ chase: '\n' }),
    '2 days': card({ after: 'CHASE AFTER: 2 days\n' }),
    '15 days': card({ after: 'CHASE AFTER: 15 days\n' }),
    'a week in words': card({ after: 'CHASE AFTER: a week\n' }),
    'lower case line': card({ after: 'Chase after: 5 days\n' }),
    'the line below the ---': HEAD + '---\nCHASE AFTER: 5 days\n' + FIRST + '\n--- CHASE IF NO REPLY ---\n' + CHASE,
    'the marker above the ---': HEAD + 'CHASE AFTER: 5 days\n--- CHASE IF NO REPLY ---\n---\n' + FIRST,
    'a chase on a TO-EACH mail-out': card({ head: 'TO-EACH: a@example-one.test, b@example-two.test\nSUBJECT: Rooms\n' }),
    'a chase on an email with an attachment': card({ head: HEAD + 'ATTACH: /tmp/x/statement.pdf\n' }),
    'a note for Kevin inside the chase': card({ chase: CHASE + '\n\nAGENT NOTES (not for sending): they owe us.' }),
  };
  for (const [name, output] of Object.entries(cases)) {
    it(`refuses ${name}`, () => {
      const [r] = parse([output]);
      expect(r.ok).toBe(false);
    });
  }
});

describe('the chase text can never go out inside the first email', () => {
  // A marker written any other way is refused, never left in the first email's body. Lower case is the
  // dangerous one: it is not a second separator to SECOND_SEPARATOR_RE, so it would otherwise be sent.
  const nearMisses = [
    '--- chase if no reply ---',
    '---CHASE IF NO REPLY---',
    '--- CHASE IF NO REPLY',
    '**CHASE IF NO REPLY**',
    'CHASE IF NO REPLY:',
    '-- Chase if no reply --',
    '=== CHASE IF NO REPLY ===',
    '--- CHASE ---',
  ];
  for (const marker of nearMisses) {
    it(`refuses the near-miss marker ${JSON.stringify(marker)}`, () => {
      // With the CHASE AFTER line, and without it: a stray marker on a plain card is the case that would
      // otherwise be sent, because a card with no chase block is otherwise left exactly as it was.
      for (const r of parse([card({ marker }), card({ marker, after: '' })])) {
        expect(r.ok).toBe(false);
        expect(r.error).toMatch(/chase/i);
      }
    });
  }

  it('an email that mentions a chase in prose is not refused (control)', () => {
    const [r] = parse([HEAD + '---\nHello,\n\nI will chase if no reply comes by Friday.\n\nKevin' + CLOSE]);
    expect(r.ok).toBe(true);
  });

  it('no accepted card ever has chase words in its first email', () => {
    const outs = [card(), card({ after: 'CHASE AFTER: 14 days\n' }), card({ first: FIRST + '\n\nP.S. One more thing.' })];
    for (const r of parse(outs)) {
      expect(r.ok).toBe(true);
      expect(r.body).not.toContain('checking you saw');
      expect(r.body).not.toContain('CHASE');
    }
  });
});
