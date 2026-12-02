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

// The page's own reader, lifted from the live file, so the test shows what Kevin would have seen.
function pageChangedSince(notes) {
  const html = readFileSync(resolve(ROOT, 'os/agents/index.html'), 'utf8');
  const parts = /const APV_CHANGED_PARTS = [^\n]+\n/.exec(html)[0];
  const start = html.indexOf('function apvChangedSince(notes){');
  let depth = 0, end = -1;
  for (let i = html.indexOf('{', start); i < html.length; i++) {
    if (html[i] === '{') depth++;
    else if (html[i] === '}' && --depth === 0) { end = i + 1; break; }
  }
  // eslint-disable-next-line no-new-func
  return new Function(`${parts}\n${html.slice(start, end)}\nreturn apvChangedSince;`)()(notes);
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
