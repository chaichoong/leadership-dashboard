// THE FORM ROBOT NAMES THE BOXES IT LEFT EMPTY (finding 20261116-agent-dispatch-1329, task rec3ct5QSrxTGhmph).
//
// Seen on the real RightSure Your Details page on 15 Nov 2026: one dry run filled Address Line 1 to 3 and
// Town from the stored correspondence address, the next left all four empty and said nothing, so Kevin
// would have met them blank with no word of it. Two rules, both tested here against a practice page with
// the planner stood in: the planner gets ONE more round naming only the answerable boxes still empty, and
// every hand-over (a dry run's and the live window's) carries a "boxes still empty:" NOTE, never a
// question. All names and addresses are invented (this repo is public).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require_ = createRequire(import.meta.url);
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const b = require_(join(ROOT, 'scripts', 'agent-browser.js'));

// A plain details page: three typed boxes and a Next button. No declaration anywhere on it.
const DETAILS = `<!doctype html><html><body><form>
  <p><label for="a1">Address line 1</label><input id="a1" name="a1" type="text"></p>
  <p><label for="tn">Town</label><input id="tn" name="tn" type="text"></p>
  <p><label for="fn">First name</label><input id="fn" name="fn" type="text"></p>
  <p><button id="next" type="button">Next</button> <button id="nobtn" type="button">No</button></p>
</form></body></html>`;

const FACTS = ['First name: Testa', 'Address line 1: 1 Practice Row', 'Town: Testtown'];
const PLAN = { site: 'practice', label: 'Practice quote', carryOn: { maxPages: 1, facts: FACTS } };

const fill = (target, value, question, source) => ({ do: 'fill', target, value, question, source });

