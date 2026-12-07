import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync, execFileSync } from 'child_process';
import { mkdtempSync, rmSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve, dirname } from 'path';
import { fileURLToPath } from 'url';

// ─── WHERE EVERY LINE OF A GENERATED LETTER ACTUALLY PRINTS ─────────────────
//
// Findings 20261106-agent-dispatch-1226 and 20261124-agent-dispatch-1438 (three
// approved letters stopped at Pingen as action_required). Pingen publishes its
// rules (help.pingen.com, Layout requirements): the address fully inside
// 22-107.5mm across and 60-85.5mm down on page 1, and nothing within 5mm of any
// edge of any page. Measured on origin/main on 2 Dec 2026, make-letter.js broke
// both:
//   - a body that flowed onto page 2 printed at 293.5mm on page 1 and at 1.2mm
//     on page 2 (every page margin was 0), which is the 2-page rejection;
//   - a six-line address set its postcode at 84.1-86.9mm, across the window's
//     bottom edge, at 8pt (below Pingen's 9pt minimum);
//   - a long first line ran to 111.6mm, past the window's right edge;
//   and its self-check passed all three, because it read only where the block
//   STARTED.
//
// These tests render real PDFs with the builder and read the printed position
// of every line back out of the PDF with PyMuPDF, independently of the
// builder's own measurement. Fixture addresses are invented.
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const GEN = process.env.MAKE_LETTER_UNDER_TEST || resolve(ROOT, 'scripts/make-letter.js');

const LONG_BODY = Array.from({ length: 14 }, (_, i) => `Paragraph ${i + 1}. `
  + 'This sentence is filler used only to make the letter run long enough to flow onto a second page. '.repeat(3));
const FIXTURES = {
  four: { to: ['Accounts Team', 'Example Lending Limited', 'Sampletown', 'ZZ1 1ZZ'], body: ['Short.'] },
  five: { to: ['Accounts Team', 'Example Lending Limited', 'Unit 4 Fictional Park', 'Sampletown', 'ZZ1 1ZZ'], body: ['Short.'] },
  six: { to: ['Accounts Team', 'Example Lending Limited', 'Unit 4 Fictional Park', 'Imaginary Road', 'Sampletown', 'ZZ1 1ZZ'], body: ['Short.'] },
  wide: { to: ['The Collections and Recoveries Department Team', 'Example Lending Limited', 'Sampletown', 'ZZ1 1ZZ'], body: ['Short.'] },
  flow: { to: ['Accounts Team', 'Example Lending Limited', 'Sampletown', 'ZZ1 1ZZ'], body: LONG_BODY,
          signoff: 'Yours faithfully', signatory: 'A Person', footer: 'Example Footer Limited, company 00000000' },
};

let dir;
const measured = {};
const refused = {};

// One node process renders every fixture. The footer comes from a private
// letterhead file in real use, so the flow fixture appends the same footer
// element buildHtml would emit.
function renderAll() {
  const r = spawnSync('node', ['-e', `
    const m = require(${JSON.stringify(GEN)});
    const fx = ${JSON.stringify(FIXTURES)};
    const out = {};
    (async () => {
      for (const [k, s] of Object.entries(fx)) {
        try {
          let html = m.buildHtml(s);
          if (s.footer) html += '<div class="foot">' + s.footer + '</div>';
          await m.__renderForTest(html, ${JSON.stringify(dir)} + '/' + k + '.pdf', s.to);
          out[k] = 'ok';
        } catch (e) { out[k] = String(e.message || e); }
      }
      console.log(JSON.stringify(out));
    })();
  `], { encoding: 'utf8', cwd: ROOT, env: { ...process.env, NODE_PATH: join(ROOT, 'node_modules') } });
  if (r.status !== 0) throw new Error(r.stderr);
  return JSON.parse(r.stdout.trim().split('\n').pop());
}

function measure(file) {
  const py = `
import fitz, json, sys
PT = 25.4 / 72
doc = fitz.open(sys.argv[1])
pages = []
for pg in doc:
    lines = []
    for b in pg.get_text("dict")["blocks"]:
        for l in b.get("lines", []):
            spans = [s for s in l["spans"] if s["text"].strip()]
            if not spans:
                continue
            lines.append({"text": "".join(s["text"] for s in spans),
                          "top": min(s["bbox"][1] for s in spans) * PT,
                          "bottom": max(s["bbox"][3] for s in spans) * PT,
                          "left": min(s["bbox"][0] for s in spans) * PT,
                          "right": max(s["bbox"][2] for s in spans) * PT,
                          "pt": min(s["size"] for s in spans)})
    pages.append({"w": pg.rect.width * PT, "h": pg.rect.height * PT, "lines": lines})
print(json.dumps(pages))
`;
  return JSON.parse(execFileSync('python3', ['-c', py, file], { encoding: 'utf8' }));
}

