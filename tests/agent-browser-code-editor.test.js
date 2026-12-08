// A CODE EDITOR IS NOT A TEXT BOX (finding 20261118-agent-dispatch-1361).
//
// 18 Nov 2026: an Airtable script had to go into its Monaco editor. `fill` typed it in
// character by character, Monaco's auto-indent cascaded on every line, and Airtable autosaved
// that version. Read back by hand, 178 of 179 non-blank lines matched the repo file modulo
// indentation and one did not — a script near-identical but not proven identical, which is the
// worst of the three outcomes because it runs.
//
// Drives the real runSteps against a real Chromium page holding a stand-in Monaco editor: a
// model that takes text verbatim, and a keystroke path that auto-indents exactly as Monaco's
// does, so typing is visibly the wrong answer.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const require_ = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require_('playwright-core')); } catch { /* reported below */ }
const mod = require_(join(ROOT, 'scripts/agent-browser.js'));

const SCRIPT = 'function run() {\nif (a) {\nreturn 1;\n}\n}\n';

let dir, pagePath, plainPath;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'agent-code-editor-'));
  pagePath = join(dir, 'monaco.html');
  // The shape of Airtable's script editor: a .monaco-editor box, a textarea that takes the
  // keystrokes, and window.monaco with one editor whose model holds the text. Typing adds the
  // previous line's indent to every new line, which is what cascaded on 18 Nov 2026.
  writeFileSync(pagePath, `<!doctype html><html><body>
    <div id="editor" class="monaco-editor"><textarea class="inputarea"></textarea></div>
    <script>
      const box = document.getElementById('editor');
      const area = box.querySelector('textarea');
      let text = '';
      const model = { setValue(v) { text = String(v); area.value = text; }, getValue() { return text; } };
      const editor = { getDomNode: () => box, getModel: () => model };
      window.monaco = { editor: { getEditors: () => [editor], getModels: () => [model] } };
      area.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter') return;
        e.preventDefault();
        const last = text.split('\\n').pop();
        let indent = (last.match(/^\\s*/) || [''])[0];
        if (/\\{\\s*$/.test(last)) indent += '  ';   // auto-indent after a brace, as Monaco does
        text += '\\n' + indent;
        area.value = text;
      });
      area.addEventListener('keypress', (e) => {
        if (e.key === 'Enter') return;
        text += e.key;
        area.value = text;
      });
    <\/script>
  </body></html>`);
  plainPath = join(dir, 'plain.html');
  writeFileSync(plainPath, '<!doctype html><html><body><input id="name"><textarea id="notes"></textarea></body></html>');
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('codeEditorKind', () => {
  it('knows a Monaco box from an ordinary text box', async () => {
    expect(chromium, 'playwright-core is not installed').toBeTruthy();
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      await page.goto('file://' + pagePath);
      expect(await mod.codeEditorKind(page, '#editor')).toBe('monaco');
      expect(await mod.codeEditorKind(page, '#editor textarea')).toBe('monaco');
      await page.goto('file://' + plainPath);
      expect(await mod.codeEditorKind(page, '#name')).toBe('');
      expect(await mod.codeEditorKind(page, '#notes')).toBe('');
    } finally { await browser.close(); }
  });
});

describe('fill into a code editor (real Playwright)', () => {
  it('writes the text verbatim through the model, auto-indent and all', async () => {
    expect(chromium, 'playwright-core is not installed').toBeTruthy();
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      await page.goto('file://' + pagePath);
      await mod.runSteps(page, [{ do: 'fill', selector: '#editor textarea', value: SCRIPT }], false);
      // Byte for byte, which is what 18 Nov could not prove.
      expect(await page.evaluate(() => window.monaco.editor.getModels()[0].getValue())).toBe(SCRIPT);
    } finally { await browser.close(); }
  });

  it('typing the same script into it cascades the indent, which is the bug', async () => {
    // The control: proves the stand-in editor really does what Monaco did, so the test above
    // is testing the fix and not the fixture.
    expect(chromium, 'playwright-core is not installed').toBeTruthy();
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      await page.goto('file://' + pagePath);
      await page.type('#editor textarea', SCRIPT, { delay: 1 });
      const typed = await page.evaluate(() => window.monaco.editor.getModels()[0].getValue());
      expect(typed).not.toBe(SCRIPT);
    } finally { await browser.close(); }
  });

  it('an editor whose model cannot be reached FAILS, and is never typed into instead', async () => {
    expect(chromium, 'playwright-core is not installed').toBeTruthy();
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      await page.setContent('<div id="editor" class="monaco-editor"><textarea class="inputarea"></textarea></div>');
      await expect(mod.runSteps(page, [{ do: 'fill', selector: '#editor textarea', value: SCRIPT }], false))
        .rejects.toThrow(/model could not be reached/);
      expect(await page.locator('#editor textarea').inputValue()).toBe('');
    } finally { await browser.close(); }
  });

  it('a model that changes what it was given is reported with the first line that differs', async () => {
    expect(chromium, 'playwright-core is not installed').toBeTruthy();
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      // A model that re-indents on setValue: the read-back is what catches it.
      await page.setContent(`<div id="editor" class="monaco-editor"><textarea class="inputarea"></textarea></div>
        <script>
          let t = '';
          const model = { setValue(v) { t = String(v).split('\\n').map((l, i) => (i ? '  ' + l : l)).join('\\n'); }, getValue: () => t };
          const ed = { getDomNode: () => document.getElementById('editor'), getModel: () => model };
          window.monaco = { editor: { getEditors: () => [ed], getModels: () => [model] } };
        <\/script>`);
      await expect(mod.runSteps(page, [{ do: 'fill', selector: '#editor', value: SCRIPT }], false))
        .rejects.toThrow(/does not hold what was written.*first difference at line 2/s);
    } finally { await browser.close(); }
  });
});

describe('the same bug one path over: the frame step', () => {
  it('refuses a code editor inside a frame rather than typing into it', async () => {
    expect(chromium, 'playwright-core is not installed').toBeTruthy();
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      await page.goto('file://' + pagePath);
      // runFrameStep's own fill path types or fills, so it had the identical fault.
      const src = await import('fs').then((fs) => fs.readFileSync(join(ROOT, 'scripts/agent-browser.js'), 'utf8'));
      expect(src).toMatch(/if \(await codeEditorKind\(scope, s\.selector\)\) throw new Error/);
      // And the detector really answers on a frame-shaped scope (first/count/evaluate only).
      const scope = { locator: () => ({ first: () => scope.one, count: async () => 1, evaluate: (fn) => page.locator('#editor').first().evaluate(fn) }) };
      scope.one = scope.locator();
      expect(await mod.codeEditorKind(scope, '#editor')).toBe('monaco');
    } finally { await browser.close(); }
  });
});

describe('the detector never breaks an ordinary fill', () => {
  it('a page it cannot read at all is simply not a code editor', async () => {
    // tests/agent-initiative.test.js drives runSteps against a stub page with no locator.
    // A detector that threw there would stop every plan it runs.
    expect(await mod.codeEditorKind({}, '#x')).toBe('');
    expect(await mod.codeEditorKind(null, '#x')).toBe('');
    expect(await mod.codeEditorKind({ locator: () => ({ first: () => ({}) }) }, '#x')).toBe('');
  });
});
