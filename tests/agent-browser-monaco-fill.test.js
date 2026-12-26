// A CODE EDITOR TAKES ITS TEXT WHOLE, OR NOT AT ALL.
//
// Finding 20261118-agent-dispatch-1361. On 18 Nov 2026 a robot filled Airtable's
// script editor through the ordinary typed route: Monaco saw keystrokes, its
// auto-indent cascaded down every line, and Airtable autosaved that version. The
// read-back was done by eye through the editor's find box — 178 of 179 non-blank
// lines matched "modulo indentation", line 48 did not match at all, and the tool
// could not say why. The editor held a script that was near-identical and not
// provably identical, so the task sat on a TOOL wall for 23 days.
//
// These drive the REAL monacoSetValue (the page-side half) against a stub DOM, and
// the real monacoFill against a page whose evaluate runs it, so they fail if either
// the one-edit insert or the read-back is removed.
import { describe, it, expect, afterEach } from 'vitest';
import { createRequire } from 'module';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';

const require = createRequire(import.meta.url);
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const { monacoSetValue, monacoFill } = require(resolve(ROOT, 'scripts/agent-browser.js'));

const SCRIPT = [
  'const table = base.getTable("Tasks");',
  'if (x) {',
  '    html = await (await fetch(videoLink)).text();',
  '}',
].join('\n');

/** A page with one Monaco editor. `model` is a real little object, so setValue and
 *  getValue are the same pair of calls the browser makes.
 *
 *  Four selectors, because WHICH box the step names is the whole question (the
 *  round-2 review of PR #1099):
 *    #ed    a plain wrapper holding the editor  — the script box
 *    #host  the .monaco-editor element itself   — the script box
 *    #area  the editor's own textarea.inputarea — the script box
 *    #find  the editor's find box               — an ordinary input, NOT the script box
 */
function stubPage({ monaco = true, editors = 1, models = 1, mangle = null, host = true, hostMatches = true } = {}) {
  const model = {
    text: 'old text',
    setValue(v) { this.text = mangle ? mangle(v) : v; },
    getValue() { return this.text; },
  };
  const cls = (...names) => ({ contains: (c) => names.includes(c) });
  const hostNode = { classList: cls('monaco-editor'), contains: (n) => n === hostNode };
  const inside = (classes, tag) => ({
    tagName: tag, classList: cls(...classes),
    closest: (sel) => (sel === '.monaco-editor' ? hostNode : null),
    querySelector: () => null,
  });
  const wrapper = { tagName: 'DIV', classList: cls('wrap'), closest: () => null,
    querySelector: (sel) => (host && sel === '.monaco-editor' ? hostNode : null) };
  const nodes = {
    '#ed': wrapper,
    '#host': hostNode,
    '#area': inside(['inputarea'], 'TEXTAREA'),
    '#find': inside(['input'], 'INPUT'),
  };
  const edList = Array.from({ length: editors }, () => ({
    getDomNode: () => (hostMatches ? hostNode : { contains: () => false }),
    getModel: () => model,
  }));
  const modelList = Array.from({ length: models }, (_, i) => (i === 0 ? model : { getValue: () => '' }));
  globalThis.document = { querySelector: (s) => nodes[s] || null };
  globalThis.window = monaco
    ? { monaco: { editor: { getEditors: () => edList, getModels: () => modelList } } }
    : {};
  return {
    model,
    page: { evaluate: async (fn, arg) => fn(arg) },
  };
}

afterEach(() => { delete globalThis.document; delete globalThis.window; });

