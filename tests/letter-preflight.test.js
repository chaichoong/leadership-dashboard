import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync, execFileSync } from 'child_process';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve, dirname } from 'path';
import { fileURLToPath } from 'url';

// ─── THE LAYOUT IS MEASURED BEFORE PINGEN IS EVER CALLED ────────────────────
//
// Findings 20261106-agent-dispatch-1226 and 20261124-agent-dispatch-1438: three
// approved letters were uploaded, graded action_required and stopped, and the
// agent had to guess what to move. Pingen's rules are published
// (help.pingen.com, Layout requirements): A4 portrait, the address fully inside
// 22-107.5mm x 60-85.5mm with nothing else in 20-109.5mm x 40-87.5mm on page 1,
// nothing within 5mm of any edge or in the 15mm bottom-left corner of any page,
// fonts embedded, no annotations or form fields. scripts/letter_preflight.py
// measures each of those, and `send-letter.py prepare` refuses on any of them
// before it uploads. Pingen is stubbed throughout: nothing here uploads.
// Fixture addresses are invented.
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const GEN = resolve(ROOT, 'scripts/make-letter.js');
const PREFLIGHT = resolve(ROOT, 'scripts/letter_preflight.py');
const SEND_LETTER = resolve(ROOT, 'scripts/send-letter.py');
const ADDRESS = ['Accounts Team', 'Example Lending Limited', 'Sampletown', 'ZZ1 1ZZ'];

let dir;

// One good letter from the builder, then one broken copy per Pingen rule.
function makeFixtures() {
  const r = spawnSync('node', ['-e', `
    const m = require(${JSON.stringify(GEN)});
    const s = { to: ${JSON.stringify(ADDRESS)}, body: ['A short fixture letter with invented details.'],
                signoff: 'Yours faithfully', signatory: 'A Person' };
    m.__renderForTest(m.buildHtml(s), ${JSON.stringify(join(dir, 'good.pdf'))}, s.to)
      .then(() => console.log('ok')).catch((e) => { console.error(e.message); process.exit(1); });
  `], { encoding: 'utf8', env: { ...process.env, NODE_PATH: join(ROOT, 'node_modules') } });
  if (r.status !== 0) throw new Error(r.stderr);
  execFileSync('python3', ['-c', `
import fitz, sys
d = sys.argv[1]
MM = 72 / 25.4
good = d + "/good.pdf"

def copy():
    return fitz.open(good)

def save(doc, name):
    doc.save(d + "/" + name + ".pdf")

# Postcode printed below the window's bottom edge (85.5mm): finding 1226's shape.
doc = copy(); p = doc[0]
p.add_redact_annot(p.search_for("ZZ1 1ZZ")[0]); p.apply_redactions()
p.insert_text((25 * MM, 87 * MM), "ZZ1 1ZZ", fontsize=11)
save(doc, "postcode_low")

# A reference line in the postage area above the window.
doc = copy(); doc[0].insert_text((25 * MM, 52 * MM), "Ref: ABC123", fontsize=10); save(doc, "ref_in_postage")

# An image in the postage area.
doc = copy()
pix = fitz.Pixmap(fitz.csRGB, fitz.IRect(0, 0, 8, 8), False); pix.clear_with(0)
doc[0].insert_image(fitz.Rect(30 * MM, 45 * MM, 50 * MM, 55 * MM), pixmap=pix); save(doc, "image_in_postage")

# Body text running into the top 5mm of page 2: finding 1438's shape.
doc = copy(); p2 = doc.new_page(width=doc[0].rect.width, height=doc[0].rect.height)
p2.insert_text((25 * MM, 4 * MM), "continued text at the very top", fontsize=11); save(doc, "page2_top")

# Something in the 15mm bottom-left corner.
doc = copy(); doc[0].insert_text((8 * MM, 289 * MM), "x", fontsize=8); save(doc, "corner")

# Landscape, US Letter, and a rotated page.
for name, w, h in (("landscape", 297, 210), ("us_letter", 215.9, 279.4)):
    doc = fitz.open(); pg = doc.new_page(width=w * MM, height=h * MM)
    pg.show_pdf_page(fitz.Rect(0, 0, min(w, 210) * MM, min(h, 297) * MM), fitz.open(good), 0, keep_proportion=True)
    save(doc, name)
doc = copy(); doc[0].set_rotation(90); save(doc, "rotated")

# A visible annotation on the body.
doc = copy(); doc[0].add_freetext_annot(fitz.Rect(30 * MM, 150 * MM, 120 * MM, 160 * MM), "a note"); save(doc, "annotated")
`, dir]);
}

function check(name) {
  const r = spawnSync('python3', [PREFLIGHT, 'check', join(dir, `${name}.pdf`)], { encoding: 'utf8' });
  return { code: r.status, out: r.stdout ? JSON.parse(r.stdout) : null, err: r.stderr };
}

