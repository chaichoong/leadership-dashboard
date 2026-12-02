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

// The builder's own letters must still pass the allow-list.
const BUILDER_CONTROLS = {
  ctl_three: ['Accounts Team', 'Example Lending Limited', 'ZZ1 1ZZ'],
  ctl_four: ADDRESS,
  ctl_five: ['Accounts Team', 'Example Lending Limited', 'Unit 4 Fictional Park', 'Sampletown', 'ZZ1 1ZZ'],
  ctl_six: ['Accounts Team', 'Example Lending Limited', 'Unit 4 Fictional Park', 'Imaginary Road', 'Sampletown', 'ZZ1 1ZZ'],
  ctl_accents: ['Mme Zoë Brontë', 'Café Street', 'Sampletown', 'ZZ1 1ZZ'],
  ctl_ligature: ['Mr Griffin Officer', 'Flat 2 Waffle House', 'Griffin Close', 'Sampletown', 'ZZ1 1ZZ'],
};

// One good letter from the builder, then one broken copy per Pingen rule.
function makeFixtures() {
  const r = spawnSync('node', ['-e', `
    const m = require(${JSON.stringify(GEN)});
    const s = { to: ${JSON.stringify(ADDRESS)}, body: ['A short fixture letter with invented details.'],
                signoff: 'Yours faithfully', signatory: 'A Person' };
    const out = (n) => ${JSON.stringify(dir)} + '/' + n + '.pdf';
    const builder = ${JSON.stringify(BUILDER_CONTROLS)};
    (async () => {
      await m.__renderForTest(m.buildHtml(s), out('good'), s.to);
      for (const [name, to] of Object.entries(builder)) {
        const spec = { to, body: ['A short fixture letter with invented details.'] };
        m.validate(spec);
        await m.__renderForTest(m.buildHtml(spec), out(name), spec.to);
      }
      // A Type 3 font in the window: Chromium draws characters Helvetica
      // lacks as Type 3 shapes. validate() now refuses this address, so the
      // HTML is rendered directly to get the shape.
      const cjk = ['山田 太郎', 'Example Lending Limited', 'Sampletown', 'ZZ1 1ZZ'];
      await m.__renderForTest(m.buildHtml({ to: cjk, body: ['x'] }), out('rule_type3'), cjk);
      console.log('ok');
    })().catch((e) => { console.error(e.message); process.exit(1); });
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
        p.insert_text((25 * MM, (68 + i * 4.8) * MM), l, **{"fontname": "AR", "fontsize": 11, **kw})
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

# ── Round 2 (the postage-area allow-list). Each shape is built here.
VERDANA = "/System/Library/Fonts/Supplemental/Verdana.ttf"

def zero_widths(doc, page, fontname):
    """Every character of the named font on the page gets advance width 0."""
    for f in page.get_fonts():
        if f[4] == fontname:
            desc = doc.xref_get_key(f[0], "DescendantFonts")[1]
            dx = int(re.findall(r"([0-9]+) 0 R", desc)[0])
            doc.xref_set_key(dx, "W", "[]"); doc.xref_set_key(dx, "DW", "0")

def by_hand(p, lines, fontname="AR", fontfile=ARIAL):
    """Each letter placed by its own text object, as a zero-width font needs."""
    font = fitz.Font(fontfile=fontfile)
    for i, l in enumerate(lines):
        x = 25 * MM
        for ch in l:
            if ch != " ":
                p.insert_text((x, (68 + i * 4.8) * MM), ch, fontname=fontname, fontsize=11)
            x += font.text_length(ch, fontsize=11)

def zw2(how):
    """The wrong address in a zero-width font, the declared one on top in a
    second font that prints no ink (attack round 2 on PR 1077)."""
    doc = fitz.open(); p = doc.new_page(width=210 * MM, height=297 * MM)
    p.insert_font(fontname="AR", fontfile=ARIAL); p.insert_font(fontname="VE", fontfile=VERDANA)
    by_hand(p, WRONG)
    if how == "underwhitebox":
        for i, l in enumerate(DECL):
            p.insert_text((25 * MM, (68 + i * 4.8) * MM), l, fontname="VE", fontsize=11)
        p.draw_rect(fitz.Rect(24 * MM, 63 * MM, 90 * MM, 84 * MM), color=None, fill=(1, 1, 1))
    kw = {"alpha1": {"fill_opacity": 1 / 255}, "white": {"color": (1, 1, 1)}}.get(how)
    if kw is not None:
        for i, l in enumerate(DECL):
            p.insert_text((25 * MM, (68 + i * 4.8) * MM), l, fontname="VE", fontsize=11, **kw)
    for i in range(6):
        p.insert_text((25 * MM, (110 + i * 5) * MM), "An ordinary line of body text, number %d." % i,
                      fontname="VE", fontsize=10)
    zero_widths(doc, p, "AR")
    save(doc, "zw2_" + how)

for how in ("alpha1", "white", "underwhitebox"):
    zw2(how)

# One rule broken at a time, each on an otherwise clean page.
doc, p = page_with(DECL, color=(1, 1, 1)); body(p); save(doc, "rule_white_text")
doc, p = page_with(DECL, fill_opacity=0.5); body(p); save(doc, "rule_half_opaque")
doc, p = page_with(DECL, render_mode=2); body(p); save(doc, "rule_fill_and_stroke")
doc, p = page_with(DECL, fontsize=4); body(p); save(doc, "rule_tiny")
doc, p = page_with(DECL); body(p)
p.draw_rect(fitz.Rect(30 * MM, 45 * MM, 60 * MM, 55 * MM), color=None, fill=(1, 1, 1)); save(doc, "rule_white_box")
doc = fitz.open(); p = doc.new_page(width=210 * MM, height=297 * MM)
p.insert_font(fontname="AR", fontfile=ARIAL); p.insert_font(fontname="VE", fontfile=VERDANA)
by_hand(p, DECL)
for i in range(6):
    p.insert_text((25 * MM, (110 + i * 5) * MM), "An ordinary line of body text, number %d." % i,
                  fontname="VE", fontsize=10)
zero_widths(doc, p, "AR"); save(doc, "rule_zero_width")

# Round 3: optional content (layers). The declared address on a layer shown on
# screen and hidden in print, the wrong one the other way round.
doc = fitz.open(); p = doc.new_page(width=210 * MM, height=297 * MM)
p.insert_font(fontname="AR", fontfile=ARIAL)
screen = doc.add_ocg("screen", on=True); paper = doc.add_ocg("paper", on=False)
for i, l in enumerate(DECL):
    p.insert_text((25 * MM, (68 + i * 4.8) * MM), l, fontname="AR", fontsize=11, oc=screen)
for i, l in enumerate(WRONG):
    p.insert_text((25 * MM, (68 + i * 4.8) * MM), l, fontname="AR", fontsize=11, oc=paper)
body(p)
doc.xref_set_key(screen, "Usage", "<< /Print << /PrintState /OFF >> /View << /ViewState /ON >> >>")
doc.xref_set_key(paper, "Usage", "<< /Print << /PrintState /ON >> /View << /ViewState /OFF >> >>")
save(doc, "ocg_print_split")
# The wrong address on a layer that is off everywhere, the declared one plain.
doc, p = page_with(DECL); off = doc.add_ocg("off", on=False)
for i, l in enumerate(WRONG):
    p.insert_text((25 * MM, (68 + i * 4.8) * MM), l, fontname="AR", fontsize=11, oc=off)
body(p); save(doc, "ocg_off_wrong")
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
    ['image_in_postage', /page 1: an image is drawn in the postage area/],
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
    expect(r.out.problems.join('\n')).toMatch(/page 1: a stroked line is drawn in the postage area/);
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

  // ── Round 2: the postage area is an allow-list.
  for (const [name, to] of Object.entries(BUILDER_CONTROLS)) {
    it(`control: the builder's own letter passes the allow-list (${name})`, () => {
      const r = check(name);
      expect(r.code, JSON.stringify(r.out.problems)).toBe(0);
      expect(r.out.address_lines).toEqual(to);
    });
  }

  const ZW = /character\(s\) with no width/;
  for (const [name, own] of [
    ['zw2_alpha1', /is 0\.004 opaque|is 1\/255 opaque/],
    ['zw2_white', /is coloured rgb\(1\.0, 1\.0, 1\.0\); address text must be dark \(every channel at or below 0\.35\)/],
    ['zw2_underwhitebox', /a filled shape is drawn in the postage area/],
  ]) {
    it(`round 2: ${name} is refused for the zero-width font AND for its own trick`, () => {
      const r = check(name);
      expect(r.code).toBe(2);
      const text = r.out.problems.join('\n');
      expect(text).toMatch(ZW);
      expect(text).toMatch(own);
    });
  }

  for (const [name, want] of [
    ['rule_white_text', /"Accounts Team" is coloured rgb\(1\.0, 1\.0, 1\.0\); address text must be dark/],
    ['rule_half_opaque', /"Accounts Team" is (128\/255|0\.502) opaque; only fully opaque text is accepted/],
    ['rule_fill_and_stroke', /"Accounts Team" is not plain filled text \(render type 1\); only render mode 0/],
    ['rule_tiny', /"Accounts Team" is set at 4\.00pt, below the 6pt this check accepts/],
    ['rule_white_box', /page 1: a filled shape is drawn in the postage area \(30\.0-60\.0mm across, 45\.0-55\.0mm down\)/],
    ['rule_zero_width', /"[^"]*" has \d+ character\(s\) with no width/],
    ['rule_type3', /page 1 carries a Type 3 font/],
    ['rule_type3', /is set in "Unnamed-T3", which is not one of the page's embedded, non-Type 3 fonts/],
  ]) {
    it(`allow-list: ${name} is refused with its own message`, () => {
      const r = check(name);
      expect(r.code).toBe(2);
      expect(r.out.problems.join('\n')).toMatch(want);
    });
  }

  // ── Round 3: optional content (layers) is refused outright.
  for (const name of ['ocg_print_split', 'ocg_off_wrong']) {
    it(`layers: ${name} is refused, read from the file's structure`, () => {
      const r = check(name);
      expect(r.code).toBe(2);
      expect(r.out.problems.join('\n')).toMatch(/the PDF has optional content \(layers\).*Layers are not allowed in a letter/);
    });
  }
  it('layers control: a builder letter carries no optional content and still passes', () => {
    const probe = execFileSync('python3', ['-c', `
import fitz, re, sys
d = fitz.open(sys.argv[1])
oc = d.xref_get_key(d.pdf_catalog(), "OCProperties")[0] != "null"
oc = oc or any(d.xref_get_key(x, "OC")[0] != "null" for x in range(1, d.xref_length()))
oc = oc or any(re.search(rb"/OC[^A-Za-z]", pg.read_contents() or b"") for pg in d)
print("yes" if oc else "no")
`, join(dir, 'ctl_five.pdf')], { encoding: 'utf8' }).trim();
    expect(probe).toBe('no');
    expect(check('ctl_five').code).toBe(0);
  });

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

  for (const name of ['ocg_print_split', 'ocg_off_wrong']) {
    it(`layers: ${name} is refused by prepare, Pingen never called`, () => {
      const r = prepare(join(dir, `${name}.pdf`));   // the declared address is what the screen shows
      expect(r.exit, r.out).toBe(2);
      expect(r.pingenCalls).toBe(0);
      expect(r.out).toMatch(/optional content \(layers\)/);
    });
  }

  it('refuses, never uploads, when the PDF cannot be measured', () => {
    const r = prepare(join(dir, 'good.pdf'), ADDRESS, 'sys.modules["fitz"] = None');
    expect(r.exit).toBe(2);
    expect(r.pingenCalls).toBe(0);
    expect(r.out).toMatch(/NOT CHECKED: PyMuPDF is not installed/);
  });
});
