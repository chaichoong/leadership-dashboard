import { describe, it, expect } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { resolve, dirname, join } from 'path';
import { fileURLToPath } from 'url';

// FINDING 20261202-agent-dispatch-1545: a pack of documents as received.
//
// The submit gate refuses a card's file that carries placeholder text such as "[approx.]", and lets past a file
// as received (under the inbound attachments folder). An approved reply needed ONE PDF joining several documents
// exactly as they arrived, one of which carries "[approx.]" in its sender's own words. The agent never supplies
// the pack: `agent-dispatch.py merge-received` is its only maker. It copies the pages of PDFs as received,
// unchanged and in order, into <inbound>/_packs/<task>/<name>.pdf with a sidecar of sha256 sums, and
// as_received() counts a file under _packs only while that sidecar holds. The trust is the same as for any file
// under the inbound folder; this removes the hand-merge and catches a pack or source changed after the build.
//
// Every test runs with a throwaway HOME, so nothing touches the real inbound folder. PDFs are built in the test
// with pypdf. Every name and figure is invented.
//
// THE BACK-TEST:
//   git show origin/main:scripts/agent-dispatch.py > /tmp/pre.py
//   git show origin/main:scripts/agent_email_format.py > /tmp/pre_fmt.py
//   DISPATCH_PY=/tmp/pre.py FORMAT_PY=/tmp/pre_fmt.py npx vitest run tests/agent-dispatch-merged-pack.test.js
// Tests marked CONTROL pass on both.

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPTS = resolve(ROOT, 'scripts');
const DISPATCH = process.env.DISPATCH_PY ? resolve(process.env.DISPATCH_PY) : resolve(SCRIPTS, 'agent-dispatch.py');
const FORMAT = process.env.FORMAT_PY ? resolve(process.env.FORMAT_PY) : resolve(SCRIPTS, 'agent_email_format.py');

