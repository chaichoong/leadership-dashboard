import { describe, it, expect } from 'vitest';
import { execFileSync } from 'child_process';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SEND_LETTER = resolve(ROOT, 'scripts/send-letter.py');

// ─── THE LETTER POSTED MUST BE THE LETTER KEVIN APPROVED ──────────────────
//
// 1 Dec 2026, task recaEGcLRKO9V4qMB. Kevin approved a two-page letter on
// 24 Nov. Pingen refused its layout. On 26 Nov a one-page version was rebuilt
// under the SAME filename and sent under the 24 Nov approval with no new card.
// The body paragraphs were the same, but the date changed and the sender's name
// and return address were gone. Nothing compared the file being posted with the
// file on Kevin's card.
//
// These drive the real cmd_send with Pingen and Airtable stubbed and real PDFs
// written on the fly (invented words, no real person). The card's copy is
// served from a file:// URL, so the real download, hash and text extraction
// run. Back-tested against the old send-letter.py: every case below fails
// there, the refusals because the old code posts, the passes because the old
// ledger row carries no approvedCopy proof.

const DRIVER = `
import importlib.util, json, os, sys, types, contextlib, io, tempfile
SC = json.loads(sys.argv[1])
tmp = tempfile.mkdtemp()
os.environ["SEND_LETTER_DOC_DIR"] = tmp
spec = importlib.util.spec_from_file_location('s', ${JSON.stringify(SEND_LETTER)})
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)

def make_pdf(path, pages):
    """A text-only PDF. pages: list of pages, each a list of [x, y, text]."""
    objs = ["<< /Type /Catalog /Pages 2 0 R >>", None,
            "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"]
    kids = []
    for lines in pages:
        stream = "".join("BT /F1 11 Tf %d %d Td (%s) Tj ET\\n" % (x, y, t) for x, y, t in lines)
        objs.append("<< /Length %d >>\\nstream\\n%sendstream" % (len(stream), stream))
        content = len(objs)
        objs.append("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] "
                    "/Resources << /Font << /F1 3 0 R >> >> /Contents %d 0 R >>" % content)
        kids.append("%d 0 R" % len(objs))
    objs[1] = "<< /Type /Pages /Kids [%s] /Count %d >>" % (" ".join(kids), len(kids))
    out, offsets = "%PDF-1.4\\n", []
    for i, o in enumerate(objs, 1):
        offsets.append(len(out))
        out += "%d 0 obj\\n%s\\nendobj\\n" % (i, o)
    xref = len(out)
    out += "xref\\n0 %d\\n0000000000 65535 f \\n" % (len(objs) + 1)
    out += "".join("%010d 00000 n \\n" % off for off in offsets)
    out += "trailer\\n<< /Size %d /Root 1 0 R >>\\nstartxref\\n%d\\n%%%%EOF\\n" % (len(objs) + 1, xref)
    with open(path, "wb") as fh:
        fh.write(out.encode("latin-1"))

PARAS = SC["approvedParas"]
def one_page(paras, top=700):
    return [[[70, top - 16 * i, p] for i, p in enumerate(paras)]]
def two_pages(paras):
    half = len(paras) // 2
    return [[[70, 700 - 16 * i, p] for i, p in enumerate(paras[:half])],
            [[70, 760 - 16 * i, p] for i, p in enumerate(paras[half:])]]

card = os.path.join(tmp, "card-copy.pdf")
make_pdf(card, two_pages(PARAS))
posted = os.path.join(tmp, "letter-to-post.pdf")
if SC["posted"] == "same":
    with open(card, "rb") as a, open(posted, "wb") as b:
        b.write(a.read())
elif SC["posted"] == "relaid":
    make_pdf(posted, one_page(PARAS, top=640))
elif SC["posted"] == "oneword":
    make_pdf(posted, one_page([p.replace("fourteen", "forty") for p in PARAS], top=640))
elif SC["posted"] == "garbage":
    with open(posted, "wb") as fh:
        fh.write(b"%PDF-1.4 not really a pdf at all")

attachments = [] if SC.get("noCardCopy") else [{
    "id": "attFAKE", "filename": "letter-to-post.pdf", "url": "file://" + card,
    "size": os.path.getsize(card)}]
notes = SC.get("notes", "")
fields = {"fldEbs9cscRr8elcw": attachments, "fldr4Mvf2RzKvhZhi": SC.get("approvedAt", "2026-11-24T17:47:34.660Z"),
          m.AF["notes"]: notes}
# Airtable's clock on the card's files. Default: the file went on at submit,
# an hour before the approval. "absent" leaves the field out of the reply.
if SC.get("fileChanged", "2026-11-24T16:40:02.000Z") != "absent":
    fields["fldbYuq5cIEfqOvP5"] = SC.get("fileChanged", "2026-11-24T16:40:02.000Z")
if SC.get("stubExtraction"):
    m.letter_words = lambda path: (None, "its text could not be read (stubbed failure)")

calls = {"patched": False}
rows = []
def fake_pingen(method, path, token, body=None):
    if method == "PATCH" and path.endswith("/send"):
        calls["patched"] = True
        return {"data": {"attributes": {"status": "submitted"}}}
    return {"data": {"attributes": {"status": "processing" if calls["patched"] else "valid",
                                    "address": "x", "price_currency": "GBP", "price_value": "1.00"}}}
m.pingen = fake_pingen
m.pingen_token = lambda: "tok"
m.org_id = lambda: "org"
m.already_sent = lambda task: None
import hashlib
prep_sha = hashlib.sha256(open(posted, "rb").read()).hexdigest() if not SC.get("stalePrepare") else "0" * 64
m.last_prepared = lambda task: {"letter": "L1", "sha256": prep_sha}
m.load_approved = lambda task, require_approval=True: {
    "address": ["Invented Ltd", "1 Nowhere Road", "Faketown", "ZZ1 1ZZ"], "delivery": "cheap",
    "taskName": "Invented letter", "outcome": "Approved as-is",
    "document": posted, "fields": fields}
m.address_mismatch = lambda declared, parsed: ""
m.ledger_append = lambda row: rows.append(row)
m.get_task = lambda task: {"id": task, "fields": {m.AF["notes"]: notes}}
m.airtable = lambda method, url, body=None: {}

err = io.StringIO()
code = 0
try:
    with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(err):
        m.cmd_send(types.SimpleNamespace(task="recAAAAAAAAAAAAAA"))
except SystemExit as e:
    code = e.code if isinstance(e.code, int) else 1
    err.write(str(e.code))
row = rows[-1] if rows else {}
print(json.dumps({"exit": code, "posted": calls["patched"], "approvedCopy": row.get("approvedCopy"),
                  "message": err.getvalue()}))
`;

