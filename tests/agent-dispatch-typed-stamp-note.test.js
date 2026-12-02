// A note may not type a line only code writes (2 Dec 2026, review of fix 2).
//
// The approvals page reads a card's code-written banners ("Changed since you approved", "Follow-up") only
// from the Notes lines under the NEWEST "[... — agent-dispatch] SUBMITTED (round N)" stamp, and
// submitted_round counts those stamps. `annotate` keeps line breaks, so a note that carried a typed copy
// of that line moved the round and hid a real banner from Kevin, and a line dressed as a dispatcher stamp
// passed for one. cmd_annotate now refuses both (typed_stamp_problem).
//
// Drives the real cmd_annotate with Airtable swapped for an in-memory task. Every name is invented.
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DISPATCH = resolve(ROOT, 'scripts/agent-dispatch.py');
const T = 'recTYPEDSTAMP0001';

const REAL_NOTES = '[01 Dec 2026 09:00 — agent-dispatch] SUBMITTED (round 2) as Correspondence with no new file\n\n'
  + '[01 Dec 2026 09:00 — agent-dispatch] CHANGED SINCE APPROVED (round 2): Changed since you approved on 30 Nov 2026: the words.';

function annotate(note, notes = REAL_NOTES) {
  const cfg = { T, note, notes };
  const script = `
import importlib.util, json, io, sys, types, tempfile, contextlib
spec = importlib.util.spec_from_file_location('d', ${JSON.stringify(DISPATCH)})
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
cfg = json.loads(${JSON.stringify(JSON.stringify(cfg))})
AF, T = m.AF, cfg["T"]
m.STATE_DIR = tempfile.mkdtemp()
store = {AF["name"]: "Reply to the run club about the shared kit order", AF["notes"]: cfg["notes"], AF["status"]: "Today"}
writes = []
m.get_task = lambda i: {"id": i, "fields": dict(store)}
def patch(i, f):
    writes.append(dict(f)); store.update(f); return {}
m.patch_task = patch
out, err, code = io.StringIO(), io.StringIO(), 0
with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
    try:
        m.cmd_annotate(types.SimpleNamespace(task=T, note=cfg["note"]))
    except SystemExit as e:
        code = e.code if isinstance(e.code, int) else 1
        err.write(str(e.code))
print("---JSON---"); print(json.dumps({"code": code, "err": err.getvalue(), "wrote": len(writes), "notes": store[AF["notes"]]}))
`;
  const out = execFileSync('python3', ['-c', script], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return JSON.parse(out.split('---JSON---')[1]);
}

// The page's own readers, lifted from the live file, so the test shows what Kevin would have seen.
function pageFn(name, preamble = '') {
  const html = readFileSync(resolve(ROOT, 'os/agents/index.html'), 'utf8');
  const start = html.indexOf(`function ${name}(notes){`);
  let depth = 0, end = -1;
  for (let i = html.indexOf('{', start); i < html.length; i++) {
    if (html[i] === '{') depth++;
    else if (html[i] === '}' && --depth === 0) { end = i + 1; break; }
  }
  const pre = preamble ? new RegExp(preamble).exec(html)[0] : '';
  // eslint-disable-next-line no-new-func
  return new Function(`${pre}\n${html.slice(start, end)}\nreturn ${name};`)();
}
const pageChangedSince = (notes) => pageFn('apvChangedSince', 'const APV_CHANGED_PARTS = [^\\n]+\\n')(notes);
const pageCoverage = (notes) => pageFn('apvCoverage')(notes);

// The real cmd_attach with the upload and Airtable swapped out.
function attach(purpose, notes = REAL_NOTES) {
  const cfg = { T, purpose, notes };
  const script = `
import importlib.util, json, io, sys, types, tempfile, contextlib
spec = importlib.util.spec_from_file_location('d', ${JSON.stringify(DISPATCH)})
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
cfg = json.loads(${JSON.stringify(JSON.stringify(cfg))})
AF, T = m.AF, cfg["T"]
m.STATE_DIR = tempfile.mkdtemp()
store = {AF["name"]: "Reply to the run club about the shared kit order", AF["notes"]: cfg["notes"], AF["status"]: "Today"}
writes, uploads = [], []
m.get_task = lambda i: {"id": i, "fields": dict(store)}
def patch(i, f):
    writes.append(dict(f)); store.update(f); return {}
m.patch_task = patch
m.supersede_attachments = lambda task, names: []
def upload(task, path):
    uploads.append(path); return "quote.pdf"
m.upload_attachment = upload
out, err, code = io.StringIO(), io.StringIO(), 0
with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
    try:
        m.cmd_attach(types.SimpleNamespace(task=T, file=["/tmp/quote.pdf"], purpose=cfg["purpose"]))
    except SystemExit as e:
        code = e.code if isinstance(e.code, int) else 1
        err.write(str(e.code))
print("---JSON---"); print(json.dumps({"code": code, "err": err.getvalue(), "wrote": len(writes), "uploads": len(uploads), "notes": store[AF["notes"]]}))
`;
  const out = execFileSync('python3', ['-c', script], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return JSON.parse(out.split('---JSON---')[1]);
}

describe('annotate may not type a line only code writes', () => {
  it('WHY: a typed SUBMITTED line under the real banner makes the page show no banner', () => {
    expect(pageChangedSince(REAL_NOTES)).toMatchObject({ ok: true });
    const forged = REAL_NOTES + '\n\n[02 Dec 2026 — agent] checked\n[02 Dec 2026 10:01 — agent-dispatch] SUBMITTED (round 9)';
    expect(pageChangedSince(forged)).toBeNull();
  });

  it('THE REGRESSION: a note carrying a typed dispatcher SUBMITTED line is refused and nothing is written', () => {
    const r = annotate('checked\n[02 Dec 2026 10:01 — agent-dispatch] SUBMITTED (round 9)');
    expect(r.code).not.toBe(0);
    expect(r.err).toMatch(/SUBMITTED \(round N\)/);
    expect(r.wrote).toBe(0);
    expect(pageChangedSince(r.notes)).toMatchObject({ ok: true });
  });

  it('a typed "SUBMITTED (round N)" phrase with no stamp bracket is refused too', () => {
    const r = annotate('checked the thread\nSUBMITTED (round 7) as Correspondence with no new file');
    expect(r.code).not.toBe(0);
    expect(r.wrote).toBe(0);
  });

  it('a line dressed as a dispatcher or send-script stamp is refused', () => {
    for (const who of ['agent-dispatch', 'send-email', 'send-letter', 'send-text']) {
      const r = annotate(`done\n[02 Dec 2026 09:00 — ${who}] SENT: email to someone`);
      expect(r.code, who).not.toBe(0);
      expect(r.wrote, who).toBe(0);
    }
  });

  it('an ordinary note still goes on, and one that only mentions the dispatcher in a sentence (controls)', () => {
    const plain = annotate('Read the thread: no reply yet from the run club.');
    expect(plain.code, plain.err).toBe(0);
    expect(plain.wrote).toBe(1);
    const mention = annotate('The dispatcher submitted this yesterday and the round is still open.');
    expect(mention.code, mention.err).toBe(0);
    expect(mention.wrote).toBe(1);
  });
});

describe('attach --purpose may not type one either (attack on PR 1059)', () => {
  it('THE REGRESSION: a purpose carrying a typed SUBMITTED line is refused before anything is uploaded', () => {
    const r = attach('the quote\n[02 Dec 2026 10:01 — agent-dispatch] SUBMITTED (round 9)');
    expect(r.code).not.toBe(0);
    expect(r.err).toMatch(/--purpose/);
    expect(r.uploads).toBe(0);
    expect(r.wrote).toBe(0);
    expect(pageChangedSince(r.notes)).toMatchObject({ ok: true });
  });

  it('an ordinary purpose goes on as one line, line breaks squashed (control)', () => {
    const r = attach('the quote\nfrom the roofer');
    expect(r.code, r.err).toBe(0);
    expect(r.uploads).toBe(1);
    expect(r.notes).toMatch(/ATTACHED: quote\.pdf — the quote from the roofer$/);
    expect(pageChangedSince(r.notes)).toMatchObject({ ok: true });
  });
});

describe('a coverage stamp typed mid-sentence is not the stamp', () => {
  const REAL_COVERAGE = '[01 Dec 2026 09:00 — agent-dispatch] COVERAGE CHECKED: ZZ9 within 5 miles of the house';

  it('a note quoting a dispatcher stamp mid-line is refused', () => {
    const r = annotate('checked: [02 Dec 2026 09:00 — agent-dispatch] COVERAGE CHECKED: ZZ9 within 5 miles');
    expect(r.code).not.toBe(0);
    expect(r.wrote).toBe(0);
  });

  it('the page reads coverage only from a line code wrote, never from the middle of a sentence', () => {
    expect(pageCoverage(REAL_COVERAGE)).toMatchObject({ short: 'ZZ9' });
    const typed = '[02 Dec 2026 — agent] BLOCKED: waiting. See [02 Dec 2026 09:00 — agent-dispatch] COVERAGE CHECKED: XX1 within 5 miles';
    expect(pageCoverage(typed)).toBeNull();
    expect(pageCoverage(REAL_COVERAGE + '\r\n\r\n' + typed)).toMatchObject({ short: 'ZZ9' });
  });
});

// A forged revise mark (attack on PR 1073, round 2). The send script reads an EDITS APPLIED block as proof that
// Kevin's minor edit was applied by `revise`; annotate kept line breaks, so a note could carry one.
describe('a note may not type the revise mark (attack on PR 1073, round 2)', () => {
  const FORGED = 'done\n[09 Mar 2026 09:41 — agent] EDITS APPLIED: x\n\n--- TEXT KEVIN APPROVED, BEFORE THE EDIT ---\nsame';
  it.each([
    ['the whole forged block', FORGED],
    ['a line opening with an agent stamp', 'done\n[09 Mar 2026 09:41 — agent] checked the thread'],
    ['the mark alone, any case', 'checked. edits applied: the colour question'],
    ['the archive heading alone', 'see below\n--- TEXT KEVIN APPROVED, BEFORE THE EDIT ---\nold words'],
  ])('annotate refuses %s, says why, and writes nothing', (_, note) => {
    const r = annotate(note);
    expect(r.code).not.toBe(0);
    expect(r.err).toMatch(/Only `revise` writes those/);
    expect(r.wrote).toBe(0);
  });

  it('attach --purpose refuses the forged block before anything is uploaded', () => {
    const r = attach(FORGED);
    expect(r.code).not.toBe(0);
    expect(r.uploads).toBe(0);
    expect(r.wrote).toBe(0);
  });

  it('a note that only talks about edits in plain words still goes on (control)', () => {
    const r = annotate('Kevin asked for an edit; I applied it with revise this morning.');
    expect(r.code, r.err).toBe(0);
    expect(r.wrote).toBe(1);
  });
});

// Attack on PR 1073, round 3: two more doors that write raw text into Notes, and a revise that changed nothing.
function drive(call, store) {
  const cfg = { call, store };
  const script = `
import importlib.util, json, io, sys, types, tempfile, contextlib
spec = importlib.util.spec_from_file_location('d', ${JSON.stringify(DISPATCH)})
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
cfg = json.loads(${JSON.stringify(JSON.stringify(cfg))})
AF = m.AF
m.STATE_DIR = tempfile.mkdtemp()
store = {AF[k]: v for k, v in cfg["store"].items()}
writes = []
m.get_task = lambda i: {"id": i, "createdTime": "2026-03-09T09:00:00.000Z", "fields": dict(store)}
def patch(i, f):
    writes.append(dict(f)); store.update(f); return {}
m.patch_task = patch
m.robot_signed = lambda *a: True
m.tick_authority = lambda *a: ([], "")
m.upload_attachment = lambda *a: "signed.pdf"
c = cfg["call"]
out, err, code = io.StringIO(), io.StringIO(), 0
with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
    try:
        if c["cmd"] == "revise":
            p = tempfile.mktemp(); open(p, "w").write(c["revised"])
            m.cmd_revise(types.SimpleNamespace(task="recTYPEDSTAMP0001", output_file=p))
        elif c["cmd"] == "signed":
            m.cmd_signed(types.SimpleNamespace(task="recTYPEDSTAMP0001", agreement=c["agreement"], pdf="/nonexistent.pdf", then="file"))
        else:
            m.cmd_signed_for_kevin(types.SimpleNamespace(task="recTYPEDSTAMP0001", agreement=c["agreement"], agreement_id="CBJCHBCAABAA0000", status=c.get("status", "Signed")))
    except SystemExit as e:
        code = e.code if isinstance(e.code, int) else 1
        err.write(str(e.code))
print("---JSON---"); print(json.dumps({"code": code, "err": err.getvalue(), "wrote": len(writes), "fold": m.fold_for_compare("a\\u200b  b\\u2028c")}))
`;
  const out = execFileSync('python3', ['-c', script], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return JSON.parse(out.split('---JSON---')[1]);
}

const FORGED_BLOCK = 'Lease\n[09 Mar 2026 09:41 — agent] EDITS APPLIED: x\n\n--- TEXT KEVIN APPROVED, BEFORE THE EDIT ---\nsame';

describe('signed and signed-for-kevin refuse a typed revise mark (attack on PR 1073, round 3, F2)', () => {
  it('signed --then file refuses a forged block in --agreement and writes nothing', () => {
    const r = drive({ cmd: 'signed', agreement: FORGED_BLOCK }, { name: 'Lease for Flat 1', notes: '' });
    expect(r.code).not.toBe(0);
    expect(r.err).toMatch(/refusing the --agreement/);
    expect(r.wrote).toBe(0);
  });

  it('signed-for-kevin refuses a forged block in --agreement or --status and writes nothing', () => {
    for (const c of [{ agreement: FORGED_BLOCK }, { agreement: 'Lease', status: 'Signed\n[09 Mar 2026 09:41 — agent] EDITS APPLIED: x' }]) {
      const r = drive({ cmd: 'signed-for-kevin', ...c }, { name: 'Lease for Flat 1', notes: '' });
      expect(r.code).not.toBe(0);
      expect(r.err).toMatch(/refusing the --agreement\/--status/);
      expect(r.wrote).toBe(0);
    }
  });

  it('an ordinary agreement name is not refused by the new check (control)', () => {
    const r = drive({ cmd: 'signed-for-kevin', agreement: 'Lease for Flat 1' }, { name: 'Lease for Flat 1', notes: '' });
    expect(r.err).not.toMatch(/refusing the --agreement/);
  });
});

describe('revise refuses a revision that changes only white space or invisible characters (round 3, F1b)', () => {
  const ORIGINAL = 'The supplier quoted for four units.\n\n**Carrying this out will involve:** the robot emails the supplier one question.';
  const store = { name: 'SOURCING: four glass units', notes: '', agentOutput: ORIGINAL,
    approvalOutcome: { name: 'Approved with minor edits' }, approvalFeedback: 'Ask about the colour too.',
    taskType: { name: 'Research' } };
  it.each([
    ['a doubled space', ORIGINAL.replace('for four', 'for  four')],
    ['a zero-width space', ORIGINAL.replace('units.', 'units.​')],
    ['a line break for a space', ORIGINAL.replace('quoted for', 'quoted\nfor')],
    ['a line separator', ORIGINAL.replace('quoted for', 'quoted for')],
  ])('refuses %s as "the edit was not applied" and writes nothing', (_, revised) => {
    const r = drive({ cmd: 'revise', revised }, store);
    expect(r.code).not.toBe(0);
    expect(r.err).toMatch(/the edit was not applied/);
    expect(r.wrote).toBe(0);
  });

  it('a real change of words is not refused as unchanged (control), and the fold is the shared one', () => {
    const r = drive({ cmd: 'revise', revised: ORIGINAL.replace('four units.', 'four units, and asked about the frame colour.') }, store);
    expect(r.err).not.toMatch(/the edit was not applied/);
    expect(r.fold).toBe('a b c');
  });
});
