import { describe, it, expect } from 'vitest';
import { execFileSync } from 'child_process';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';

// FINDING 20261202-agent-dispatch-1545: a merged pack of documents as received.
//
// The submit gate refuses a card's file that carries placeholder text such as "[approx.]", and lets past a
// single file as received (under the inbound attachments folder). An approved reply needed ONE PDF joining
// several documents exactly as they arrived, one of which carries "[approx.]" in its sender's own words, so
// the pack could never be attached. `submit --merged-from <source>` now lets the pack past the placeholder
// check ONLY when code proves every source is as received and the pack's pages are exactly the sources'
// pages in order. No declaration is trusted, and every other check still runs.
//
// Drives the real validate_submission_any, merged_pack_problem, cmd_submit and cmd_merge_received. The PDFs
// are built in the test with pypdf. Every name, address and figure is invented.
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
import importlib.util, json, os, io, sys, types, tempfile, contextlib, urllib.request
from datetime import datetime, timedelta, timezone
def boom(*a, **k): raise RuntimeError("network call in a test")
urllib.request.urlopen = boom
sys.path.insert(0, ${JSON.stringify(SCRIPTS)})
fspec = importlib.util.spec_from_file_location('agent_email_format', ${JSON.stringify(FORMAT)})
aef = importlib.util.module_from_spec(fspec); sys.modules['agent_email_format'] = aef; fspec.loader.exec_module(aef)
from pypdf import PdfWriter, PdfReader
from pypdf.generic import NameObject, DictionaryObject, DecodedStreamObject, NumberObject

TMP = tempfile.mkdtemp()
ATT = os.path.join(TMP, "attachments")
INB = os.path.join(ATT, "inbound", "18c0ffee00000001")
OURS = os.path.join(ATT, "ours")
for d in (INB, OURS):
    os.makedirs(d)
os.environ["SEND_EMAIL_ATTACH_DIR"] = ATT
aef.INBOUND_ATTACHMENTS = os.path.join(ATT, "inbound")
T = "recMERGEDPACK0001"

def make_pdf(path, pages):
    """pages: ("text", words, size) | ("scan" or "badscan", image bytes, size[, drawing]) | ("odd", b"", size)."""
    w = PdfWriter()
    for kind, val, size, *rest in pages:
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
            img.update({NameObject("/Type"): NameObject("/XObject"),
                        NameObject("/Subtype"): NameObject("/PS" if kind == "odd" else "/Image"),
                        NameObject("/Width"): NumberObject(2), NameObject("/Height"): NumberObject(2),
                        NameObject("/ColorSpace"): NameObject("/DeviceGray"), NameObject("/BitsPerComponent"): NumberObject(8)})
            if kind == "badscan":       # stored bytes that do not decode: pypdf reads them as b""
                img[NameObject("/Filter")] = NameObject("/FlateDecode")
            res[NameObject("/XObject")] = DictionaryObject({NameObject("/Im1"): w._add_object(img)})
            data = rest[0].encode() if rest else b"q 100 0 0 100 50 50 cm /Im1 Do Q"
        page[NameObject("/Resources")] = res
        cs = DecodedStreamObject()
        cs.set_data(data)
        page[NameObject("/Contents")] = w._add_object(cs)
    with open(path, "wb") as fh:
        w.write(fh)
    return path

def merge(path, parts):
    """parts: [(pdf path, page index), ...] joined in that order with pypdf."""
    w = PdfWriter()
    for src, i in parts:
        w.add_page(PdfReader(src).pages[i])
    with open(path, "wb") as fh:
        w.write(fh)
    return path

A4 = (595, 842)
S1 = make_pdf(os.path.join(INB, "insurer-schedule.pdf"), [("text", "Schedule page one for an example policy.", A4),
                                                           ("text", "Schedule page two, the cover limits.", A4)])