describe('the form robot lists boxes it left empty and tries them once more', () => {
  let browser;
  beforeAll(async () => { browser = await require_('playwright').chromium.launch(); });
  afterAll(async () => { if (browser) await browser.close(); });

  const run = async (planner, extra = {}) => {
    const page = await browser.newPage();
    await page.setContent(DETAILS);
    const r = await b.carryOn(page, PLAN, Object.assign({ standingFacts: [], settleMs: 10, planner }, extra));
    const values = await page.evaluate(() => ({ a1: document.querySelector('#a1').value, tn: document.querySelector('#tn').value, fn: document.querySelector('#fn').value }));
    await page.close();
    return { r, values };
  };

  it('a dry-run hand-over names the boxes the planner never answered, as a note and not a question', async () => {
    // The planner answers First name, asks Kevin one real question, and says nothing at all about the
    // two address boxes: exactly the shape seen on RightSure.
    const planner = async () => ({ steps: [fill('#fn', 'Testa', 'First name', 'First name: Testa')],
      next: null, unknown: ['What is your date of birth?'], done: 'no' });
    const { r } = await run(planner, { skipKevin: true });
    expect(r.stuck.notes).toEqual(['boxes still empty: Address line 1 | Town']);
    // The note is never put to him as a question: his questions are unchanged.
    expect(r.stuck.unknown).toEqual(['What is your date of birth?']);
    expect(r.stuck.error).toMatch(/boxes still empty: Address line 1 \| Town/);
  });

  it('the planner gets one more round naming only those boxes, and they are filled from the facts', async () => {
    const seen = [];
    const planner = async ({ page }) => {
      const asked = (page.items || []).map(i => i.question);
      seen.push(asked);
      // Round 1: answers First name only and offers Next. Nothing about the address boxes.
      if (asked.includes('First name')) return { steps: [fill('#fn', 'Testa', 'First name', 'First name: Testa')], next: '#next', unknown: [], done: 'no' };
      // The extra round: it is shown ONLY the empty boxes, and can answer them.
      return { steps: [fill('#a1', '1 Practice Row', 'Address line 1', 'Address line 1: 1 Practice Row'),
        fill('#tn', 'Testtown', 'Town', 'Town: Testtown')], next: null, unknown: [], done: 'no' };
    };
    const { values } = await run(planner);
    expect(values).toEqual({ a1: '1 Practice Row', tn: 'Testtown', fn: 'Testa' });
    // The extra round was asked about the two empty boxes and nothing else.
    expect(seen[seen.length - 1]).toEqual(['Address line 1', 'Town']);
  });

  it('a box the extra round still cannot answer is named on the hand-over, and nothing is guessed', async () => {
    const planner = async ({ page }) => {
      const asked = (page.items || []).map(i => i.question);
      // Round 1 answers First name and offers a button that is not worded as moving on, so the page
      // reaches the extra round and is then handed over by name.
      if (asked.includes('First name')) return { steps: [fill('#fn', 'Testa', 'First name', 'First name: Testa')], next: '#nobtn', unknown: [], done: 'no' };
      // The extra round has nothing on file for the two address boxes either.
      return { steps: [], next: null, unknown: [], done: 'no' };
    };
    const { r, values } = await run(planner, { skipKevin: true });
    expect(values.a1).toBe('');
    expect(values.tn).toBe('');
    expect((r.stuck.notes || []).join(' ')).toMatch(/boxes still empty: Address line 1 \| Town/);
    expect(r.stuck.unknown).toEqual(['press "No"']);
  });

  it('a page with nothing left empty says nothing: the note is only there when it is true', async () => {
    const planner = async ({ page }) => {
      const asked = (page.items || []).map(i => i.question);
      if (!asked.includes('First name')) return { steps: [], next: null, unknown: [], done: 'no' };
      return { steps: [fill('#fn', 'Testa', 'First name', 'First name: Testa'),
        fill('#a1', '1 Practice Row', 'Address line 1', 'Address line 1: 1 Practice Row'),
        fill('#tn', 'Testtown', 'Town', 'Town: Testtown')],
      next: null, unknown: ['What is your date of birth?'], done: 'no' };
    };
    const { r } = await run(planner, { skipKevin: true });
    expect(r.stuck.unknown).toEqual(['What is your date of birth?']);
    expect(r.stuck.notes).toBeUndefined();
  });

  // A HAND-OVER IS NOT THE ONLY WAY A PAGE REACHES HIM (review of PR 1082, round 1). The planner
  // fills some boxes, offers no Next and lists no unknowns, so carry-on ends with a plain stuck and
  // no hand-over at all. That is the finding's own shape, and the note must be on the stuck too.
  it('a page that ends with no way on carries the note on its stuck, not only on a hand-over', async () => {
    const planner = async ({ page }) => {
      const asked = (page.items || []).map(i => i.question);
      // Round 1 answers First name and offers nothing to press. The extra round answers nothing.
      if (asked.includes('First name')) return { steps: [fill('#fn', 'Testa', 'First name', 'First name: Testa')], next: null, unknown: [], done: 'no' };
      return { steps: [], next: null, unknown: [], done: 'no' };
    };
    const { r, values } = await run(planner);
    expect(r.stuck.error).toMatch(/the planner found no way on from this page/);
    expect(r.stuck.error).toMatch(/boxes still empty: Address line 1 \| Town/);
    expect(r.stuck.notes).toEqual(['boxes still empty: Address line 1 | Town']);
    expect(values.fn).toBe('Testa');
  });

  it('a page the robot could fill completely ends with no note on its stuck either', async () => {
    const planner = async ({ page }) => {
      const asked = (page.items || []).map(i => i.question);
      if (!asked.includes('First name')) return { steps: [], next: null, unknown: [], done: 'no' };
      return { steps: [fill('#fn', 'Testa', 'First name', 'First name: Testa'),
        fill('#a1', '1 Practice Row', 'Address line 1', 'Address line 1: 1 Practice Row'),
        fill('#tn', 'Testtown', 'Town', 'Town: Testtown')], next: null, unknown: [], done: 'no' };
    };
    const { r } = await run(planner);
    expect(r.stuck.error).toMatch(/the planner found no way on from this page/);
    expect(r.stuck.error).not.toMatch(/boxes still empty/);
    expect(r.stuck.notes).toBeUndefined();
  });

  it('a declarations page carries no empty-box note: it is his whole, every question by name', async () => {
    const page = await browser.newPage();
    await page.setContent(`<!doctype html><html><body><form>
      <p><label for="tn">Town</label><input id="tn" name="tn" type="text"></p>
      <fieldset><legend>Have you had any claims in the last 5 years?</legend>
        <label for="cy">Yes</label><input id="cy" type="radio" name="claims" value="y">
        <label for="cn">No</label><input id="cn" type="radio" name="claims" value="n"></fieldset>
      <p><button id="next" type="button">Next</button></p>
    </form></body></html>`);
    const r = await b.carryOn(page, PLAN, { standingFacts: [], settleMs: 10, skipKevin: true,
      planner: async () => ({ steps: [], next: null, unknown: [], done: 'no' }) });
    // The page asks a declaration, so every question on it is listed for him by name and he
    // presses Next himself. Naming its empty boxes would tell him nothing he is not being shown,
    // and would read as the robot asking him to fill in a declaration.
    expect(r.stuck.unknown.join(' ')).toMatch(/declarations \("claims"\)/);
    expect(JSON.stringify(r.stuck)).not.toMatch(/boxes still empty/);
    await page.close();
  });
});