const PRE = `
import importlib.util, json, os, io, sys, types, tempfile, contextlib, urllib.request, shutil
from datetime import datetime, timedelta, timezone
def boom(*a, **k): raise RuntimeError("network call in a test")
urllib.request.urlopen = boom
sys.path.insert(0, ${JSON.stringify(SCRIPTS)})
fspec = importlib.util.spec_from_file_location('agent_email_format', ${JSON.stringify(FORMAT)})
aef = importlib.util.module_from_spec(fspec); sys.modules['agent_email_format'] = aef; fspec.loader.exec_module(aef)
from pypdf import PdfWriter, PdfReader
from pypdf.generic import NameObject, DictionaryObject, DecodedStreamObject, NumberObject, ArrayObject, RectangleObject, TextStringObject, BooleanObject

HOME = os.environ["HOME"]
assert HOME.startswith(tempfile.gettempdir()) or "/tmp" in HOME or "/T/" in HOME, HOME   # never the real home
ATT = os.path.join(HOME, "knowledge-os", "attachments")
INBOUND = os.path.join(ATT, "inbound")
INB = os.path.join(INBOUND, "18c0ffee00000001")
OURS = os.path.join(ATT, "ours")
PACKS = os.path.join(INBOUND, "_packs")
for d in (INB, OURS):
    os.makedirs(d, exist_ok=True)
T = "recMERGEDPACK0001"
A4 = (595, 842)

def make_pdf(path, pages):
    """pages: ("text", words, size) | ("scan", image bytes, size)."""
    w = PdfWriter()
    for kind, val, size in pages:
        page = w.add_blank_page(*size)
        res = DictionaryObject()
        if kind == "text":
            font = DictionaryObject({NameObject("/Type"): NameObject("/Font"), NameObject("/Subtype"): NameObject("/Type1"),
                                     NameObject("/BaseFont"): NameObject("/Helvetica"),
                                     NameObject("/Encoding"): NameObject("/WinAnsiEncoding")})
            res[NameObject("/Font")] = DictionaryObject({NameObject("/F1"): w._add_object(font)})
            data = b"BT /F1 12 Tf 72 700 Td (" + val.encode("cp1252") + b") Tj ET"
        else:
            img = DecodedStreamObject()
            img.set_data(val)
            img.update({NameObject("/Type"): NameObject("/XObject"), NameObject("/Subtype"): NameObject("/Image"),
                        NameObject("/Width"): NumberObject(2), NameObject("/Height"): NumberObject(2),
                        NameObject("/ColorSpace"): NameObject("/DeviceGray"), NameObject("/BitsPerComponent"): NumberObject(8)})
            res[NameObject("/XObject")] = DictionaryObject({NameObject("/Im1"): w._add_object(img)})
            data = b"q 100 0 0 100 50 50 cm /Im1 Do Q"
        page[NameObject("/Resources")] = res
        cs = DecodedStreamObject()
        cs.set_data(data)
        page[NameObject("/Contents")] = w._add_object(cs)
    with open(path, "wb") as fh:
        w.write(fh)
    return path

S1 = make_pdf(os.path.join(INB, "insurer-schedule.pdf"), [("text", "Schedule page one for an example policy.", A4),
                                                           ("text", "Schedule page two, the cover limits.", A4)])
S2 = make_pdf(os.path.join(INB, "valuation.pdf"), [("text", "Rebuild cost [approx.] 250,000 GBP.", A4)])
S3 = make_pdf(os.path.join(INB, "signed-scan.pdf"), [("scan", bytes([0, 255, 128, 16]), A4)])
SOURCES = [S1, S2, S3]

TRACK = "TRACK RECORD: none found (searched tasks + Gmail for email lettings@example-agent.test)\\n\\n"
def post(doc):
    return ("POST:\\nExample Lettings Ltd\\n1 Example Street\\nExampletown\\nEX1 1AA\\nUnited Kingdom\\n"
            f"DOCUMENT: {doc}\\n---\\nThe three documents, joined as they arrived.\\n\\n" + TRACK
            + "**Carrying this out will involve:** posting this one pack to Example Lettings Ltd.")
def email(doc):
    return (TRACK + f"TO: lettings@example-agent.test\\nFROM: {aef.PERSONAL_SENDER}\\nSUBJECT: The documents you asked for\\n"
            f"ATTACH: {doc}\\n---\\nHello,\\n\\nThe three documents are attached, joined as they arrived.\\n\\nKind regards\\nKevin"
            "\\n\\n**Carrying this out will involve:** sending this one email to lettings@example-agent.test.")

def check(output):
    """What the submit gate's file checks say: {"ok": true} or {"refused": why}."""
    try:
        aef.validate_submission_any(output, task_id=T)
        return {"ok": True}
    except aef.EmailFormatError as e:
        return {"refused": str(e)}

def load_dispatch():
    spec = importlib.util.spec_from_file_location('d', ${JSON.stringify(DISPATCH)})
    m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
    return m
M = load_dispatch()

def call(fn, ns):
    out, err, code = io.StringIO(), io.StringIO(), 0
    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
        try:
            fn(ns)
        except SystemExit as e:
            code = e.code if isinstance(e.code, int) else 1
            err.write(str(e.code))
    return {"code": code, "out": out.getvalue(), "err": err.getvalue()}

def build(sources=None, name="documents-as-received.pdf", task=T):
    r = call(M.cmd_merge_received, types.SimpleNamespace(task=task, out=name, sources=sources or SOURCES))
    r["printed"] = json.loads(r["out"].strip().splitlines()[-1]) if r["code"] == 0 and r["out"].strip() else None
    return r

def built():
    r = build()
    assert r["code"] == 0, r
    return r["printed"]["pack"]

def tree():
    out = []
    for d, _, files in os.walk(ATT):
        out += [os.path.relpath(os.path.join(d, f), ATT) for f in files]
    return sorted(out)

def submit(output, attach):
    """The real cmd_submit, Airtable swapped for an in-memory task (the letter-card harness)."""
    m = load_dispatch()
    AF = m.AF
    NOW = datetime.now(timezone.utc)
    m.STATE_DIR = tempfile.mkdtemp()
    os.environ.pop(m.RUN_QUEUE_ENV, None)
    agent = "recJ8J8idWE8d97tH"
    store = {AF["name"]: "Send the documents to Example Lettings", AF["description"]: "", AF["status"]: "Today",
             AF["notes"]: "", AF["teamMember"]: [agent], AF["sentForApprovalBy"]: [], AF["agentOutput"]: "",
             AF["approvalOutcome"]: None, AF["approvalFeedback"]: None, AF["approvedAt"]: None,
             AF["taskType"]: "Correspondence", AF["plainSummary"]: "", AF["feedbackHistory"]: ""}
    m.get_task = lambda i: {"id": i, "createdTime": (NOW - timedelta(days=2)).strftime("%Y-%m-%dT%H:%M:%S.000Z"),
                            "fields": dict(store)}
    def patch(i, f):
        store.update(f); return {}
    m.patch_task = patch
    m.query_records = lambda *a, **k: []
    m.upload_attachment = lambda tid, path: os.path.basename(path)
    m.supersede_attachments = lambda tid, names: []
    m.fetch_role_roster = lambda: {k: {"status": "Live", "dispatchable": True} for k in m.ROLE_AGENTS}
    m.history = lambda **kw: {"terms": ["email x"], "searched": ["tasks", "Gmail"], "entries": [], "notes": []}
    path = os.path.join(HOME, T + ".md"); open(path, "w").write(output)
    ns = types.SimpleNamespace(task=T, agent=agent, type="Correspondence", output_file=path, tier1=False, attach=attach,
                               plain_task="The letting agent asked for the three documents as they arrived.",
                               plain_approve="The robot sends the one pack to the letting agent.")
    r = call(m.cmd_submit, ns)
    r["status"] = m.sel(store[AF["status"]])
    return r

def rewrite_pack(path, mutate):
    """Edit a built pack in place with pypdf, as an agent could."""
    w = PdfWriter(clone_from=PdfReader(path))
    mutate(w, w.pages[len(w.pages) - 2])
    buf = io.BytesIO(); w.write(buf)
    open(path, "wb").write(buf.getvalue())
`;

