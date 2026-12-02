import { describe, it, expect } from 'vitest';
import { execFileSync } from 'child_process';
import { readFileSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DISPATCH = resolve(ROOT, 'scripts/agent-dispatch.py');
const SRC = readFileSync(DISPATCH, 'utf8');

// THE COVERAGE CHECK (Kevin, 7 Sep 2026): "We're not emailing somebody a
// property address that's not within their location, because that just looks
// clueless from our perspective. Double and treble check the geographic
// location of the contractor." Three quotes per job; one email may cover
// several properties only when the tradesperson covers every one.

function py(code) {
  const script = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("ad", ${JSON.stringify(DISPATCH)})
ad = importlib.util.module_from_spec(spec)
sys.path.insert(0, ${JSON.stringify(resolve(ROOT, 'scripts'))})
spec.loader.exec_module(ad)
${code}
`;
  return execFileSync('/usr/bin/python3', ['-c', script], { encoding: 'utf8' }).trim();
}
const EMAIL = 'TO: info@ac1.example\nFROM: info@agilelets.co.uk\nSUBJECT: EICR quote\n---\nPlease quote for an EICR at 6 Chedburgh Place, CB9 0AB and 13 Chedburgh Place, CB9 0AB.';
const COV = 'PROPERTY: 6 Chedburgh Place, Haverhill, CB9 0AB\nPROPERTY: 13 Chedburgh Place, Haverhill, CB9 0AB\nCONTRACTOR: AC1 Electrical Services covers CB9, CB8, IP33 (source: https://ac1electrical.example/areas)';
const check = (cov, out, name, type = 'Correspondence', copyTo = []) =>
  py(`print(ad.coverage_problem(${JSON.stringify(cov)}, ${JSON.stringify(out)}, ${JSON.stringify(name)}, ${JSON.stringify(type)}, set(${JSON.stringify(copyTo)})))`);

describe('the coverage check on quote emails', () => {
  it('passes when every property is in the districts the contractor states, with a source', () => {
    expect(check(COV, EMAIL, 'COMPLIANCE: EICR quote request - AC1 - 6 Chedburgh Place')).toBe('');
  });
  it('an insurer\'s "Quote Ref", or quotes discussed in the briefing and track record, is not a trade quote request (PIB, 25 Sep 2026)', () => {
    const pib = 'TRACK RECORD: (searched tasks + Gmail)\n- 17 Sep 2026 06:02 — email: Renewal Invitation for your Property Owners Insurance [Quote Ref: 931520229]\n\n'
      + 'Option B: RightSure via TopCashback, two quotes saved on the site.\n\n'
      + 'TO: monika.kuzara@pib-insurance.com\nFROM: kevinbrittain@gmail.com\nSUBJECT: RE: Renewal Invitation for your Property Owners Insurance [Quote Ref: 931520229]\n---\n'
      + 'Hi Monika,\n\nThank you for the renewal invitation for Quote Ref 931520229. I will be in touch before 3 October 2026.\n\nKind regards,\nKevin Brittain';
    expect(check('', pib, 'COMPLIANCE: Property Owners Insurance renewal due 3 Oct 2026 - PIB Insurance')).toBe('');
  });
  it('refuses a quote email on a property task with no coverage file', () => {
    expect(check('', EMAIL, 'COMPLIANCE: EICR quote')).toMatch(/needs a coverage file/);
  });
  it('refuses a contractor line with no source: the areas must be read, never guessed', () => {
    expect(check('PROPERTY: 6 Chedburgh Place, CB9 0AB\nCONTRACTOR: X covers CB9', EMAIL, 'COMPLIANCE: x')).toMatch(/needs a coverage file/);
  });
  it('refuses a property outside the stated area and names it', () => {
    const out = EMAIL.replace('6 Chedburgh Place, CB9 0AB', '22 Newton Street, BB11 1AA');
    const p = check('PROPERTY: 22 Newton Street, Burnley, BB11 1AA\nCONTRACTOR: AC1 covers CB9, CB8 (source: https://x)', out, 'COMPLIANCE: GSC');
    expect(p).toMatch(/22 Newton Street.*is BB11: outside their area/);
  });
  it('refuses an email that names a postcode no PROPERTY line declared', () => {
    expect(check(COV, EMAIL + ' Also 22 Newton Street BB11 1AA.', 'COMPLIANCE: x')).toMatch(/names postcode BB11 1AA but no PROPERTY line/);
  });
  it('a town the contractor lists, or an area code, counts as coverage', () => {
    expect(check('PROPERTY: 6 Chedburgh Place, Haverhill, CB9 0AB\nCONTRACTOR: CJ Plumbing covers Haverhill, Cambridge and Newmarket (source: https://x)', EMAIL, 'COMPLIANCE: GSC')).toBe('');
    expect(check('PROPERTY: 6 Chedburgh Place, Haverhill, CB9 0AB\nCONTRACTOR: X covers CB, IP (source: https://x)', EMAIL, 'COMPLIANCE: GSC')).toBe('');
    expect(check('PROPERTY: 6 Chedburgh Place, Haverhill, CB9 0AB\nCONTRACTOR: X covers nationwide (source: https://x)', EMAIL, 'COMPLIANCE: GSC')).toBe('');
  });
  // THE COUNTY A CONTRACTOR NAMES IS AN AREA (finding 20261012-agent-dispatch-844, repeat of
  // 843). DD Fire Alarms say they cover "Lancashire / North West"; FY8 Lytham St Annes is in
  // Lancashire, and submit refused the reply for 35 days because no rule read a county name.
  // Back-test: delete the region_areas branch in area_covers and all four of these fail.
  it('a county or region the contractor states covers its postcode areas (844)', () => {
    const fy8 = 'TO: info@dd.example\nFROM: info@agilelets.co.uk\nSUBJECT: Fire alarm certificate quote\n---\n'
      + 'Please quote for the fire alarm service at 1 Clifton Drive, Lytham St Annes, FY8 1AA.';
    const cov = (areas) => `PROPERTY: 1 Clifton Drive, Lytham St Annes, FY8 1AA\nCONTRACTOR: DD Fire Alarms covers ${areas} (source: https://ddfire.example/areas)`;
    for (const areas of ['Lancashire', 'Lancashire and the North West', 'North-West England', 'the North West']) {
      expect(check(cov(areas), fy8, 'COMPLIANCE: fire alarm quote'), areas).toBe('');
    }
  });

  // CONTROL: a county is not a free pass. A Suffolk contractor still does not cover Lancashire,
  // and an unmapped word is read as before (a town in the address, or nothing).
  it('a county that does not contain the property is still refused (844 control)', () => {
    const fy8 = 'TO: info@dd.example\nFROM: info@agilelets.co.uk\nSUBJECT: quote\n---\nQuote for the EICR at 1 Clifton Drive, Lytham St Annes, FY8 1AA.';
    const p = check('PROPERTY: 1 Clifton Drive, Lytham St Annes, FY8 1AA\nCONTRACTOR: AC1 covers Suffolk (source: https://x)',
      fy8, 'COMPLIANCE: EICR');
    expect(p).toMatch(/FY8/);
    const q = check('PROPERTY: 1 Clifton Drive, Lytham St Annes, FY8 1AA\nCONTRACTOR: AC1 covers Narnia (source: https://x)',
      fy8, 'COMPLIANCE: EICR');
    expect(q).toMatch(/FY8/);
  });

  it('a property line without a postcode is refused: the district is the check', () => {
    expect(check('PROPERTY: 6 Chedburgh Place\nCONTRACTOR: X covers CB9 (source: https://x)', EMAIL, 'COMPLIANCE: GSC')).toMatch(/no postcode/);
  });
  it('only quote-related emails on property-lane tasks are checked', () => {
    expect(check('', 'TO: a@b\n---\nThanks for the visit yesterday.', 'COMPLIANCE: thanks')).toBe('');
    expect(check('', EMAIL, 'INBOUND: quote for x')).toBe('');
    expect(check('', EMAIL, 'COMPLIANCE: x', 'Analysis')).toBe('');
  });
  it('submit reads --coverage before the send-promise check and stamps what passed into Notes', () => {
    expect(SRC).toMatch(/cov = coverage_problem\(coverage_text, output, tf_early\.get\(AF\["name"\], ""\) or "", args\.type, copy_to\)\n\s+if cov:\n\s+sys\.exit\(/);
    expect(SRC).toMatch(/cs = coverage_stamp\(coverage_text/);
    const stamp = py(`print(ad.coverage_stamp(${JSON.stringify(COV)}, "07 Sep 2026 13:00"))`);
    expect(stamp).toBe('[07 Sep 2026 13:00 — agent-dispatch] COVERAGE CHECKED: CB9 (6 Chedburgh Place), CB9 (13 Chedburgh Place) within AC1 Electrical Services covers CB9, CB8, IP33 (https://ac1electrical.example/areas).');
  });
});

// A COPY OF A RECORD IS NOT A QUOTE REQUEST (finding 20261129-agent-dispatch-1498). On 29 Nov 2026 submit refused a
// plain email sending a tenant their copy of the gas safety record, because "gas safety" is a trade word, and asked
// for a coverage file for a contractor nobody was writing to. The one shape set aside: the email ATTACHES a document
// and its own words ask for no price and arrange no visit. Everything else that names a trade's work keeps the check.
// Back-tested on the 564 emails submitted in the 60 days to 2 Dec 2026: 98 called quote-related before, 97 after;
// the one that moved resent floor plans to a letting agent as an attachment and asked nothing of a contractor.
describe('a copy of a record sent to a tenant is not a quote request (finding 1498)', () => {
  const NAME = 'COMPLIANCE: send the gas safety record to the tenants at 9 Example Road';
  const copy = (body, { attach = true, subject = 'Gas safety record for 9 Example Road' } = {}) =>
    'TO: sam.tenant@fixture-mail.test\nFROM: info@agilelets.co.uk\nSUBJECT: ' + subject + '\n'
    + (attach ? 'ATTACH: /nonexistent/fixture/gas-record.pdf\n' : '') + '---\nHello Sam,\n\n' + body
    + '\n\nKind regards\nAgile Lets\n\n**Carrying this out will involve:** one email goes. It costs nothing.';
  const RECORD = 'We have attached the gas safety record for 9 Example Road, from the gas safety check on 6 November 2026. '
    + 'The gas appliances were checked and are safe to use. The next check is due before 6 November 2027.';
  const NEEDS = /needs a coverage file/;

  // Since the attack on PR 1066 (2 Dec 2026), an attachment alone is not enough: the copy is set aside only when its
  // own words say it is a copy, or every recipient is the task's own tenant or letting agent on record.
  const TENANT = ['sam.tenant@fixture-mail.test'];
  it('the tenant copy goes through with no coverage file, sent to the tenant on the task\'s own record', () => {
    expect(check('', copy(RECORD), NAME, 'Correspondence', TENANT)).toBe('');
  });
  it('the same words to someone not on the task\'s record keep the check', () => {
    expect(check('', copy(RECORD), NAME)).toMatch(NEEDS);
  });
  it('words that say it is their copy go through to anyone', () => {
    expect(check('', copy('Please find attached your copy of the gas safety record for your home.'), NAME)).toBe('');
  });
  it('the same words with no attachment are not a copy, so the check stays', () => {
    expect(check('', copy(RECORD, { attach: false }), NAME, 'Correspondence', TENANT)).toMatch(NEEDS);
  });
  it.each([
    ['a price', ' Could you also send us a quote for next year\'s check?'],
    ['a cost', ' Please tell us the cost of a carbon monoxide alarm.'],
    ['a booking', ' Please book the next check for November.'],
    ['a visit', ' The engineer will visit again on Friday.'],
    ['access', ' Please give access on Thursday morning.'],
    ['a lock box', ' The lock box code is the same as before.'],
    ['availability', ' Let us know your availability next week.'],
    ['a trade named', ' Our plumber will fit the new hose.'],
    ['a date asked', ' What date suits you for the next one?'],
  ])('an attached record that also asks for %s keeps the check', (_label, extra) => {
    expect(check('', copy(RECORD + extra), NAME, 'Correspondence', TENANT)).toMatch(NEEDS);
  });
  it('a quote request with a document attached keeps the check', () => {
    const ask = copy('Please could you quote for an EICR at 9 Example Road, TE1 1AA? The floor plan is attached.',
      { subject: 'EICR quote request' });
    expect(check('', ask, NAME, 'Correspondence', TENANT)).toMatch(NEEDS);
  });
  it('a subject that asks for a price keeps the check even when the body does not', () => {
    expect(check('', copy(RECORD, { subject: 'Gas safety record and quote for 9 Example Road' }), NAME, 'Correspondence', TENANT)).toMatch(NEEDS);
  });
});
