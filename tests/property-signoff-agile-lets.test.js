import { describe, it, expect } from 'vitest';
import { execFileSync } from 'child_process';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPTS = resolve(ROOT, 'scripts');

// MAIL FROM info@ IS SIGNED `Agile Lets`, NOT IN ROY'S NAME (Kevin, 26 Nov 2026, task recVkxhoYY0BrTSJU,
// approved as-is, option 1: Roy asked us to stop signing in his name because he gets phoned about messages
// he has never seen). Finding 20261126-agent-dispatch-1461: the send-format check refused every draft signed
// `Agile Lets`, so five tasks stood behind it for 4.6 days with their replies written and waiting in the run
// folders. His 22 Oct 2026 sign-off (`Roy Lavin` then `Agile Lets`) still passes: cards he approved before
// the ruling carry it, and nothing here guesses which one a waiting card meant.
// Names, addresses and emails are invented. No network door is opened.

function run(code) {
  const out = execFileSync('python3', ['-c', code], {
    encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, SIGNIN_SKIP_WALK: '1', AGENT_RUN_QUEUE: '' },
  });
  return JSON.parse(out.trim().split('\n').pop());
}

const EF = `
import sys, json
sys.path.insert(0, ${JSON.stringify(SCRIPTS)})
import agent_email_format as ef
def mail(body, frm="info@agilelets.co.uk", to="office@fixture-trade.test", subject="Your visit"):
    return (f"TO: {to}\\nFROM: {frm}\\nSUBJECT: {subject}\\n---\\n{body}\\n\\n"
            "**Carrying this out will involve:** one email goes.")
def refused(output, task_name=None):
    try:
        ef.validate_submission(output, task_name=task_name)
        return None
    except ef.EmailFormatError as e:
        return str(e)
`;

describe('mail from info@ signed Agile Lets (Kevin, 26 Nov 2026)', () => {
  it('lets the company sign-off through, on its own line, above or below a quote', () => {
    const r = run(EF + `
out = {
  "plain": refused(mail("We will send the engineer on Friday.\\n\\nThanks,\\nAgile Lets")),
  "kindRegards": refused(mail("Please send your earliest date.\\n\\nKind regards\\nAgile Lets")),
  "ltd": refused(mail("Noted, thank you.\\n\\nKind regards\\nAgile Lets Ltd")),
  "team": refused(mail("Thank you both.\\n\\nKind regards\\nAgile Lets Team")),
  # A top-posted reply signs above the quoted message; an inline reply signs below it.
  "topPosted": refused(mail("Friday works for us.\\n\\nThanks,\\nAgile Lets\\n\\nOn Mon, 2 Nov 2026 at 09:00, Sam wrote:\\n> Can you do Friday?")),
  "inline": refused(mail("On Tue, 10 Nov 2026, Sam wrote:\\n> Can you do Friday?\\n\\nYes, Friday works.\\n\\nThanks,\\nAgile Lets")),
  # The 22 Oct 2026 sign-off still passes: it is on cards approved before the ruling.
  "royStill": refused(mail("Please send your earliest date.\\n\\nKind regards\\nRoy Lavin\\nAgile Lets")),
}
print(json.dumps(out))`);
    for (const k of ['plain', 'kindRegards', 'ltd', 'team', 'topPosted', 'inline', 'royStill']) {
      expect(r[k], k).toBeNull();
    }
  });

  it('still refuses a wrong signer, no sign-off, and a company sign-off that is only in the quoted thread', () => {
    const r = run(EF + `
AGILE = "Thanks,\\nAgile Lets"
out = {
  # A wrong signer refuses whatever else the closing block holds: Kevin's own matters go from his Gmail.
  "kevin": refused(mail("Thanks for the invoice.\\n\\nKind regards\\nKevin Brittain\\nAgile Lets")),
  "agileEstates": refused(mail("Noted.\\n\\nKind regards\\nAgile Lets\\nAgile Estates")),
  "noSignoff": refused(mail("Please send your earliest date.")),
  # Someone else's earlier sign-off, under a forward or an Outlook header block, is not this email's.
  "forwarded": refused(mail("Please see below.\\n\\n---------- Forwarded message ---------\\nFrom: Sam <sam@fixture-trade.test>\\nSubject: Visit\\n\\nHello\\n\\n" + AGILE)),
  "headerBlock": refused(mail("Thanks, Friday is fine.\\n\\nFrom: Sam <sam@fixture-trade.test>\\nSent: 10 November 2026\\nSubject: Friday\\n\\nCan you do Friday?\\n\\n" + AGILE)),
  # Not property mail to someone outside: a text through the gateway carries no email sign-off.
  "text": refused(mail("Hi Sam, the engineer comes Friday morning.", to="447700900318@sms.clicksend.com")),
}
print(json.dumps(out))`);
    expect(r.kevin).toMatch(/is signed 'Kevin Brittain'/);
    expect(r.agileEstates).toMatch(/is signed 'Agile Estates'/);
    expect(r.noSignoff).toMatch(/ends with the sign-off `Agile Lets`/);
    expect(r.forwarded).toMatch(/ends with the sign-off `Agile Lets`/);
    expect(r.headerBlock).toMatch(/ends with the sign-off `Agile Lets`/);
    expect(r.text).toBeNull();
  });

  it('names the 26 Nov ruling in the refusal, so a robot reads the live rule and not the retired one', () => {
    const r = run(EF + `
out = {
  "none": refused(mail("Please send your earliest date.")),
  "wrong": refused(mail("Thanks.\\n\\nKind regards\\nKevin")),
}
print(json.dumps(out))`);
    expect(r.none).toMatch(/task recVkxhoYY0BrTSJU/);
    expect(r.none).toMatch(/replacing the 22 Oct 2026 rule/);
    expect(r.wrong).toMatch(/task recVkxhoYY0BrTSJU/);
  });
});