S2 = make_pdf(os.path.join(INB, "valuation.pdf"), [("text", "Rebuild cost [approx.] 250,000 GBP.", A4)])
S3 = make_pdf(os.path.join(INB, "signed-scan.pdf"), [("scan", bytes([0, 255, 128, 16]), A4)])
SOURCES = [S1, S2, S3]
ALL = [(S1, 0), (S1, 1), (S2, 0), (S3, 0)]
PACK = merge(os.path.join(OURS, "documents-as-received.pdf"), ALL)

TRACK = "TRACK RECORD: none found (searched tasks + Gmail for email lettings@example-agent.test)\\n\\n"
def post(doc):
    return ("POST:\\nExample Lettings Ltd\\n1 Example Street\\nExampletown\\nEX1 1AA\\nUnited Kingdom\\n"
            f"DOCUMENT: {doc}\\n---\\nThe three documents, joined as they arrived.\\n\\n" + TRACK
            + "**Carrying this out will involve:** posting this one pack to Example Lettings Ltd.")
def email(doc):
    return (f"TO: lettings@example-agent.test\\nFROM: {aef.PERSONAL_SENDER}\\nSUBJECT: The documents you asked for\\n"
            f"ATTACH: {doc}\\n---\\nHello,\\n\\nThe three documents are attached, joined as they arrived.\\n\\nKind regards\\nKevin")

def check(output, merged_from=None):
    """What the submit gate's file checks say: {"ok": mergedPack} or {"refused": why}."""
    try:
        kw = {"merged_from": merged_from} if merged_from is not None else {}
        parsed = aef.validate_submission_any(output, task_id=T, **kw)
        return {"ok": parsed.get("mergedPack")}
    except aef.EmailFormatError as e:
        return {"refused": str(e)}

def load_dispatch():
    spec = importlib.util.spec_from_file_location('d', ${JSON.stringify(DISPATCH)})
    m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
    return m

def call(fn, ns):
    out, err, code = io.StringIO(), io.StringIO(), 0
    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
        try:
            fn(ns)
        except SystemExit as e:
            code = e.code if isinstance(e.code, int) else 1
            err.write(str(e.code))
    return {"code": code, "out": out.getvalue(), "err": err.getvalue()}

def submit(output, attach, merged_from=None, task_type="Correspondence", pre_attach=None):
    """The real cmd_submit, Airtable swapped for an in-memory task (the letter-card harness)."""
    m = load_dispatch()
    AF = m.AF
    NOW = datetime.now(timezone.utc)
    m.STATE_DIR = tempfile.mkdtemp()
    os.environ.pop(m.RUN_QUEUE_ENV, None)
    agent = "recJ8J8idWE8d97tH"
    store = {AF["name"]: "Post the documents to Example Lettings", AF["description"]: "", AF["status"]: "Today",
             AF["notes"]: "", AF["teamMember"]: [agent], AF["sentForApprovalBy"]: [], AF["agentOutput"]: "",
             AF["approvalOutcome"]: None, AF["approvalFeedback"]: None, AF["approvedAt"]: None,
             AF["taskType"]: task_type, AF["plainSummary"]: "", AF["feedbackHistory"]: ""}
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
    path = os.path.join(TMP, T + ".md"); open(path, "w").write(output)
    ns = types.SimpleNamespace(task=T, agent=agent, type=task_type, output_file=path, tier1=False, attach=attach,
                               plain_task="The letting agent asked for the three documents as they arrived.",
                               plain_approve="The robot posts the one pack to the letting agent.")
    if merged_from is not None:
        ns.merged_from = merged_from
    if pre_attach:                 # a separate \`attach\` earlier in the round (the real cmd_attach)
        pre = call(m.cmd_attach, types.SimpleNamespace(task=T, file=pre_attach, purpose="the pack for the reply"))
        assert pre["code"] == 0, pre
    r = call(m.cmd_submit, ns)
    r["status"] = m.sel(store[AF["status"]])
    r["notes"] = store[AF["notes"]]
    return r
