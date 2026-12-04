// A CODE EDITOR TAKES ITS TEXT WHOLE (finding 20261118-agent-dispatch-1361, task rec4TQfuDmjJxGVX2).
//
// Airtable's script editor is Monaco. Typed character by character on 18 Nov 2026 its auto-indent
// cascaded down every line and Airtable autosaved that version: 178 of 179 non-blank lines matched
// the repo file only once indentation was ignored, and one line could not be shown to match at all.
// A script that runs is identical or it is wrong, so the fill now sets the text on Monaco's own
// model and reads it straight back. A stand-in `window.monaco` is used here: what is under test is
// the robot's side (which door it takes, and that it refuses a read-back that differs), not Monaco.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require_ = createRequire(import.meta.url);
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const b = require_(join(ROOT, 'scripts', 'agent-browser.js'));

const SCRIPT = ['const table = base.getTable("Tasks");', 'for (const r of rows) {', '    if (r.name) {', '        console.info(r.name);', '    }', '}'].join('\n');

// Airtable's shape: a container holding a .monaco-editor, a hidden textarea.inputarea for keys, and
// a window.monaco API. `typed` records every keystroke, and auto-indents like Monaco does, so a
// typed fill is visibly not what went in.
const EDITOR = `<!doctype html><html><body>
  <div id="box"><div class="monaco-editor"><textarea class="inputarea" autocorrect="off"></textarea><div class="view-lines"></div></div></div>
  <script>
    let value = '';
    const model = { getValue: () => value, setValue: t => { value = t; window.__setWhole = (window.__setWhole || 0) + 1; } };
    const node = document.querySelector('.monaco-editor');
    window.monaco = { editor: { getEditors: () => [{ getDomNode: () => node, getModel: () => model }], getModels: () => [model] } };
    // Standing in for Monaco's auto-indent: a typed newline repeats the last line's indent on top
    // of whatever the text already carries, which is exactly how the cascade happened.
    document.querySelector('.inputarea').addEventListener('input', e => {
      const t = e.target.value; e.target.value = '';
      for (const ch of t) {
        if (ch === '\\n') { const last = value.split('\\n').pop(); value += '\\n' + (last.match(/^\\s*/) || [''])[0]; } else value += ch;
      }
    });
  </script></body></html>`;

describe('the robot puts a script into a code editor whole, and reads it back', () => {
  let browser;
  beforeAll(async () => { browser = await require_('playwright').chromium.launch(); });
  afterAll(async () => { if (browser) await browser.close(); });

  const open = async (html = EDITOR) => { const pg = await browser.newPage(); await pg.setContent(html); return pg; };

  it('a Monaco box is recognised through the container and through its own typing box', async () => {
    const pg = await open();
    expect(await b.monacoAt(pg, '#box')).toBe('api');
    expect(await b.monacoAt(pg, 'textarea.inputarea')).toBe('api');
    // An ordinary text box is not a code editor: the plain fill goes on as before.
    const pg2 = await open('<!doctype html><html><body><input id="plain" type="text"></body></html>');
    expect(await b.monacoAt(pg2, '#plain')).toBeNull();
    expect(await b.monacoAt(pg2, '#gone')).toBeNull();
    await pg.close(); await pg2.close();
  });

  it('a fill sets the whole text on the model: byte for byte, no keystrokes, no indent cascade', async () => {
    const pg = await open();
    await b.runSteps(pg, [{ do: 'fill', selector: '#box', value: SCRIPT }], false, null);
    expect(await pg.evaluate(() => window.monaco.editor.getModels()[0].getValue())).toBe(SCRIPT);
    expect(await pg.evaluate(() => window.__setWhole)).toBe(1);
    await pg.close();
  });

  it('typing the same script key by key does NOT give the same text: this is the bug', async () => {
    const pg = await open();
    await pg.locator('textarea.inputarea').evaluate((el, t) => { el.value = t; el.dispatchEvent(new Event('input', { bubbles: true })); }, SCRIPT);
    expect(await pg.evaluate(() => window.monaco.editor.getModels()[0].getValue())).not.toBe(SCRIPT);
    await pg.close();
  });

  it('a read-back that differs fails the step and names the first line that differs', async () => {
    // An editor that quietly drops the indentation, as Monaco's auto-indent did.
    const pg = await open(EDITOR.replace('setValue: t => { value = t;', "setValue: t => { value = t.split('\\n').map(l => l.trim()).join('\\n');"));
    await expect(b.runSteps(pg, [{ do: 'fill', selector: '#box', value: SCRIPT }], false, null))
      .rejects.toThrow(/did not read back what was put in it: line 3/);
    await pg.close();
  });

  it('an editor with no Monaco API, and two editors claiming one box, both fail loudly', async () => {
    const noApi = await open(EDITOR.replace('window.monaco = {', 'window.__monaco = {'));
    expect(await b.monacoAt(noApi, '#box')).toBe('no-api');
    await expect(b.runSteps(noApi, [{ do: 'fill', selector: '#box', value: SCRIPT }], false, null))
      .rejects.toThrow(/has no Monaco API/);
    const two = await open(EDITOR.replace('getEditors: () => [{ getDomNode: () => node, getModel: () => model }]',
      'getEditors: () => [{ getDomNode: () => node, getModel: () => model }, { getDomNode: () => node, getModel: () => model }]'));
    await expect(b.runSteps(two, [{ do: 'fill', selector: '#box', value: SCRIPT }], false, null))
      .rejects.toThrow(/editors claim this box/);
    await noApi.close(); await two.close();
  });

  it('firstDiffLine names the line, what it should be and what it reads', () => {
    expect(b.firstDiffLine('a\nb\nc', 'a\nb\nc')).toBeNull();
    expect(b.firstDiffLine('a\nb\nc', 'a\nX\nc')).toMatchObject({ line: 2, want: 'b', got: 'X' });
    expect(b.firstDiffLine('a\nb', 'a')).toMatchObject({ line: 2, want: 'b', got: '(nothing)' });
  });
});