// pypdf may live in the user's site-packages, found through HOME: keep that one path while HOME is a throwaway.
const USER_BASE = execFileSync('python3', ['-c', 'import site; print(site.getuserbase())'], { encoding: 'utf8' }).trim();

function py(body) {
  const home = mkdtempSync(join(tmpdir(), 'od-pack-home-'));
  const env = { ...process.env, HOME: home, PYTHONUSERBASE: USER_BASE, SIGNIN_SKIP_WALK: '1' };
  delete env.SEND_EMAIL_ATTACH_DIR;
  delete env.AGENT_DISPATCH_DIR;
  const out = execFileSync('python3', ['-c', PRE + body], { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], env });
  return JSON.parse(out.trim().split('\n').pop());
}

const PLACEHOLDER = /still carries a placeholder \('\[approx\.\]'\)/;
const REBUILD = /is under the packs folder but is not a pack as received: .*Rebuild it with `python3 scripts\/agent-dispatch\.py merge-received/;

describe('finding 1545: merge-received is the only maker of a pack', () => {
  it('a built pack carrying "[approx.]" passes the placeholder check and goes to Kevin', () => {
    const r = py(`
pack = built()
print(json.dumps({"pack": pack, "post": submit(post(pack), [pack]), "email": check(email(pack)),
                  "emailSubmit": submit(email(pack), [pack])}))`);
    expect(r.pack).toMatch(/\/knowledge-os\/attachments\/inbound\/_packs\/recMERGEDPACK0001\/documents-as-received\.pdf$/);
    expect(r.post.code).toBe(0);
    expect(r.post.status).toBe('Approval');
    expect(r.email.ok).toBe(true);
    expect(r.emailSubmit.code).toBe(0);
    expect(r.emailSubmit.status).toBe('Approval');
  });

  it('copies the pages unchanged and in order, writes only the pack and its sidecar, and prints the ATTACH line', () => {
    const r = py(`