describe('a Monaco editor is filled in ONE edit and read straight back', () => {
  it('sets the model whole, so no keystroke ever reaches the auto-indent', async () => {
    const { page, model } = stubPage();
    expect(await monacoFill(page, '#ed', SCRIPT)).toBe(true);
    expect(model.getValue()).toBe(SCRIPT);
    // The line the 18 Nov read-back could not account for, byte for byte.
    expect(model.getValue().split('\n')[2]).toBe('    html = await (await fetch(videoLink)).text();');
  });

  it('REFUSES when the editor holds something other than what was sent, and says which line', async () => {
    // Exactly the 18 Nov failure: the indentation cascaded.
    const { page } = stubPage({ mangle: (v) => v.split('\n').map((l, i) => (i === 2 ? '        ' + l.trim() : l)).join('\n') });
    await expect(monacoFill(page, '#ed', SCRIPT)).rejects.toThrow(/did not take the text verbatim/);
    await expect(monacoFill(page, '#ed', SCRIPT)).rejects.toThrow(/first difference at line 3/);
  });

  it('line endings are the model’s to choose, so CRLF in and LF back is not a difference', async () => {
    const { page } = stubPage({ mangle: (v) => v.replace(/\r\n/g, '\n') });
    expect(await monacoFill(page, '#ed', SCRIPT.replace(/\n/g, '\r\n'))).toBe(true);
  });

  it('refuses rather than guessing when the editor cannot be identified', async () => {
    const { page } = stubPage({ editors: 0, models: 3 });
    await expect(monacoFill(page, '#ed', SCRIPT)).rejects.toThrow(/cannot be identified/);
  });

  // The two fall-backs the round-2 review of PR #1099 refused. Each one writes a
  // script into whichever editor happens to be on the page, and the read-back of
  // THAT editor passes, so the wrong write looks right.
  it('never takes the only editor on the page when the target matches none of them', async () => {
    const { page, model } = stubPage({ hostMatches: false });
    await expect(monacoFill(page, '#ed', SCRIPT)).rejects.toThrow(/never guessed from a lone editor/);
    expect(model.getValue()).toBe('old text');
  });

  it('never takes the only model on the page when the editor has none', async () => {
    const { page, model } = stubPage();
    globalThis.window.monaco.editor.getEditors = () => [{ getDomNode: () => null, getModel: () => null }];
    globalThis.window.monaco.editor.getModels = () => [model];
    // That editor's DOM node is null, so it is not this editor either.
    await expect(monacoFill(page, '#ed', SCRIPT)).rejects.toThrow(/cannot be identified/);
    expect(model.getValue()).toBe('old text');
  });

  it('refuses when it is Monaco but window.monaco is out of reach, instead of typing it', async () => {
    const { page, model } = stubPage({ monaco: false });
    await expect(monacoFill(page, '#ed', SCRIPT)).rejects.toThrow(/window\.monaco is not reachable/);
    expect(model.getValue()).toBe('old text');     // nothing was written
  });

  it('is not a Monaco editor: says so, so the ordinary fill still runs', async () => {
    const { page } = stubPage({ host: false });
    expect(await monacoFill(page, '#ed', 'hello')).toBe(false);
    const gone = stubPage();
    expect(await monacoFill(gone.page, '#missing', 'hello')).toBe(false);
  });

  // THE BUG THE ROUND-2 REVIEW OF PR #1099 FOUND. The editor's find box is an
  // input that sits inside .monaco-editor, so `closest` called it the script box:
  // searching for a word would have replaced the whole script with that word, and
  // the read-back would have matched it. Only the editor's own text input counts.
  it('the editor’s find box is an ordinary input, so the script is left alone', async () => {
    const { page, model } = stubPage();
    expect(await monacoFill(page, '#find', 'fetch(')).toBe(false);
    expect(model.getValue()).toBe('old text');
  });

  it('the editor itself and its own textarea.inputarea are both the script box', async () => {
    const a = stubPage();
    expect(await monacoFill(a.page, '#host', SCRIPT)).toBe(true);
    expect(a.model.getValue()).toBe(SCRIPT);
    const b = stubPage();
    expect(await monacoFill(b.page, '#area', SCRIPT)).toBe(true);
    expect(b.model.getValue()).toBe(SCRIPT);
  });

  // A plan may name a box with a PLAYWRIGHT selector (`label:has-text("Day")`,
  // `text=`, `>> nth=`), which document.querySelector cannot parse: it throws
  // SyntaxError, which killed every such fill in the estate (the UC47 rent form and
  // the browser lane's own prepare/commit tests). Playwright resolves its own
  // selectors, so the element it finds is judged in the page and a Monaco box named
  // that way is STILL set in one edit — never typed into, which was the whole point.
  function playwrightSelectors(page, el) {
    const real = globalThis.document.querySelector;
    globalThis.document.querySelector = (sel) => {
      if (/:has-text|^text=|>> /.test(sel)) throw new SyntaxError(`'${sel}' is not a valid selector`);
      return real(sel);
    };
    page.locator = () => ({ first: () => ({ elementHandle: async () => (el === null ? null : {
      evaluate: async (fn, arg) => fn(el, arg),
    }) }) });
  }

  it('a Playwright selector is resolved by Playwright and the box is STILL set in one edit', async () => {
    const { page, model } = stubPage();
    playwrightSelectors(page, globalThis.document.querySelector('#host'));
    expect(await monacoFill(page, 'label:has-text("Day")', SCRIPT)).toBe(true);
    expect(model.getValue()).toBe(SCRIPT);
  });

  it('a Playwright selector naming an ordinary box still goes to the ordinary fill', async () => {
    const { page, model } = stubPage();
    playwrightSelectors(page, globalThis.document.querySelector('#find'));
    expect(await monacoFill(page, 'text=Find', 'fetch(')).toBe(false);
    expect(model.getValue()).toBe('old text');
  });

  it('a Playwright selector nothing can resolve falls through, it does not invent a reason', async () => {
    const { page, model } = stubPage();
    playwrightSelectors(page, null);
    expect(await monacoFill(page, 'label:has-text("Day")', SCRIPT)).toBe(false);
    expect(model.getValue()).toBe('old text');
  });

  // A page object with no evaluate is a stub or a locator-only wrapper, not a browser
  // page: before this it threw "page.evaluate is not a function" on every fill.
  it('a page with no evaluate falls through instead of throwing', async () => {
    expect(await monacoFill({}, '#ed', 'hello')).toBe(false);
    expect(await monacoFill(null, '#ed', 'hello')).toBe(false);
  });

  it('the fill step reaches it before the typed and date routes, which are keystrokes', () => {
    const src = require('fs').readFileSync(resolve(ROOT, 'scripts/agent-browser.js'), 'utf8');
    const step = src.slice(src.indexOf("case 'fill':"), src.indexOf("case 'select':"));
    expect(step).toContain('monacoFill');
    expect(step.indexOf('monacoFill')).toBeLessThan(step.indexOf('isoForDateBox'));
    expect(step.indexOf('monacoFill')).toBeLessThan(step.indexOf('page.type'));
  });
});

// The same editor one frame down. `runFrameStep` had its own typed route, so a
// Monaco editor inside an iframe would have cascaded exactly as the top-level one
// did. It is given the FRAME, not the step's `scope` wrapper, which carries url,
// locator and $eval but no evaluate of its own.
describe('the frame fill path takes the same route', () => {
  it('calls monacoFill with the frame, before the typed route', () => {
    const src = require('fs').readFileSync(resolve(ROOT, 'scripts/agent-browser.js'), 'utf8');
    const step = src.slice(src.indexOf('async function runFrameStep'));
    const body = step.slice(step.indexOf("if (s.do === 'fill')"), step.indexOf("} else if (s.do === 'select')"));
    expect(body).toContain('monacoFill(frame, s.selector');
    expect(body).not.toContain('monacoFill(scope');
    expect(body.indexOf('monacoFill')).toBeLessThan(body.indexOf('handle.type'));
  });
});
