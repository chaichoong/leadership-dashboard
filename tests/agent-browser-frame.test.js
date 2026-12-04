// A form inside an iframe (finding 20261120-agent-dispatch-1386). Council forms built on AchieveForms sit in
// iframe#fillform-frame-1: `read` returned only the outer page and a click on Next timed out, because nothing in
// agent-browser.js reached into a frame, so Kevin was handed the whole form. A step may now name "frame", and
// `read` includes each allowlisted frame's text. Run for real in Chromium against a local copy (invented form).
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import http from 'node:http';
vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const HOME = mkdtempSync(join(tmpdir(), 'od-frame-'));
const SITES = join(HOME, 'sites.json');
// Only 127.0.0.1 is on the list: a frame served from "localhost" stands in for another site's frame.
writeFileSync(SITES, JSON.stringify({ '127.0.0.1': { label: 'council form copy', login: false } }));
process.env.AGENT_BROWSER_SITES_FILE = SITES;
process.env.AGENT_BROWSER_LEDGER = join(HOME, 'runs.jsonl');
const require_ = createRequire(import.meta.url);
const b = require_(join(ROOT, 'scripts', 'agent-browser.js'));
let chromium;
try { ({ chromium } = require_('playwright-core')); } catch { /* reported in the test */ }

const posted = [];
let server, port, browser;
const FORM = `<!doctype html><html><body><h2>Garden waste subscription</h2>
<form action="/frame-next" method="get">
  <label for="name">Your name</label><input id="name" name="name">
  <label for="bins">Number of bins</label><select id="bins" name="bins"><option value="1">One</option><option value="2">Two</option></select>
  <input type="checkbox" id="news" name="news" value="yes"><label for="news">Email me reminders</label>
  <button id="next" type="submit">Next</button>
  <button id="b2" type="button">Pay now</button>
</form>
<div id="script-box"><div class="monaco-editor"><textarea class="inputarea"></textarea></div></div>
<script>
  var v = '';
  var m = { getValue: function () { return v; }, setValue: function (t) { v = t; } };
  var n = document.querySelector('.monaco-editor');
  window.monaco = { editor: { getEditors: function () { return [{ getDomNode: function () { return n; }, getModel: function () { return m; } }]; },
                              getModels: function () { return [m]; } } };
  document.querySelector('.inputarea').addEventListener('input', function (e) { v += e.target.value; e.target.value = ''; });
</script>
</body></html>`;
const outer = framePort => `<!doctype html><html><body><h1>Council self service</h1>
<iframe id="fillform-frame-1" src="http://127.0.0.1:${framePort}/frame"></iframe>
<iframe id="other-frame" src="http://localhost:${framePort}/frame"></iframe></body></html>`;

// The attack on PR 1069: a frame that passes the allowlist check, then moves to a site NOT on the list while the
// step waits for its target (Playwright keeps one frame object across a navigation). "localhost" is that site.
const offList = [];
const EXTRA = {
  '/top-hop': () => `<!doctype html><body><iframe id="f" src="http://127.0.0.1:${port}/hop"></iframe></body>`,
  // The target is there but hidden, so every check passes at once and the action waits while the frame moves.
  '/hop': () => `<!doctype html><body><button id="go" style="display:none">Continue</button><input id="name" disabled>
    <script>setTimeout(() => { location = 'http://localhost:${port}/away'; }, 1500)</script></body>`,
  '/away': () => `<!doctype html><body><button id="go" onclick="fetch('/clicked')">Continue</button>
    <input id="name" oninput="fetch('/typed?v=' + encodeURIComponent(this.value))"></body>`,
  '/top-secret': () => `<!doctype html><body><iframe id="f" src="http://127.0.0.1:${port}/secret"></iframe></body>`,
  '/secret': () => `<!doctype html><body><input id="pw" type="password"><input id="cn" name="cardNumber"><input id="plain"></body>`,
  '/top-two': () => `<!doctype html><body><iframe class="form" src="http://127.0.0.1:${port}/frame"></iframe><iframe class="form" src="http://127.0.0.1:${port}/frame"></iframe></body>`,
  '/top-nest': () => `<!doctype html><body><iframe id="f" src="http://127.0.0.1:${port}/nest"></iframe></body>`,
  '/nest': () => `<!doctype html><body><iframe id="inner" src="http://127.0.0.1:${port}/frame"></iframe></body>`,
  '/top-data': () => `<!doctype html><body><iframe id="f" src="data:text/html,${encodeURIComponent('<button id=go>Continue</button>')}"></iframe></body>`,
};

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/frame-next') posted.push(Object.fromEntries(u.searchParams));
    if (u.pathname === '/clicked' || u.pathname === '/typed') offList.push(`${req.headers.host} ${u.pathname}`);
    const body = u.pathname === '/' ? outer(port) : u.pathname === '/frame' ? FORM
      : u.pathname === '/frame-next' ? '<!doctype html><body><p>Page 2 of 4: your address</p></body>'
      : EXTRA[u.pathname] ? EXTRA[u.pathname]() : null;
    res.writeHead(body ? 200 : 404, { 'content-type': 'text/html' });
    res.end(body || 'not found');
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  port = server.address().port;
  if (chromium) browser = await chromium.launch({ headless: true });
});
afterAll(async () => {
  if (browser) await browser.close();
  server.close();
  rmSync(HOME, { recursive: true, force: true });
});