before = tree()
res = build()
pack = res["printed"]["pack"]
meta = json.load(open(pack + ".pack.json"))
reader = PdfReader(pack)
print(json.dumps({"res": res, "added": sorted(set(tree()) - set(before)), "meta": meta,
                  "texts": [p.extract_text() for p in reader.pages], "sha": aef.file_sha256(pack),
                  "srcSha": [aef.file_sha256(s) for s in SOURCES], "real": [os.path.realpath(s) for s in SOURCES],
                  "leftovers": [f for f in tree() if f.endswith(".tmp")]}))`);
    expect(r.res.code).toBe(0);
    expect(r.res.printed.attachLine).toBe(`ATTACH: ${r.res.printed.pack}`);
    expect(r.added).toEqual(['inbound/_packs/recMERGEDPACK0001/documents-as-received.pdf',
      'inbound/_packs/recMERGEDPACK0001/documents-as-received.pdf.pack.json']);
    expect(r.leftovers).toEqual([]);
    expect(r.texts).toEqual(['Schedule page one for an example policy.', 'Schedule page two, the cover limits.',
      'Rebuild cost [approx.] 250,000 GBP.', '']);
    expect(r.meta.sha256).toBe(r.sha);
    expect(r.meta.pages).toBe(4);
    expect(r.meta.sources.map((s) => s.path)).toEqual(r.real);
    expect(r.meta.sources.map((s) => s.sha256)).toEqual(r.srcSha);
    expect(r.meta.sources.map((s) => s.pages)).toEqual([2, 1, 1]);
    expect(r.meta.builtAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  });

  it('CONTROL: a single file of ours carrying "[approx.]" is still refused', () => {
    const r = py(`
ours = make_pdf(os.path.join(OURS, "our-letter.pdf"), [("text", "Rebuild cost [approx.] 250,000 GBP.", A4)])
print(json.dumps(check(post(ours))))`);
    expect(r.refused).toMatch(PLACEHOLDER);
  });

  it('CONTROL: a single file as received carrying "[approx.]" still passes', () => {
    const r = py(`print(json.dumps(check(post(S2))))`);
    expect(r.ok).toBe(true);
  });
});

describe('finding 1545: a file under _packs that is not a sound pack is not as received', () => {
  const cases = [
    ['a PDF copied there by hand, with no sidecar', `
p = os.path.join(PACKS, T, "hand.pdf"); os.makedirs(os.path.dirname(p), exist_ok=True)
shutil.copy(S2, p)`, /merge-received did not build it/],
    ['a pack edited after it was built', `
p = built()
open(p, "ab").write(b"\\n% one more line\\n")`, /it changed after merge-received built it/],
    ['a pack whose source changed', `
p = built()
make_pdf(S1, [("text", "Schedule page one, changed.", A4), ("text", "Schedule page two, the cover limits.", A4)])`,
    /a source it was built from has changed \(insurer-schedule\.pdf\)/],
    ['a pack whose source was deleted', `
p = built()
os.remove(S3)`, /a source it was built from is gone \(signed-scan\.pdf\)/],
    ['a sidecar naming a source outside the inbound folder', `
p = built()
mine = make_pdf(os.path.join(OURS, "mine.pdf"), [("text", "Our own words.", A4)])
meta = json.load(open(p + ".pack.json"))
meta["sources"][0] = {"path": mine, "sha256": aef.file_sha256(mine), "pages": 1}
json.dump(meta, open(p + ".pack.json", "w"))`, /a source it names is not a document as received \(mine\.pdf\)/],
    ['a sidecar naming another pack as its source', `
p = built()
q = build(name="second.pdf")["printed"]["pack"]
meta = json.load(open(p + ".pack.json"))
meta["sources"][0] = {"path": q, "sha256": aef.file_sha256(q), "pages": 4}
json.dump(meta, open(p + ".pack.json", "w"))`, /a source it names is not a document as received \(second\.pdf\)/],
    ['a sidecar that is not in the shape merge-received writes', `
p = built()
open(p + ".pack.json", "w").write("[1, 2, 3]")`, /not in the shape merge-received writes/],
  ];
  for (const [label, setup, why] of cases) {
    it(`${label}: refused for its placeholder, with the rebuild named`, () => {
      const r = py(`${setup}
