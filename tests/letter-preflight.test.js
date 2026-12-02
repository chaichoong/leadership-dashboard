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

# ── Shapes from the attack on PR 1077: the window PRINTS one address while a
# reader is shown the declared one. Built here with an embedded font and
# invented addresses only.
import re
ARIAL = "/System/Library/Fonts/Supplemental/Arial.ttf"
DECL = ${JSON.stringify(ADDRESS)}
WRONG = ["Someone Else", "99 Other Street", "Elsewhere", "XX1 1XX"]

def page_with(lines, **kw):
    doc = fitz.open(); p = doc.new_page(width=210 * MM, height=297 * MM)
    p.insert_font(fontname="AR", fontfile=ARIAL)
    for i, l in enumerate(lines):
        p.insert_text((25 * MM, (68 + i * 4.8) * MM), l, fontname="AR", fontsize=11, **kw)
    return doc, p

def body(p):
    for i in range(6):
        p.insert_text((25 * MM, (110 + i * 5) * MM), "An ordinary line of body text, number %d." % i,
                      fontname="AR", fontsize=10)

# M1: each printed (wrong) line carries a hidden /ActualText of the declared one.
doc, p = page_with(WRONG)
raw = p.read_contents().decode("latin-1")
blocks = list(re.finditer(r"BT.*?ET", raw, re.S)); out = []; last = 0
for i, b in enumerate(blocks):
    out.append(raw[last:b.start()])
    out.append("/Span << /ActualText (%s) >> BDC\\n%s\\nEMC" % (DECL[i], b.group(0))); last = b.end()
out.append(raw[last:])
xs = p.get_contents(); doc.update_stream(xs[0], "".join(out).encode("latin-1"))
for x in xs[1:]: doc.update_stream(x, b"")
body(p); save(doc, "actualtext")

# M2a: the declared address as invisible text (render mode 3), nothing printed over it.
doc, p = page_with(DECL, render_mode=3); body(p); save(doc, "invisible_mode3")
# M2b: the declared address fully transparent.
doc, p = page_with(DECL, fill_opacity=0); body(p); save(doc, "invisible_alpha0")
# M2c: a correct printed address plus a width-0 (hairline) stroke across the window.
doc, p = page_with(DECL); body(p)
# Written by hand: PyMuPDF's draw_line(width=0) leaves the width at 1.
y = (297 - 84.5) * MM
xref = doc.get_new_xref(); doc.update_object(xref, "<<>>")
doc.update_stream(xref, ("q 0 w 0 G %.2f %.2f m %.2f %.2f l S Q" % (25 * MM, y, 100 * MM, y)).encode())
conts = p.get_contents()
doc.xref_set_key(p.xref, "Contents", "[" + " ".join("%d 0 R" % c for c in conts) + " %d 0 R]" % xref)
assert [d["width"] for d in p.get_drawings()] == [0.0], "the hairline fixture must carry a width-0 stroke"
save(doc, "hairline")
# Control: the same page with nothing hidden and nothing drawn.
doc, p = page_with(DECL); body(p); save(doc, "clean_arial")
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

  // ── The attack on PR 1077: what PRINTS in the window must be what is checked.
  it('control: a clean page with an embedded font passes and reads its address', () => {
    const r = check('clean_arial');
    expect(r.code, JSON.stringify(r.out)).toBe(0);
    expect(r.out.address_lines).toEqual(ADDRESS);
  });

  it('M1: reads the PRINTED address, not a hidden /ActualText label carrying the declared one', () => {
    const r = check('actualtext');
    expect(r.out.address_lines).toEqual(['Someone Else', '99 Other Street', 'Elsewhere', 'XX1 1XX']);
  });

  it('M2: a width-0 (hairline) stroke in the window counts as printed', () => {
    const r = check('hairline');
    expect(r.code).toBe(2);
    expect(r.out.problems.join('\n')).toMatch(/page 1: a line or shape sits in the postage area/);
  });

  for (const name of ['invisible_mode3', 'invisible_alpha0']) {
    it(`M2: invisible text in the postage area is refused, saying why (${name})`, () => {
      const r = check(name);
      expect(r.code).toBe(2);
      expect(r.out.problems.join('\n'))
        .toMatch(/page 1: invisible text "Accounts Team" sits in the postage area .* does not print/);
      expect(r.out.address_lines, 'invisible text was read as the address').toEqual([]);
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

  it('M1: refuses on the address compare when the window prints a different address under /ActualText labels', () => {
    const r = prepare(join(dir, 'actualtext.pdf'));
    expect(r.exit, r.out).toBe(2);
    expect(r.pingenCalls).toBe(0);
    expect(r.out).toMatch(/does not hold the address the task declared/);
    expect(r.out).toMatch(/SOMEONE ELSE/);
  });

  // S3: `letter_preflight.py check --address` and `prepare` use ONE compare.
  // A trailing full stop is folded away by send-letter's normalise_address, so
  // prepare passes it; a second, stricter compare in the CLI said "mismatch".
  function cliAddress(file, address) {
    const r = spawnSync('python3', [PREFLIGHT, 'check', join(dir, file), '--address', address.join('|')],
      { encoding: 'utf8' });
    return { code: r.status, out: JSON.parse(r.stdout), err: r.stderr };
  }
  it('S3: the CLI and prepare agree on an address that differs only by punctuation', () => {
    const declared = ['Accounts Team', 'Example Lending Limited.', 'Sampletown', 'ZZ1 1ZZ'];
    const cli = cliAddress('good.pdf', declared);
    const prep = prepare(join(dir, 'good.pdf'), declared);
    expect(prep.exit, prep.out).toBe(0);
    expect(cli.code, JSON.stringify(cli.out.problems)).toBe(0);
  });
  it('S3: the CLI and prepare give the same refusal on a real mismatch', () => {
    const declared = ['Accounts Team', 'Other Lending Limited', 'Sampletown', 'ZZ1 1ZZ'];
    const cli = cliAddress('good.pdf', declared);
    const prep = prepare(join(dir, 'good.pdf'), declared);
    expect(cli.code).toBe(2);
    expect(prep.exit).toBe(2);
    const table = cli.out.problems.join('\n');
    expect(table).toMatch(/FOUND IN THE PDF'S ADDRESS WINDOW/);
    for (const row of table.split('\n').filter((l) => l.includes('|'))) {
      expect(prep.out, `prepare did not print the CLI's row: ${row}`).toContain(row.trim());
    }
  });

  it('refuses, never uploads, when the PDF cannot be measured', () => {
    const r = prepare(join(dir, 'good.pdf'), ADDRESS, 'sys.modules["fitz"] = None');
    expect(r.exit).toBe(2);
    expect(r.pingenCalls).toBe(0);
    expect(r.out).toMatch(/NOT CHECKED: PyMuPDF is not installed/);
  });
});
