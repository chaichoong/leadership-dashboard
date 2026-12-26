// Nothing in scripts/ writes working content to the shared temp directory.
//
// Finding 20260828-agent-slot-run-391 (approved build rec4XX7XgT3xZIQUk). /tmp on
// this Mac is drwxrwxrwt: world-readable and world-listable. Agent runs handle
// tenant records, creditor correspondence and material from Kevin's private legal
// matter, and files written there landed -rw-r--r--, readable by anything running
// on the machine. Four one-off scripts had already done it, and post-mail-send.sh
// — the script that emails Kevin his scanned legal and creditor post — captured
// osascript's stderr to one fixed world-readable path on every attempt.
//
// The rule now has teeth in two places, and this test holds both:
//   1. No script writes to a hard-coded /tmp (or /private/tmp) path. Everything
//      uses $TMPDIR / tempfile.gettempdir(), the per-user 0700 directory, or a
//      private directory under the user's own home.
//   2. scripts/agent-settings.json DENIES Write and Edit into those directories,
//      so an agent that ignores the prose instruction is refused by the harness.
//      The rules use the // absolute anchor; the test resolves each rule the way
//      the harness does and checks it covers a real /tmp file, not that a string
//      is present.
//
// A test-only literal (a fake path inside a selftest assertion) is not a write and
// is not matched: the patterns below look for writes, not for the characters.
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve, relative } from 'node:path';

const SCRIPTS = resolve(__dirname, '../scripts');
const SETTINGS = join(SCRIPTS, 'agent-settings.json');
const EXT = /\.(sh|bash|zsh|py|js|mjs|cjs|applescript|scpt)$/;

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name.startsWith('.')) continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (EXT.test(name)) out.push(full);
  }
  return out;
}