print(json.dumps({"received": aef.as_received(p), "check": check(post(p))}))`);
      expect(r.received).toBe(false);
      expect(r.check.refused).toMatch(PLACEHOLDER);
      expect(r.check.refused).toMatch(REBUILD);
      expect(r.check.refused).toMatch(why);
    });
  }

  // The attack on PR 1078 (2 Dec 2026), shapes B1a to B1d: each needed an agent-made pack. Under this design an
  // agent can only edit a built pack, and every edit changes its sha256.
  const edits = [
    ['B1a a white box over a text page', `
def m(w, page):
    cs = DecodedStreamObject(); cs.set_data(b"q 1 1 1 rg 60 690 400 30 re f Q")
    page[NameObject("/Contents")] = ArrayObject([page["/Contents"], w._add_object(cs)])`],
    ['B1b an annotation carrying words', `
def m(w, page):
    a = DictionaryObject({NameObject("/Type"): NameObject("/Annot"), NameObject("/Subtype"): NameObject("/FreeText"),
                          NameObject("/Rect"): RectangleObject([60, 600, 400, 640]),
                          NameObject("/Contents"): TextStringObject("Rebuild cost 950,000 GBP")})
    page[NameObject("/Annots")] = ArrayObject([w._add_object(a)])`],
    ['B1c a CropBox that hides the page', `
def m(w, page):
    page[NameObject("/CropBox")] = RectangleObject([0, 0, 10, 10])`],
    ['B1d a swapped scan image', `
def m(w, page):
    nxt = w.pages[len(w.pages) - 1]
    img = nxt["/Resources"]["/XObject"]["/Im1"].get_object()
    img.set_data(bytes([255, 255, 255, 255]))`],
  ];
  for (const [label, mutate] of edits) {
    it(`${label}, made to a built pack, is caught by its sha256`, () => {
      const r = py(`${mutate}
p = built()
rewrite_pack(p, m)
print(json.dumps({"received": aef.as_received(p), "check": check(post(p))}))`);
      expect(r.received).toBe(false);
      expect(r.check.refused).toMatch(/it changed after merge-received built it/);
    });
  }
});

describe('finding 1545: merge-received refuses what is not as received, and writes nothing', () => {
  const cases = [
    ['a source outside the inbound folder', `
mine = make_pdf(os.path.join(OURS, "mine.pdf"), [("text", "Our own [approx.] words.", A4)])
r = build([S1, mine])`, /is not under .* once its links and '\.\.' are followed/],
    ['a link inside the inbound folder that points out', `
mine = make_pdf(os.path.join(OURS, "mine.pdf"), [("text", "Our own [approx.] words.", A4)])
link = os.path.join(INB, "link.pdf"); os.symlink(mine, link)
r = build([S1, link])`, /is not under .* once its links and '\.\.' are followed/],
    ['a path that climbs out with ..', `
mine = make_pdf(os.path.join(OURS, "mine.pdf"), [("text", "Our own [approx.] words.", A4)])
r = build([S1, os.path.join(INB, "..", "..", "ours", "mine.pdf")])`, /is not under .* once its links and '\.\.' are followed/],
    ['a source that is not a PDF', `
img = os.path.join(INB, "photo.jpg"); open(img, "wb").write(b"\\xff\\xd8 not really a picture")
r = build([S1, img])`, /photo\.jpg is not a PDF\. .*convert nothing by hand, and raise it/],
    ['the same source twice', `
r = build([S1, S2, S2])`, /valuation\.pdf is named twice/],
    ['the same source twice under another spelling', `
r = build([S2, os.path.join(INB, ".", "valuation.pdf")])`, /valuation\.pdf is named twice/],
    ['a source under the packs folder', `
first = built()
r = build([S1, first], name="again.pdf")`, /is under the packs folder: a pack is never a source/],
    ['a name with a folder in it', `
r = build(name="../escape.pdf")`, /--out must be a file name/],
    ['a name that does not end .pdf', `
r = build(name="pack.txt")`, /--out must be a file name/],
    ['a task that is not a record id', `
r = build(task="../../ours")`, /--task must be a task record id/],
    ['a name ending in a line break', `
r = build(name="x.pdf\\n")`, /--out must be a file name/],
    ['a source with filled form fields a pack would not carry', `
