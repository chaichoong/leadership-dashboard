// "labelIs" on a check step (findings 20261103-agent-dispatch-1176 and 20261118-agent-dispatch-1360; attack on PR 1069).
// A radio picked by its id is ticked only when it has exactly one label a person can see, reading exactly the words.
// A hidden second label, a wrapping label beside a for-label, or an aria name saying something else is refused.
// And the plan gate refuses "labelIs" anywhere it would be ignored. Invented form, real Chromium.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });  // 90s, matching the suite cap (1583)

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const HOME = mkdtempSync(join(tmpdir(), 'od-labelis-'));
writeFileSync(join(HOME, 'sites.json'), '{}');
process.env.AGENT_BROWSER_SITES_FILE = join(HOME, 'sites.json');
process.env.AGENT_BROWSER_LEDGER = join(HOME, 'runs.jsonl');
const require_ = createRequire(import.meta.url);
const b = require_(join(ROOT, 'scripts', 'agent-browser.js'));
let chromium, browser;
try { ({ chromium } = require_('playwright-core')); } catch { /* reported in the test */ }
beforeAll(async () => { if (chromium) browser = await chromium.launch({ headless: true }); });
afterAll(async () => { if (browser) await browser.close(); rmSync(HOME, { recursive: true, force: true }); });

const STEP = { do: 'check', selector: '[id="f-typeOfPayment"]', labelIs: 'Direct rent payment' };
async function tick(html, step = STEP) {
  const p = await browser.newPage();
  await p.setContent(html);
  const r = await b.runSteps(p, [step], false, null).then(() => 'ticked', e => String(e.message));
  const checked = await p.evaluate(() => (document.querySelector('input[name=t]:checked') || {}).value || null);
  await p.close();
  return { r, checked };
}

describe('labelIs needs exactly one visible label reading exactly the words', () => {
  it('ticks the radio whose one label reads the words', async () => {
    expect(chromium, 'playwright-core is not installed').toBeTruthy();
    const got = await tick(`<input type="radio" name="t" id="f-typeOfPayment" value="direct"><label for="f-typeOfPayment"> Direct  rent <b>payment</b> </label>`);
    expect(got).toEqual({ r: 'ticked', checked: 'direct' });
  });
  it.each([
    ['a hidden second label carrying the words', `<input type="radio" name="t" id="f-typeOfPayment" value="arrears"><label for="f-typeOfPayment">Rent arrears</label>
      <label for="f-typeOfPayment" style="display:none">Direct rent payment</label>`],
    ['a wrapping label beside a for-label', `<label>Direct rent payment<input type="radio" name="t" id="f-typeOfPayment" value="arrears"></label><label for="f-typeOfPayment">Rent arrears</label>`],
    ['an aria name that says something else', `<input type="radio" name="t" id="f-typeOfPayment" value="arrears" aria-label="Rent arrears"><label for="f-typeOfPayment">Direct rent payment</label>`],
    ['the words in another case', `<input type="radio" name="t" id="f-typeOfPayment" value="arrears"><label for="f-typeOfPayment">direct rent payment</label>`],
  ])('refuses %s, and ticks nothing', async (_name, html) => {
    const got = await tick(html);
    expect(got.r).toMatch(/so it was not ticked/);
    expect(got.checked).toBeNull();
  });
  it('refuses labelIs on a step that is not a check, rather than ignoring it', async () => {
    const got = await tick(`<input type="radio" name="t" id="f-typeOfPayment" value="arrears"><label for="f-typeOfPayment">Rent arrears</label>`,
      { do: 'click', selector: '[id="f-typeOfPayment"]', labelIs: 'Direct rent payment' });
    expect(got.r).toMatch(/"labelIs" belongs on a check step/);
    expect(got.checked).toBeNull();
  });
});

describe('the plan gate refuses a labelIs that would be ignored, and a key misspelt only by case', () => {
  const gate = step => { try { b.assertHandoverPlan({ why: 'press send', steps: [{ do: 'goto', url: 'https://example.test/' }, step] }); return 'ok'; } catch (e) { return String(e.message); } };
  it('labelIs only on a check step, and never empty', () => {
    expect(gate(STEP)).toBe('ok');
    expect(gate({ do: 'click', selector: '#x', labelIs: 'Yes' })).toMatch(/"labelIs" is the exact words of the label, on a check step only/);
    expect(gate({ ...STEP, labelIs: '  ' })).toMatch(/on a check step only/);
    expect(gate({ ...STEP, labelIs: 3 })).toMatch(/on a check step only/);
  });
  it('a key that differs from a known key only by case', () => {
    expect(gate({ do: 'check', selector: '#x', labelis: 'Yes' })).toMatch(/has "labelis": the robot reads "labelIs"/);
    expect(gate({ do: 'fill', selector: '#x', Value: 'a' })).toMatch(/has "Value": the robot reads "value"/);
    expect(gate({ do: 'fill', selector: '#x', value: 'a', note: 'mine' })).toBe('ok');
  });
});