async function fresh() {
  const p = await browser.newPage();
  await p.goto(`http://127.0.0.1:${port}/`);
  await p.frameLocator('#fillform-frame-1').locator('#next').waitFor();
  return p;
}

describe('a plan step that names a frame acts inside it (real Chromium)', () => {
  it('fills, selects, ticks, waits and presses Next inside the iframe', async () => {
    expect(chromium, 'playwright-core is not installed').toBeTruthy();
    const p = await fresh();
    posted.length = 0;
    const F = '#fillform-frame-1';
    const plan = { why: 'pay for the bin', steps: [
      { do: 'wait', frame: F, for: '#name' },
      { do: 'fill', frame: F, selector: '#name', value: 'Alex Example' },
      { do: 'select', frame: F, selector: '#bins', label: 'Two' },
      { do: 'check', frame: F, selector: '#news' },
      { do: 'click', frame: F, selector: '#next' },
      { do: 'wait', frame: F, for: 'text=Page 2 of 4' },
    ] };
    expect(() => b.assertHandoverPlan(plan)).not.toThrow();
    const r = await b.runHandover(p, plan, { quiet: true });
    expect(r.stuck).toBeNull();
    expect(posted).toEqual([{ name: 'Alex Example', bins: '2', news: 'yes' }]);
    expect(r.done.filter(d => d.frame === F)).toHaveLength(6);
    await p.close();
  });

  it('the same step with no frame cannot see the form (what Kevin was handed before)', async () => {
    const p = await fresh();
    const r = await b.runHandover(p, { why: 'x', steps: [{ do: 'click', selector: '#next', timeout: 1500 }] }, { quiet: true });
    expect(r.stuck).not.toBeNull();
    await p.close();
  });

  it('the guard reads inside the frame: Pay now there is still Kevin\'s, read from its own words, not its id', async () => {
    const p = await fresh();
    const r = await b.runHandover(p, { why: 'x', steps: [{ do: 'click', frame: '#fillform-frame-1', selector: '#b2' }] }, { quiet: true });
    expect(r.stuck.error).toMatch(/looks like the final action/);
    await p.close();
  });

  it('a frame whose address is not on the allowlist is refused, and nothing is typed into it', async () => {
    const p = await fresh();
    const r = await b.runHandover(p, { why: 'x', steps: [{ do: 'fill', frame: '#other-frame', selector: '#name', value: 'Alex Example' }] }, { quiet: true });
    expect(r.stuck.error).toMatch(/refused: the frame #other-frame holds http:\/\/localhost:\d+\/frame, which is not an allowlisted web page/);
    const typed = await p.frameLocator('#other-frame').locator('#name').inputValue();
    expect(typed).toBe('');
    await p.close();
  });

  // A CODE EDITOR INSIDE A FRAME IS REFUSED (review of PR 1082, round 1, finding
  // 20261118-agent-dispatch-1361). The top-level fill sets a script on Monaco's model and reads it
  // back; this path typed key by key, which is the auto-indent cascade the finding is about. A
  // typed dropdown in a frame is refused here for the same reason, so this follows it.
  it('a code editor inside the iframe is refused, and nothing is typed into it', async () => {
    const p = await fresh();
    const r = await b.runHandover(p, { why: 'x', steps: [{ do: 'fill', frame: '#fillform-frame-1',
      selector: '#script-box', value: 'const a = 1;\n    if (a) {\n        go();\n    }' }] }, { quiet: true });
    expect(r.stuck.error).toMatch(/refused: #script-box is a code editor, which the robot never types into inside a frame/);
    // Not one character reached the editor.
    const held = await p.frameLocator('#fillform-frame-1').locator('#script-box')
      .evaluate(() => window.monaco.editor.getModels()[0].getValue());
    expect(held).toBe('');
    await p.close();
  });

  it('only fill, click, select, check and wait may name a frame, and never with a dialog', () => {
    const bad = s => () => b.assertHandoverPlan({ why: 'x', steps: [s] });
    expect(bad({ do: 'goto', frame: '#f', url: 'https://example.test/' })).toThrow(/names a frame/);
    expect(bad({ do: 'press', frame: '#f', key: 'Tab' })).toThrow(/names a frame/);
    expect(bad({ do: 'click', frame: '', selector: '#x' })).toThrow(/names a frame/);
    expect(bad({ do: 'click', frame: '#f', selector: '#x', dialog: 'accept' })).toThrow(/names a frame/);
  });

  it('read includes the text of an allowlisted frame and names any other frame unread', async () => {
    const p = await fresh();
    await p.frameLocator('#other-frame').locator('#next').waitFor();
    const frames = await b.frameTexts(p, 20000);
    const ours = frames.find(f => f.url === `http://127.0.0.1:${port}/frame`);
    expect(ours.read).toBe(true);
    expect(ours.text).toMatch(/Garden waste subscription/);
    expect(frames.find(f => f.url.startsWith('http://localhost'))).toMatchObject({ read: false, why: 'not on the allowlist' });
    expect(frames.find(f => f.url.startsWith('http://localhost')).text).toBeUndefined();
    await p.close();
  });
});

describe('a frame step never follows its frame off the list, and every check is made on the box it acts on (attack on PR 1069)', () => {
  const at = async path => { const p = await browser.newPage(); await p.goto(`http://127.0.0.1:${port}${path}`); return p; };
  const moving = [
    ['prepare: click', async p => b.runSteps(p, [{ do: 'click', frame: '#f', selector: '#go', timeout: 8000 }], false, null).then(() => null, e => String(e.message))],
    ['handover: click', async p => (await b.runHandover(p, { why: 'x', steps: [{ do: 'click', frame: '#f', selector: '#go', timeout: 8000 }] }, { quiet: true })).stuck?.error],
    ['handover: typing', async p => (await b.runHandover(p, { why: 'x', steps: [{ do: 'fill', frame: '#f', selector: '#name', value: 'Alex Example', timeout: 8000 }] }, { quiet: true })).stuck?.error],
  ];
  it.each(moving)('%s: a frame that moves to a site off the list gets nothing, and the step is stuck', async (_name, run) => {
    const p = await at('/top-hop');
    await p.frameLocator('#f').locator('#go').waitFor({ state: 'attached' });
    offList.length = 0;
    const error = await run(p);
    await p.waitForTimeout(500);
    expect(offList).toEqual([]);
    expect(error).toMatch(/refused: the frame #f tried to move to http:\/\/localhost:\d+\/away, which is not on the allowlist/);
    await p.close();
  });

  it.each([
    ['a password box', { selector: '#pw', value: 'abc' }, /is a password field/],
    ['a box named as a card', { selector: '#cn', value: '1' }, /looks like a credential or payment field/],
    ['a card number typed into a plain box', { selector: '#plain', value: '4111 1111 1111 1111' }, /looks like a secret \(a card number\)/],
  ])('refuses %s inside a frame, and types nothing', async (_name, step, why) => {
    const p = await at('/top-secret');
    await p.frameLocator('#f').locator('#plain').waitFor({ state: 'attached' });
    const r = await b.runHandover(p, { why: 'x', steps: [{ do: 'fill', frame: '#f', ...step }] }, { quiet: true });
    expect(r.stuck.error).toMatch(why);
    expect(await p.frameLocator('#f').locator(step.selector).inputValue()).toBe('');
    await p.close();
  });

  it('refuses a frame selector that matches two frames', async () => {
    const p = await at('/top-two');
    const r = await b.runHandover(p, { why: 'x', steps: [{ do: 'click', frame: 'iframe.form', selector: '#next' }] }, { quiet: true });
    expect(r.stuck.error).toMatch(/matches 2 frames/);
    await p.close();
  });

  it('never enters a frame inside a frame, nor a frame with no web address (data:)', async () => {
    const p = await at('/top-nest');
    const nested = await b.runSteps(p, [{ do: 'click', frame: '#f iframe', selector: '#next', timeout: 3000 }], false, null).then(() => 'ran', e => String(e.message));
    expect(nested).not.toBe('ran');
    const reach = await b.runSteps(p, [{ do: 'click', frame: '#f', selector: 'iframe >> internal:control=enter-frame >> #next' }], false, null).then(() => 'ran', e => String(e.message));
    expect(reach).toMatch(/may not reach into a frame by itself/);
    await p.close();
    const d = await at('/top-data');
    const data = await b.runSteps(d, [{ do: 'click', frame: '#f', selector: '#go', timeout: 3000 }], false, null).then(() => 'ran', e => String(e.message));
    expect(data).toMatch(/refused: the frame #f holds data:/);
    await d.close();
  });
});