w = PdfWriter(); page = w.add_blank_page(*A4)
field = DictionaryObject({NameObject("/Type"): NameObject("/Annot"), NameObject("/Subtype"): NameObject("/Widget"),
                          NameObject("/FT"): NameObject("/Tx"), NameObject("/T"): TextStringObject("amount"),
                          NameObject("/V"): TextStringObject("1,250.00"), NameObject("/Rect"): RectangleObject([60, 500, 300, 520])})
fref = w._add_object(field)
page[NameObject("/Annots")] = ArrayObject([fref])
w._root_object[NameObject("/AcroForm")] = DictionaryObject({NameObject("/Fields"): ArrayObject([fref]),
                                                            NameObject("/NeedAppearances"): BooleanObject(True)})
form = os.path.join(INB, "filled-form.pdf"); w.write(open(form, "wb"))
r = build([S1, form])`, /filled-form\.pdf has fillable form fields that a merged pack would not carry.*Attach it as its own file, or raise it/],
    ['a signed source, and says why in plain words', `
w = PdfWriter(); page = w.add_blank_page(*A4)
sig = DictionaryObject({NameObject("/Type"): NameObject("/Annot"), NameObject("/Subtype"): NameObject("/Widget"),
                        NameObject("/FT"): NameObject("/Sig"), NameObject("/T"): TextStringObject("Signature1"),
                        NameObject("/Rect"): RectangleObject([60, 100, 160, 120])})
sref = w._add_object(sig)
page[NameObject("/Annots")] = ArrayObject([sref])
w._root_object[NameObject("/AcroForm")] = DictionaryObject({NameObject("/Fields"): ArrayObject([sref])})
signed = os.path.join(INB, "signed.pdf"); w.write(open(signed, "wb"))
r = build([S1, signed])`, /signed\.pdf is signed\. A merged pack would keep the visible mark, but the digital signature would stop verifying, so it is not sent inside a pack\. Send it as the email's own ATTACH \(one email, one file\), or raise it/],
    ['a name a pack already has (a card may name it)', `
first = built()
first_sha = aef.file_sha256(first)
r = build(sources=[S1])
assert aef.file_sha256(first) == first_sha`, /already exists, and a card may already name it\. Choose a new name/],
  ];
  for (const [label, setup, why] of cases) {
    it(`refuses ${label}`, () => {
      // The listing is taken just before the build, after the fixtures exist.
      const r = py(`${setup.replace('r = build(', 'before = tree()\nr = build(')}
print(json.dumps({"r": r, "added": sorted(set(tree()) - set(before))}))`);
      expect(r.r.code).toBe(1);
      expect(r.r.err).toMatch(why);
      expect(r.added).toEqual([]);
    });
  }

  it('refuses a packs folder reached through a link, and writes nothing there', () => {
    const r = py(`
os.makedirs(os.path.join(HOME, "elsewhere"))
os.makedirs(INBOUND, exist_ok=True)
os.symlink(os.path.join(HOME, "elsewhere"), PACKS)
r = build()
print(json.dumps({"r": r, "elsewhere": os.listdir(os.path.join(HOME, "elsewhere"))}))`);
    expect(r.r.code).toBe(1);
    expect(r.r.err).toMatch(/is reached through a link/);
    expect(r.elsewhere).toEqual([]);
  });
});

describe('the card carries the file the email names (attack on PR 1078, shape B2e)', () => {
  it('another file of the same name, carrying a placeholder, cannot go on the card beside a clean ATTACH', () => {
    const r = py(`
pack = built()
os.makedirs(os.path.join(OURS, "other"))
impostor = make_pdf(os.path.join(OURS, "other", "documents-as-received.pdf"), [("text", "Invented figure [approx.] 999,999 GBP.", A4)])
print(json.dumps(submit(email(pack), [impostor])))`);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/the file attached as 'documents-as-received\.pdf' is not the file the email's ATTACH line names/);
    expect(r.status).toBe('Today');
  });

  // Round 2 of the attack: the email reader accepts the header in other spellings, so the check takes the path
  // from that reader, never from a pattern of its own.
  for (const header of ['Attach:', 'attach:', '  ATTACH :']) {
    it(`the same holds when the header is written ${JSON.stringify(header)}`, () => {
      const r = py(`