const addressLines = (pages, to) => to.map((want) => {
  const hit = pages[0].lines.find((l) => l.text.trim() === want && l.top > 50 && l.top < 95);
  if (!hit) throw new Error(`address line "${want}" not found on page 1`);
  return hit;
});

describe('make-letter.js prints every line where Pingen reads it', () => {
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'letter-layout-'));
    Object.assign(refused, renderAll());
    for (const k of Object.keys(FIXTURES)) {
      const f = join(dir, `${k}.pdf`);
      if (existsSync(f)) measured[k] = measure(f);
    }
  }, 120000);
  afterAll(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

  for (const name of ['four', 'five', 'six', 'wide']) {
    it(`${name}: every address line sits inside the window with 1.5mm to spare, at 9pt or more`, () => {
      expect(refused[name], `the builder refused the ${name} fixture`).toBe('ok');
      const lines = addressLines(measured[name], FIXTURES[name].to);
      lines.forEach((l) => {
        const where = `"${l.text}" printed at ${l.left.toFixed(1)}-${l.right.toFixed(1)}mm across, ${l.top.toFixed(1)}-${l.bottom.toFixed(1)}mm down`;
        expect(l.top, where).toBeGreaterThanOrEqual(60 + 1.5);
        expect(l.bottom, where).toBeLessThanOrEqual(85.5 - 1.5);
        expect(l.left, where).toBeGreaterThanOrEqual(22 + 1.5);
        expect(l.right, where).toBeLessThanOrEqual(107.5 - 1.5);
        expect(l.pt, `${where} at ${l.pt}pt`).toBeGreaterThanOrEqual(9);
      });
      // Nothing else on page 1 in Pingen's postage area (20-109.5mm, 40-87.5mm).
      const others = measured[name][0].lines.filter((l) => !FIXTURES[name].to.includes(l.text.trim())
        && l.left < 109.5 && l.right > 20 && l.top < 87.5 && l.bottom > 40);
      expect(others.map((l) => l.text)).toEqual([]);
    });
  }

  it('a four-line address keeps the measured 64mm start that Pingen graded valid', () => {
    const [first] = addressLines(measured.four, FIXTURES.four.to);
    expect(first.left).toBeCloseTo(25, 0);
    expect(first.top).toBeGreaterThanOrEqual(64);
    expect(first.top).toBeLessThan(65.5);
  });

  it('a letter that flows over pages keeps 5mm clear of every edge on every page, A4 portrait', () => {
    expect(refused.flow).toBe('ok');
    const pages = measured.flow;
    expect(pages.length, 'the long fixture must actually flow').toBeGreaterThan(1);
    pages.forEach((p, i) => {
      expect(Math.abs(p.w - 210), `page ${i + 1} width ${p.w}`).toBeLessThanOrEqual(1.5);
      expect(Math.abs(p.h - 297), `page ${i + 1} height ${p.h}`).toBeLessThanOrEqual(1.5);
      p.lines.forEach((l) => {
        const where = `page ${i + 1}: "${l.text.slice(0, 30)}" at ${l.top.toFixed(1)}-${l.bottom.toFixed(1)}mm down`;
        expect(l.top, where).toBeGreaterThanOrEqual(5);
        expect(p.h - l.bottom, where).toBeGreaterThanOrEqual(5);
        expect(l.left, where).toBeGreaterThanOrEqual(5);
        expect(p.w - l.right, where).toBeGreaterThanOrEqual(5);
      });
    });
  });

  it('the footer prints on every page, clear of the body and of the bottom edge', () => {
    const pages = measured.flow;
    pages.forEach((p, i) => {
      const foot = p.lines.filter((l) => l.text.includes('Example Footer'));
      expect(foot.length, `page ${i + 1} has no footer`).toBe(1);
      const body = p.lines.filter((l) => !l.text.includes('Example Footer'));
      const lowest = Math.max(...body.map((l) => l.bottom));
      expect(foot[0].top, `page ${i + 1}: body ends ${lowest.toFixed(1)}mm, footer starts ${foot[0].top.toFixed(1)}mm`)
        .toBeGreaterThan(lowest);
      expect(p.h - foot[0].bottom).toBeGreaterThanOrEqual(5);
    });
  });
});