`;

function py(body) {
  const out = execFileSync('python3', ['-c', PRE + body],
    { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, SIGNIN_SKIP_WALK: '1' } });
  return JSON.parse(out.trim().split('\n').pop());
}

describe('finding 1545: a pack proved to be documents as received', () => {
  it('a proved pack carrying "[approx.]" goes to Kevin, and its ATTACHED line says it was proved', () => {
    const r = py(`print(json.dumps(submit(post(PACK), [PACK], merged_from=SOURCES)))`);
    expect(r.err).toBe('');
    expect(r.code).toBe(0);
    expect(r.status).toBe('Approval');
    const line = r.notes.split('\n').find((l) => l.includes('ATTACHED: documents-as-received.pdf'));
    expect(line).toMatch(/proved page for page a merge of 3 files as received/);
    expect(r.notes).not.toMatch(/\[approx\.\]/);        // no file contents in Notes
  });

  it('an email card whose pack went on the card by an earlier attach gets one MERGED PACK line', () => {
    const r = py(`print(json.dumps(submit(TRACK + email(PACK) + "\\n\\n**Carrying this out will involve:** sending this one email to lettings@example-agent.test.", None, merged_from=SOURCES, pre_attach=[PACK])))`);
    expect(r.err).not.toMatch(/ERROR/);
    expect(r.code).toBe(0);
    const lines = r.notes.split('\n').filter((l) => l.includes('MERGED PACK (round 1)'));
    expect(lines).toEqual([expect.stringMatching(/documents-as-received\.pdf proved page for page a merge of 3 files as received$/)]);
  });

  it('the same proof lets an email\'s ATTACH pack past the placeholder check', () => {
    const r = py(`print(json.dumps(check(email(PACK), SOURCES)))`);
    expect(r.refused).toBeUndefined();
    expect(r.ok).toEqual({ file: 'documents-as-received.pdf', sources: 3 });
  });

  it('CONTROL: the same pack with no --merged-from is judged as today and refused for "[approx.]"', () => {
    const r = py(`print(json.dumps({"check": check(post(PACK)), "submit": submit(post(PACK), [PACK])}))`);
    expect(r.check.refused).toMatch(/still carries a placeholder \('\[approx\.\]'\)/);
    expect(r.submit.code).toBe(1);
    expect(r.submit.status).toBe('Today');
  });

  it('CONTROL: a single file of ours carrying "[approx.]" is still refused', () => {
    const r = py(`
ours = make_pdf(os.path.join(OURS, "our-letter.pdf"), [("text", "Rebuild cost [approx.] 250,000 GBP.", A4)])
print(json.dumps(check(email(ours))))`);
    expect(r.refused).toMatch(/still carries a placeholder/);
  });

  it('refuses an extra page', () => {
    const r = py(`
p = merge(os.path.join(OURS, "extra.pdf"), ALL + [(S1, 0)])
print(json.dumps(check(post(p), SOURCES)))`);
    expect(r.refused).toMatch(/the pack has 5 pages and the 3 sources have 4 between them/);
  });

  it('refuses a missing page', () => {
    const r = py(`
p = merge(os.path.join(OURS, "missing.pdf"), ALL[:3])
print(json.dumps(check(post(p), SOURCES)))`);
    expect(r.refused).toMatch(/the pack has 3 pages and the 3 sources have 4 between them/);
  });

  it('refuses reordered pages, naming the page', () => {
    const r = py(`
p = merge(os.path.join(OURS, "reordered.pdf"), [ALL[1], ALL[0], ALL[2], ALL[3]])
print(json.dumps(check(post(p), SOURCES)))`);
    expect(r.refused).toMatch(/page 1 of the pack \(page 1 of insurer-schedule\.pdf\) does not carry the same text/);
  });

  it('refuses sources named in another order than the pack', () => {
    const r = py(`print(json.dumps(check(post(PACK), [S2, S1, S3])))`);
    expect(r.refused).toMatch(/page 1 of the pack \(page 1 of valuation\.pdf\)/);
  });

  it('refuses a page whose text was changed', () => {
    const r = py(`