pack = built()
os.makedirs(os.path.join(OURS, "other"))
impostor = make_pdf(os.path.join(OURS, "other", "documents-as-received.pdf"), [("text", "Invented figure [approx.] 999,999 GBP.", A4)])
out = email(pack).replace("\\nATTACH:", "\\n" + ${JSON.stringify(header)})
print(json.dumps({"bad": submit(out, [impostor]), "good": submit(out, [pack])}))`);
      expect(r.bad.code).toBe(1);
      expect(r.bad.err).toMatch(/is not the file the email's ATTACH line names/);
      expect(r.good.code).toBe(0);                 // CONTROL: the ATTACH file itself goes on the card
      expect(r.good.status).toBe('Approval');
    });
  }

  it('two different files with one name: the refusal says the way through', () => {
    const r = py(`
d1 = make_pdf(os.path.join(INB, "document.pdf"), [("text", "First sender document.", A4)])
os.makedirs(os.path.join(INBOUND, "18c0ffee00000002"))
d2 = make_pdf(os.path.join(INBOUND, "18c0ffee00000002", "document.pdf"), [("text", "Second sender document.", A4)])
print(json.dumps(submit(email(d1), [d1, d2])))`);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/Put only the ATTACH file on the card under that name .*copy it to a different name first/);
  });

  it('an --attach naming a missing file with the ATTACH name is refused plainly, with nothing written', () => {
    const r = py(`
pack = built()
print(json.dumps(submit(email(pack), [os.path.join(OURS, "gone", "documents-as-received.pdf")])))`);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/names no file here, and it has the name of the email's ATTACH file/);
    expect(r.err).not.toMatch(/Traceback/);
    expect(r.status).toBe('Today');
  });

  // Round 3 of the attack: the email reader kept the LAST of two ATTACH lines and document_action_problem
  // read the FIRST with its own pattern, so an impostor under the first name passed both checks.
  it('two ATTACH lines with an impostor under the first name are refused at submit', () => {
    const r = py(`
pack = built()
os.makedirs(os.path.join(OURS, "other"))
impostor = make_pdf(os.path.join(OURS, "other", "documents-as-received.pdf"), [("text", "Invented figure [approx.] 999,999 GBP.", A4)])
second = make_pdf(os.path.join(OURS, "second.pdf"), [("text", "Another clean file.", A4)])
out = email(pack).replace("\\nATTACH: " + pack, "\\nATTACH: " + pack + "\\nATTACH: " + second)
assert out.count("ATTACH:") == 2
print(json.dumps(submit(out, [impostor])))`);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/an email carries one ATTACH line; this one has two/);
    expect(r.status).toBe('Today');
  });

  it('two identical ATTACH lines are refused too (one rule, no special case)', () => {
    const r = py(`
pack = built()
out = email(pack).replace("\\nATTACH: " + pack, "\\nATTACH: " + pack + "\\nATTACH: " + pack)
print(json.dumps(submit(out, [pack])))`);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/an email carries one ATTACH line; this one has two/);
  });

  it('document_action_problem sees the ATTACH file when the header is written "Attach:"', () => {
    const r = py(`
pack = built()
out = email(pack).replace("\\nATTACH:", "\\nAttach:")
print(json.dumps({"direct": M.document_action_problem(out, "Correspondence", "", set()),
                  "control": M.document_action_problem(email(pack), "Correspondence", "", set()),
                  "submit": submit(out, [])}))`);
    expect(r.direct).toMatch(/the email's ATTACH header names 'documents-as-received\.pdf' but that file is not on the task/);
    expect(r.control).toBe(r.direct);
    expect(r.submit.code).toBe(1);
    expect(r.submit.err).toMatch(/ATTACH header names 'documents-as-received\.pdf'/);
  });

  it('CONTROL: a single ATTACH card passes as before', () => {
    const r = py(`
pack = built()
print(json.dumps(submit(email(pack), [pack])))`);
    expect(r.code).toBe(0);
    expect(r.status).toBe('Approval');
  });
});
