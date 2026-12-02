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
</form></body></html>`;
const outer = framePort => `<!doctype html><html><body><h1>Council self service</h1>
<iframe id="fillform-frame-1" src="http://127.0.0.1:${framePort}/frame"></iframe>
<iframe id="other-frame" src="http://localhost:${framePort}/frame"></iframe></body></html>`;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/frame-next') posted.push(Object.fromEntries(u.searchParams));
    const body = u.pathname === '/' ? outer(port) : u.pathname === '/frame' ? FORM
      : u.pathname === '/frame-next' ? '<!doctype html><body><p>Page 2 of 4: your address</p></body>' : null;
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
    expect(r.stuck.error).toMatch(/refused: the frame #other-frame holds http:\/\/localhost:\d+\/frame, which is not on the allowlist/);
    const typed = await p.frameLocator('#other-frame').locator('#name').inputValue();
    expect(typed).toBe('');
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