// Drive the real cmd_prepare with Pingen and Airtable stubbed. `pingenCalls`
// counts every call to Pingen, including the token and the upload.
function prepare(file, declared = ADDRESS, extra = '') {
  const script = `
import importlib.util, json, sys, types, contextlib, io
${extra}
spec = importlib.util.spec_from_file_location('s', ${JSON.stringify(SEND_LETTER)})
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
calls = []
def fake_pingen(method, path, token, body=None):
    calls.append(path)
    return {"data": {"id": "L1", "attributes": {"status": "valid", "address": "\\n".join(${JSON.stringify(declared)}),
            "file_pages": 1, "price_currency": "GBP", "price_value": 1}}}
def fake_token():
    calls.append("token"); return "tok"
def fake_upload(real, token, body=None):
    calls.append("upload"); return ("https://example.invalid/u", "sig")
m.pingen = fake_pingen
m.pingen_token = fake_token
m.org_id = lambda: "org"
m.upload_pdf = fake_upload
m.ledger_append = lambda row: None
m.load_approved = lambda task, require_approval=False: {
    "address": ${JSON.stringify(declared)}, "delivery": "cheap", "taskName": "fixture",
    "outcome": "Approved as-is", "document": ${JSON.stringify(file)}}
m.load_document = lambda path, task: (${JSON.stringify(file)}, 1000)
buf = io.StringIO()
code = 0
try:
    with contextlib.redirect_stdout(buf), contextlib.redirect_stderr(buf):
        m.cmd_prepare(types.SimpleNamespace(task="recAAAAAAAAAAAAAA"))
except SystemExit as e:
    code = e.code if isinstance(e.code, int) else 1
print(json.dumps({"exit": code, "pingenCalls": len(calls), "out": buf.getvalue()}))
`;
  return JSON.parse(execFileSync('python3', ['-c', script], { encoding: 'utf8' }));
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'letter-preflight-'));
  makeFixtures();
}, 120000);
afterAll(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

describe('letter_preflight.py measures a PDF against Pingen\'s published rules', () => {
  it('passes a letter made by make-letter.js and reads its address off the window', () => {
    const r = check('good');
    expect(r.code, JSON.stringify(r.out)).toBe(0);
    expect(r.out.problems).toEqual([]);
    expect(r.out.address_lines).toEqual(ADDRESS);
  });

  const CASES = [
    ['postcode_low', /"ZZ1 1ZZ" ends 8\d\.\dmm from the top, \d\.\dmm below the window's bottom edge \(85\.5mm\)/],
    ['ref_in_postage', /"Ref: ABC123" starts 4\d\.\dmm from the top, 1\d\.\dmm above the window's top edge \(60\.0mm\)/],
    ['image_in_postage', /page 1: an image sits in the postage area/],
    ['page2_top', /page 2: text "continued text at the ve[^"]*" sits -?\d\.\dmm from the top edge/],
    ['corner', /inside the 15mm bottom-left corner/],
    ['landscape', /page 1 is landscape \(297\.0 x 210\.0mm\)/],
    ['us_letter', /page 1 is 215\.9 x 279\.4mm, not A4/],
    ['rotated', /page 1 is rotated 90 degrees/],
    ['annotated', /page 1 carries 1 annotation/],
  ];
  for (const [name, want] of CASES) {
    it(`refuses ${name}, saying where and by how much`, () => {
      const r = check(name);
      expect(r.code, r.err).toBe(2);
      expect(r.out.problems.join('\n')).toMatch(want);
    });
  }

  it('names a font that is not embedded', () => {
    // The corner fixture's "x" is set in PyMuPDF's built-in Helvetica, which it
    // never embeds: the same fault a hand-made PDF can carry.
    expect(check('corner').out.problems.join('\n')).toMatch(/not embedded in the PDF: Helvetica/);
  });

  it('says NOT CHECKED, rather than passing, when it cannot measure', () => {
    const r = spawnSync('python3', ['-c', `
import sys, runpy
sys.modules["fitz"] = None
sys.argv = ["letter_preflight.py", "check", ${JSON.stringify(join(ROOT, 'package.json'))}]
runpy.run_path(${JSON.stringify(PREFLIGHT)}, run_name="__main__")
`], { encoding: 'utf8' });
    expect(r.status).toBe(3);
    expect(r.stderr).toMatch(/NOT CHECKED: PyMuPDF is not installed/);
  });
});

describe('send-letter.py prepare refuses a bad layout before Pingen is called', () => {
  it('a good letter still goes through to the (stubbed) upload', () => {
    const r = prepare(join(dir, 'good.pdf'));
    expect(r.exit, r.out).toBe(0);
    expect(r.pingenCalls).toBeGreaterThan(0);
    expect(r.out).toMatch(/Address check PASSED/);
  });

  for (const name of ['postcode_low', 'page2_top', 'landscape', 'image_in_postage']) {
    it(`${name}: refused, nothing uploaded, Pingen never called`, () => {
      const r = prepare(join(dir, `${name}.pdf`));
      expect(r.exit, r.out).toBe(2);
      expect(r.pingenCalls, 'Pingen was called for a layout the pre-flight can see is wrong').toBe(0);
      expect(r.out).toMatch(/LAYOUT PRE-FLIGHT FAILED .* Nothing was uploaded/);
    });
  }

  it('refuses when the window holds a different address from the one declared', () => {
    const r = prepare(join(dir, 'good.pdf'), ['Accounts Team', 'Other Lending Limited', 'Sampletown', 'ZZ1 1ZZ']);
    expect(r.exit).toBe(2);
    expect(r.pingenCalls).toBe(0);
    expect(r.out).toMatch(/FOUND IN THE PDF'S ADDRESS WINDOW/);
  });

  it('refuses, never uploads, when the PDF cannot be measured', () => {
    const r = prepare(join(dir, 'good.pdf'), ADDRESS, 'sys.modules["fitz"] = None');
    expect(r.exit).toBe(2);
    expect(r.pingenCalls).toBe(0);
    expect(r.out).toMatch(/NOT CHECKED: PyMuPDF is not installed/);
  });
});