// Write-shaped uses of the shared temp directory. Each one puts bytes there.
const WRITES = [
  { why: 'shell redirect into the shared temp directory', re: />>?\s*["']?\/(private\/)?tmp\// },
  { why: 'mktemp rooted in the shared temp directory', re: /mktemp[^\n]*?\s["']?\/(private\/)?tmp\// },
  { why: 'open() on a hard-coded shared temp path', re: /\bopen\(\s*(f?["'])\/(private\/)?tmp\// },
  { why: 'image or file write to a hard-coded shared temp path', re: /\b(imwrite|savefig|to_csv|write_text|copyfile|copy2|rename)\(\s*(f?["'])\/(private\/)?tmp\// },
  { why: 'a variable assigned a hard-coded shared temp path', re: /(?<![=!<>])=\s*(f?["'])\/(private\/)?tmp\// },
  { why: 'tee into the shared temp directory', re: /\btee\s+-?a?\s*["']?\/(private\/)?tmp\// },
];

describe('no script writes working content to the shared temp directory', () => {
  const files = walk(SCRIPTS);

  it('finds the scripts to check (control: the scan is not empty)', () => {
    expect(files.length).toBeGreaterThan(50);
  });

  it('has no write-shaped /tmp path anywhere in scripts/', () => {
    const hits = [];
    for (const f of files) {
      const text = readFileSync(f, 'utf8');
      text.split('\n').forEach((line, i) => {
        if (/^\s*(#|\/\/|--)/.test(line)) return; // a comment is prose, not a write
        for (const { why, re } of WRITES) {
          if (re.test(line)) hits.push(`${relative(SCRIPTS, f)}:${i + 1} ${why}\n    ${line.trim().slice(0, 160)}`);
        }
      });
    }
    expect(hits, `write to a world-readable temp path:\n${hits.join('\n')}`).toEqual([]);
  });

  // The post skill is the reason post-mail-send.sh was fixed: it OCRs Kevin's
  // scanned legal and creditor post and wrote the text and the email body to
  // /tmp (second reviewer, PR #1101 round 1). Its instructions are held to the
  // same rule as the scripts.
  it('the post-manager skill writes its OCR text and email body to a private folder, not /tmp', () => {
    const skill = resolve(__dirname, '../.claude/scheduled-tasks/post-manager-weekly/SKILL.md');
    const text = readFileSync(skill, 'utf8');
    expect(text, 'control: the skill still runs the OCR helper').toContain('ocr_pdf.swift');
    const hits = [];
    text.split('\n').forEach((line, i) => {
      if (/^\s*#/.test(line)) return;
      for (const { why, re } of WRITES) if (re.test(line)) hits.push(`SKILL.md:${i + 1} ${why}\n    ${line.trim()}`);
      if (/(post-mail-send\.sh|read)[^\n]*`?\/(private\/)?tmp\/post/i.test(line)) hits.push(`SKILL.md:${i + 1} reads or sends a /tmp file\n    ${line.trim()}`);
    });
    expect(hits, hits.join('\n')).toEqual([]);
    expect(text).toMatch(/mkdir -p -m 700 \S+post-work/);
  });

  it('the four one-off scripts that did this are gone', () => {
    const gone = ['_imsg_step2b.py', '_stranded_batch_31aug.py', '_stranded_dedupe.py', '_fix_fylde_task.py'];
    const names = new Set(files.map((f) => relative(SCRIPTS, f)));
    for (const g of gone) expect(names.has(g), `${g} is back in scripts/`).toBe(false);
  });
});

describe('agent-settings.json refuses a write into the shared temp directory', () => {
  const settings = JSON.parse(readFileSync(SETTINGS, 'utf8'));
  const deny = settings.permissions.deny;

  // How Claude Code reads the path in a Write(...) or Edit(...) rule: "//x" is the
  // absolute path /x, "~/x" is under the home folder, and "/x" is relative to the
  // folder holding the settings file. So "Write(/tmp/**)" in scripts/ guards
  // scripts/tmp/**, never the system /tmp (second reviewer, PR #1101 round 1:
  // this file's own repo rules all carry the // anchor for that reason).
  const resolveRule = (p) => {
    if (p.startsWith('//')) return p.slice(1);
    if (p.startsWith('~/')) return join(process.env.HOME || '/Users/x', p.slice(2));
    if (p.startsWith('/')) return join(SCRIPTS, p.slice(1));
    return join(SCRIPTS, p);
  };
  const globToRe = (g) => new RegExp('^' + g.replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '\u0000').replace(/\*/g, '[^/]*').replace(/\u0000/g, '.*') + '$');
  const guards = (tool, file) => deny
    .filter((r) => r.startsWith(`${tool}(`) && r.endsWith(')'))
    .some((r) => globToRe(resolveRule(r.slice(tool.length + 1, -1))).test(file));

  it('the matcher reads the anchors the way the harness does (control)', () => {
    expect(resolveRule('//tmp/**')).toBe('/tmp/**');
    expect(resolveRule('/tmp/**')).toBe(join(SCRIPTS, 'tmp/**'));
    expect(globToRe('/tmp/**').test('/tmp/a/b.txt')).toBe(true);
    expect(globToRe(join(SCRIPTS, 'tmp/**')).test('/tmp/a.txt')).toBe(false);
  });

  it('denies Write and Edit on a real file in /tmp and /private/tmp', () => {
    for (const tool of ['Write', 'Edit']) {
      for (const file of ['/tmp/tenant-notes.txt', '/tmp/run-1/letter.md',
        '/private/tmp/tenant-notes.txt', '/private/tmp/run-1/letter.md']) {
        expect(guards(tool, file), `${tool} on ${file} is not refused by any deny rule`).toBe(true);
      }
    }
  });

  it('has no one-slash Write or Edit rule, which would guard scripts/ and not the system path', () => {
    const loose = deny.filter((r) => /^(Write|Edit)\(\/[^/]/.test(r));
    expect(loose, 'anchor these with // like every other path rule in this file').toEqual([]);
  });

  it('denies a shell redirect into /tmp and /private/tmp', () => {
    for (const rule of ['Bash(*>/tmp/*)', 'Bash(*> /tmp/*)', 'Bash(*>/private/tmp/*)', 'Bash(*> /private/tmp/*)']) {
      expect(deny, `${rule} missing from the deny list`).toContain(rule);
    }
  });
});
