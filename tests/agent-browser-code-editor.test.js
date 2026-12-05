// A CODE EDITOR IS NOT A TEXT BOX (finding 20261118-agent-dispatch-1361).
// 18 Nov 2026, Airtable's script editor: `fill` goes through Monaco's hidden textarea key by key, so
// the editor's auto-indent cascaded every line and Airtable autosaved that version. The read-back by
// regex said 178 of 179 non-blank lines matched the repo file modulo indentation and one did not, and
// nothing could say why. A script that is near-identical is not the script.
// These drive the real runSteps against a real Chromium page holding a Monaco stand-in that
// auto-indents what is typed into it, exactly as the real one did.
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

// The script to insert: nested braces, the shape whose indentation cascaded.
const SCRIPT = ['async function main() {', '  if (ok) {', '    const html = await (await fetch(videoLink)).text();', '  }', '}'].join('\n');

let dir, editorPath, plainPath;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'agent-monaco-'));
  editorPath = join(dir, 'editor.html');
  // Monaco's shape: a .monaco-editor wrapper over a hidden textarea, window.monaco with a model.
  // Typing into the textarea adds two spaces after every open brace, as the real editor's auto-indent did.
  writeFileSync(editorPath, `<!doctype html><html><body>
    <div class="monaco-editor" id="host"><textarea class="inputarea" id="ia"></textarea></div>
    <script>
      let stored = '';
      const model = { getValue: () => stored, setValue: v => { stored = String(v); } };
      const editor = { getModel: () => model, getDomNode: () => document.getElementById('host') };
      window.monaco = { editor: { getEditors: () => [editor], getModels: () => [model] } };
      // What the old path did: every keystroke goes through the editor, which cascades its own indent.
      const ia = document.getElementById('ia');
      ia.addEventListener('input', () => {
        stored = ia.value.split('\\n').map((l, n) => (n ? '  '.repeat(n) + l.trim() : l)).join('\\n');
      });
    </script></body></html>`);
  plainPath = join(dir, 'plain.html');
  writeFileSync(plainPath, '<!doctype html><html><body><textarea id="t"></textarea></body></html>');
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('a fill into a code editor is set on its model, verbatim, and read back', () => {
  it('lands the script character for character, and never through the keyboard', async () => {
    expect(chromium, 'playwright-core is not installed').toBeTruthy();
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      await page.goto('file://' + editorPath);
      expect(await mod.isMonacoBox(page, '.monaco-editor .inputarea')).toBe(true);
      await mod.runSteps(page, [{ do: 'fill', selector: '.monaco-editor .inputarea', value: SCRIPT }], false);
      expect(await page.evaluate(() => window.monaco.editor.getModels()[0].getValue())).toBe(SCRIPT);
      // The hidden textarea was never typed into, so the editor's own auto-indent never ran.
      expect(await page.locator('.monaco-editor .inputarea').inputValue()).toBe('');
    } finally { await browser.close(); }
  });

  it('a model that does not read back exactly what was given fails the step, and says nothing about which lines differ', async () => {
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      await page.goto('file://' + editorPath);
      // An editor that re-indents on setValue too: near-identical is not identical.
      await page.evaluate(() => {
        let stored = '';
        const model = { getValue: () => stored, setValue: v => { stored = String(v).split('\n').map(l => l.trim()).join('\n'); } };
        window.monaco = { editor: { getEditors: () => [{ getModel: () => model, getDomNode: () => document.getElementById('host') }], getModels: () => [model] } };
      });
      // fillMonaco direct: runSteps retries a failed step, which would only repeat the same refusal slowly.
      await expect(mod.fillMonaco(page, '.monaco-editor .inputarea', SCRIPT))
        .rejects.toThrow(/does not hold what was given.*characters against/s);
    } finally { await browser.close(); }
  });

  it('an ordinary text box is filled as before: the editor path never takes one', async () => {
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      await page.goto('file://' + plainPath);
      expect(await mod.isMonacoBox(page, '#t')).toBe(false);
      await mod.runSteps(page, [{ do: 'fill', selector: '#t', value: 'plain words' }], false);
      expect(await page.locator('#t').inputValue()).toBe('plain words');
    } finally { await browser.close(); }
  });
});