describe('make-letter.js refuses what cannot fit, and writes nothing', () => {
  it('refuses a seven-line address, naming the window', () => {
    const r = spawnSync('node', ['-e', `
      const m = require(${JSON.stringify(GEN)});
      try { m.validate({ to: ['A','B','C','D','E','F','ZZ1 1ZZ'], body: ['x'] }); console.log('ACCEPTED'); }
      catch (e) { console.log(e.message); }
    `], { encoding: 'utf8' });
    expect(r.stdout).toMatch(/LETTER REFUSED: .*25\.5mm tall/);
  });

  it('refuses, with millimetres, when a line would print below the window, and leaves no file', () => {
    const spec = { to: ['Accounts Team', 'Example Lending Limited', 'Sampletown', 'ZZ1 1ZZ'], body: ['x'] };
    const out = join(tmpdir(), `letter-low-${process.pid}.pdf`);
    rmSync(out, { force: true });
    const r = spawnSync('node', ['-e', `
      const m = require(${JSON.stringify(GEN)});
      // Break the spacing the way a bad edit would: the block starts in the
      // right place, so only an every-line check can see it.
      const html = m.buildHtml(${JSON.stringify(spec)}).replace(/line-height: 1\\.25;/, 'line-height: 2;');
      if (html === m.buildHtml(${JSON.stringify(spec)})) { console.error('NO CHANGE'); process.exit(3); }
      m.__renderForTest(html, ${JSON.stringify(out)}, ${JSON.stringify(spec.to)})
        .then(() => console.log('WROTE'))
        .catch((e) => { console.error(e.message); process.exit(1); });
    `], { encoding: 'utf8', env: { ...process.env, NODE_PATH: join(ROOT, 'node_modules') } });
    expect(r.status, r.stderr + r.stdout).toBe(1);
    expect(r.stderr).toMatch(/line 4 \("ZZ1 1ZZ"\) ends at [\d.]+mm from the top, [\d.]+mm below the 84mm limit/);
    expect(existsSync(out)).toBe(false);
  }, 90_000);
});

// ─── Follow-ups from the attack on PR 1077 ─────────────────────────────────
function cli(spec, out) {
  return spawnSync('node', [GEN, '--spec', '-', '--out', out],
    { input: JSON.stringify(spec), encoding: 'utf8', env: { ...process.env, NODE_PATH: join(ROOT, 'node_modules') } });
}

describe('make-letter.js address text', () => {
  // S1: Pingen refuses blank lines in an address. They are dropped before
  // layout, the caller is told, and the counts apply to what is left.
  it('drops blank and whitespace-only address lines, says so, and reports the address it laid out', () => {
    const out = join(tmpdir(), `letter-blank-${process.pid}.pdf`);
    rmSync(out, { force: true });
    const r = cli({ to: ['Accounts Team', '', 'Example Lending Limited', '   ', 'Sampletown', 'ZZ1 1ZZ'], body: ['x'] }, out);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stderr).toMatch(/dropped 2 blank address line\(s\)/);
    expect(JSON.parse(r.stdout).to).toEqual(['Accounts Team', 'Example Lending Limited', 'Sampletown', 'ZZ1 1ZZ']);
    rmSync(out, { force: true });
  }, 90_000);

  it('counts only real lines: two lines padded with blanks are still refused', () => {
    const r = spawnSync('node', ['-e', `
      const m = require(${JSON.stringify(GEN)});
      try { m.validate({ to: ['Accounts Team', '', ' ', 'ZZ1 1ZZ'], body: ['x'] }); console.log('ACCEPTED'); }
      catch (e) { console.log(e.message); }
    `], { encoding: 'utf8' });
    expect(r.stdout).toMatch(/at least 3 non-empty address lines/);
  });

  // S2: the builder and the pre-flight agree on characters. A character the
  // letter's font cannot draw printed as fallback shapes that the pre-flight
  // refused; the builder now refuses it first, by name, and writes nothing.
  it('refuses an address line its font cannot draw, naming the line and the character, and leaves no file', () => {
    const out = join(tmpdir(), `letter-nonlatin-${process.pid}.pdf`);
    rmSync(out, { force: true });
    const r = cli({ to: ['Accounts Team', '山田 太郎', 'Sampletown', 'ZZ1 1ZZ'], body: ['x'] }, out);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/address line 2 \(".*"\) holds "山" \(U\+5C71\)/);
    expect(existsSync(out)).toBe(false);
  }, 90_000);

  it('control: accented Latin (é, ë) builds and passes the pre-flight with the same address', () => {
    const out = join(tmpdir(), `letter-accents-${process.pid}.pdf`);
    rmSync(out, { force: true });
    const to = ['Mme Zoë Brontë', 'Café Street', 'Sampletown', 'ZZ1 1ZZ'];
    const r = cli({ to, body: ['x'] }, out);
    expect(r.status, r.stderr).toBe(0);
    const pf = spawnSync('python3', [resolve(ROOT, 'scripts/letter_preflight.py'), 'check', out,
      '--address', to.join('|')], { encoding: 'utf8' });
    expect(pf.status, pf.stdout + pf.stderr).toBe(0);
    expect(JSON.parse(pf.stdout).address_lines).toEqual(to);
    rmSync(out, { force: true });
  }, 90_000);
});