fake = make_pdf(os.path.join(TMP, "fake.pdf"), [("text", "Rebuild cost [approx.] 950,000 GBP.", A4)])
p = merge(os.path.join(OURS, "changed.pdf"), [ALL[0], ALL[1], (fake, 0), ALL[3]])
print(json.dumps(check(post(p), SOURCES)))`);
    expect(r.refused).toMatch(/page 3 of the pack \(page 1 of valuation\.pdf\) does not carry the same text/);
  });

  it('refuses a page of another size', () => {
    const r = py(`
big = make_pdf(os.path.join(TMP, "big.pdf"), [("text", "Rebuild cost [approx.] 250,000 GBP.", (612, 1008))])
p = merge(os.path.join(OURS, "size.pdf"), [ALL[0], ALL[1], (big, 0), ALL[3]])
print(json.dumps(check(post(p), SOURCES)))`);
    expect(r.refused).toMatch(/page 3 of the pack .* is a different size or turn/);
  });

  it('refuses a source that is not as received', () => {
    const r = py(`
mine = make_pdf(os.path.join(OURS, "valuation.pdf"), [("text", "Rebuild cost [approx.] 250,000 GBP.", A4)])
p = merge(os.path.join(OURS, "notreceived.pdf"), [ALL[0], ALL[1], (mine, 0), ALL[3]])
print(json.dumps(check(post(p), [S1, mine, S3])))`);
    expect(r.refused).toMatch(/--merged-from valuation\.pdf is not as received/);
  });

  it('refuses a source that is not a PDF, saying to convert nothing by hand', () => {
    const r = py(`
img = os.path.join(INB, "photo.jpg"); open(img, "wb").write(b"\\xff\\xd8 not really a picture")
print(json.dumps(check(post(PACK), [S1, S2, img])))`);
    expect(r.refused).toMatch(/photo\.jpg is not a PDF.*convert nothing by hand, and raise it/);
  });

  it('a scanned page is proved by its bytes: another image refuses', () => {
    const r = py(`
other = make_pdf(os.path.join(TMP, "other-scan.pdf"), [("scan", bytes([0, 255, 128, 17]), A4)])
p = merge(os.path.join(OURS, "scan-image.pdf"), ALL[:3] + [(other, 0)])
print(json.dumps(check(post(p), SOURCES)))`);
    expect(r.refused).toMatch(/page 4 of the pack \(page 1 of signed-scan\.pdf\) has no text to compare and its drawing or images differ/);
  });

  it('a scanned page is proved by its bytes: the same image drawn differently refuses', () => {
    const r = py(`
other = make_pdf(os.path.join(TMP, "moved-scan.pdf"), [("scan", bytes([0, 255, 128, 16]), A4, "q 10 0 0 10 50 50 cm /Im1 Do Q")])
p = merge(os.path.join(OURS, "scan-drawing.pdf"), ALL[:3] + [(other, 0)])
print(json.dumps(check(post(p), SOURCES)))`);
    expect(r.refused).toMatch(/page 4 of the pack .* drawing or images differ/);
  });

  it('a scanned page is proved by its STORED bytes: two different damaged images never match', () => {
    const r = py(`
a = make_pdf(os.path.join(INB, "damaged-a.pdf"), [("badscan", b"not zlib, version a", A4)])
b = make_pdf(os.path.join(TMP, "damaged-b.pdf"), [("badscan", b"not zlib, version b", A4)])
p = merge(os.path.join(OURS, "damaged-pack.pdf"), [(b, 0)])
print(json.dumps(check(post(p), [a])))`);
    expect(r.refused).toMatch(/page 1 of the pack \(page 1 of damaged-a\.pdf\) has no text to compare/);
  });

  it('a scanned page whose drawing cannot be read is refused, never passed, even when both sides match', () => {
    const r = py(`
odd = make_pdf(os.path.join(INB, "odd.pdf"), [("odd", b"", A4)])
p = merge(os.path.join(OURS, "odd-pack.pdf"), [(odd, 0)])
print(json.dumps(check(post(p), [odd])))`);
    expect(r.refused).toMatch(/page 1 of the pack \(page 1 of odd\.pdf\) could not be proved the same/);
  });

  it('--merged-from on a card whose file is already as received proves nothing and is refused', () => {
    const r = py(`print(json.dumps(check(post(S2), [S2])))`);
    expect(r.refused).toMatch(/--merged-from was given but the card's file \(valuation\.pdf\) was not proved as a pack/);
  });

  it('every other check still runs on a proved pack: an email ATTACH outside the sendable folders is refused', () => {
    const r = py(`