// Invented words, long enough to compare (MIN_COMPARE_WORDS is 20).
const PARAS = [
  'Dear Records Team',
  'Please send the fourteen monthly statements for the invented account.',
  'Send them by post to the address printed at the top of this page.',
  'If you need proof of identity please write and say what you need.',
  'Thank you for your help with this request.',
  'Yours faithfully',
];

function drive(scenario) {
  const sc = { approvedParas: PARAS, ...scenario };
  return JSON.parse(execFileSync('python3', ['-c', DRIVER, JSON.stringify(sc)], { encoding: 'utf8' }));
}

describe('send-letter: only the letter Kevin approved is posted', () => {
  it('posts the approved file, and the ledger says how that was proven', () => {
    const r = drive({ posted: 'same' });
    expect(r.exit, r.message).toBe(0);
    expect(r.posted).toBe(true);
    expect(r.approvedCopy).toMatch(/sha256 [0-9a-f]{12} matches the copy on the card/);
  });

  it('THE REGRESSION: a file with one changed word is refused and nothing is posted', () => {
    const r = drive({ posted: 'oneword' });
    expect(r.posted, 'a letter Kevin never read went to Pingen').toBe(false);
    expect(r.exit).not.toBe(0);
    expect(r.message).toMatch(/not the letter Kevin approved: its words differ/);
    expect(r.message).toMatch(/Submit the changed letter for approval/);
  });

  it('a re-laid-out file (two pages to one, moved down) with identical words posts', () => {
    const r = drive({ posted: 'relaid' });
    expect(r.exit, r.message).toBe(0);
    expect(r.posted).toBe(true);
    expect(r.approvedCopy).toMatch(/layout changed, words identical/);
  });

  it('a card with no copy of the file (no recorded fingerprint) is refused', () => {
    const r = drive({ posted: 'same', noCardCopy: true });
    expect(r.posted).toBe(false);
    expect(r.exit).not.toBe(0);
    expect(r.message).toMatch(/carries no copy of letter-to-post\.pdf/);
  });

  it('text extraction failure is refused, never posted on "could not tell"', () => {
    const stubbed = drive({ posted: 'relaid', stubExtraction: true });
    expect(stubbed.posted).toBe(false);
    expect(stubbed.message).toMatch(/could not be read \(stubbed failure\)/);
    // And the real reader, on a file that is not a readable PDF.
    const real = drive({ posted: 'garbage' });
    expect(real.posted).toBe(false);
    expect(real.message).toMatch(/differs from the approved copy, and/);
  });

  it('a copy re-attached to the card after the approval is not trusted', () => {
    // 17:47 UTC on 24 Nov is 17:47 London. Attached at 18:05, after he approved.
    const r = drive({ posted: 'same', notes: '[24 Nov 2026 18:05 — agent] ATTACHED: letter-to-post.pdf — newer copy' });
    expect(r.posted).toBe(false);
    expect(r.message).toMatch(/attached to the card at or after Kevin's approval/);
    // Control: the same stamp BEFORE the approval is the normal submit and posts.
    const ok = drive({ posted: 'same', notes: '[24 Nov 2026 16:40 — agent] ATTACHED: letter-to-post.pdf — with this submission (round 1)' });
    expect(ok.exit, ok.message).toBe(0);
  });

  it('a file swapped on the card after the approval is refused even when no note says so', () => {
    // The gap this closes: the notes are clean (nobody wrote ATTACHED), the
    // file on the card matches the one being posted, and Airtable's own clock
    // says the card's files changed 20 minutes after he approved (17:47:34).
    const r = drive({ posted: 'same', fileChanged: '2026-11-24T18:07:11.000Z' });
    expect(r.posted).toBe(false);
    expect(r.exit).not.toBe(0);
    expect(r.message).toMatch(/added or changed after Kevin's approval/);
    // Just past the grace for his own upload: still refused.
    const late = drive({ posted: 'same', fileChanged: '2026-11-24T17:47:46.000Z' });
    expect(late.posted).toBe(false);
    // Control, shaped on a real letter: files changed 2 minutes 21 seconds
    // before the approval. That is the normal case and it posts.
    const ok = drive({ posted: 'same', fileChanged: '2026-11-24T17:45:13.000Z' });
    expect(ok.exit, ok.message).toBe(0);
    expect(ok.posted).toBe(true);
  });

  it('a file Kevin adds while approving does not get his letter refused', () => {
    // Shaped on a real card: the dashboard uploads his file, then writes the
    // approval. Airtable stamps the file in whole seconds (…34.000Z) and his
    // browser stamps the approval in milliseconds (…34.660Z): the same second.
    const same = drive({ posted: 'same', fileChanged: '2026-11-24T17:47:34.000Z' });
    expect(same.exit, same.message).toBe(0);
    expect(same.posted).toBe(true);
    // His device clock a few seconds behind Airtable's: the upload reads as
    // just after the approval. Still his own upload.
    const slow = drive({ posted: 'same', fileChanged: '2026-11-24T17:47:40.000Z' });
    expect(slow.exit, slow.message).toBe(0);
    // An approval time with no milliseconds parses too.
    const plain = drive({ posted: 'same', approvedAt: '2026-11-24T17:47:34Z', fileChanged: '2026-11-24T17:40:00.000Z' });
    expect(plain.exit, plain.message).toBe(0);
  });

  it('no file-changed time from Airtable is a refusal, never a pass', () => {
    // A deleted or renamed field comes back as a missing key. Nothing proves
    // the file was not swapped, so nothing is posted.
    const gone = drive({ posted: 'same', fileChanged: 'absent' });
    expect(gone.posted).toBe(false);
    expect(gone.message).toMatch(/does not say when the card's files last changed/);
    const junk = drive({ posted: 'same', fileChanged: 'yesterday' });
    expect(junk.posted).toBe(false);
    expect(junk.message).toMatch(/could not be read/);
  });

  it('a file changed after prepare is refused: Pingen holds the old upload', () => {
    const r = drive({ posted: 'same', stalePrepare: true });
    expect(r.posted).toBe(false);
    expect(r.message).toMatch(/not the one prepare uploaded/);
  });
});