elsewhere = os.path.join(TMP, "documents-as-received.pdf")
merge(elsewhere, ALL)
print(json.dumps(check(email(elsewhere), SOURCES)))`);
    expect(r.refused).toMatch(/ATTACH is outside the attachments directory/);
  });

  it('every other check still runs on a proved pack: a letter with an em dash is refused', () => {
    const r = py(`
dash = make_pdf(os.path.join(INB, "dash.pdf"), [("text", "Cover note \\u2014 as sent.", A4)])
p = merge(os.path.join(OURS, "dash-pack.pdf"), [(dash, 0)])
print(json.dumps(check(post(p), [dash])))`);
    expect(r.refused).toMatch(/em dash/);
  });

  it('--merged-from on a card that is not Correspondence is refused', () => {
    const r = py(`print(json.dumps(submit(post(PACK), [PACK], merged_from=SOURCES, task_type="Drafting")))`);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/--merged-from proves the file .* only a Correspondence card carries one/);
  });
});

describe('finding 1545: merge-received builds the pack and prints the flags', () => {
  it('joins the sources in order, writes only the pack, and the pack proves at submit', () => {
    const r = py(`
m = load_dispatch()
out = os.path.join(OURS, "built.pdf")
before = sorted(os.listdir(INB))
res = call(m.cmd_merge_received, types.SimpleNamespace(out=out, sources=SOURCES))
printed = json.loads(res["out"].strip().splitlines()[-1])
print(json.dumps({"res": res, "printed": printed, "same": sorted(os.listdir(INB)) == before,
                  "check": check(post(out), SOURCES)}))`);
    expect(r.res.code).toBe(0);
    expect(r.printed.sources).toBe(3);
    expect(r.printed.flags.match(/--merged-from /g).length).toBe(3);
    expect(r.printed.flags.indexOf('insurer-schedule.pdf')).toBeLessThan(r.printed.flags.indexOf('signed-scan.pdf'));
    expect(r.same).toBe(true);
    expect(r.check.ok).toEqual({ file: 'built.pdf', sources: 3 });
  });

  it('refuses to write the pack into the inbound folder, where it would pass as received unproved', () => {
    const r = py(`
m = load_dispatch()
out = os.path.join(INB, "built.pdf")
res = call(m.cmd_merge_received, types.SimpleNamespace(out=out, sources=SOURCES))
print(json.dumps({"res": res, "exists": os.path.exists(out)}))`);
    expect(r.res.code).toBe(1);
    expect(r.res.err).toMatch(/refusing to write the pack under/);
    expect(r.exists).toBe(false);
  });

  it('refuses a source that is not as received, or not a PDF, and writes nothing', () => {
    const r = py(`
m = load_dispatch()
mine = make_pdf(os.path.join(OURS, "mine.pdf"), [("text", "Our own words.", A4)])
img = os.path.join(INB, "photo.jpg"); open(img, "wb").write(b"\\xff\\xd8 not really a picture")
a = call(m.cmd_merge_received, types.SimpleNamespace(out=os.path.join(OURS, "a.pdf"), sources=[S1, mine]))
b = call(m.cmd_merge_received, types.SimpleNamespace(out=os.path.join(OURS, "b.pdf"), sources=[S1, img]))
print(json.dumps({"a": a, "b": b, "wrote": [os.path.exists(os.path.join(OURS, n)) for n in ("a.pdf", "b.pdf")]}))`);
    expect(r.a.code).toBe(1);
    expect(r.a.err).toMatch(/is not a file under .* so it is not as received/);
    expect(r.b.code).toBe(1);
    expect(r.b.err).toMatch(/photo\.jpg is not a PDF/);
    expect(r.wrote).toEqual([false, false]);
  });
});
