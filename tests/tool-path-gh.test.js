// Finding 20261128-agent-dispatch-1483 (2 Dec 2026): launchd starts every job with PATH=/usr/bin:/bin:..., and
// gh lives in ~/tools/bin, so `fixer-merge.py merge --pr 1026` died at its first `gh pr diff` with
// FileNotFoundError before deciding anything. scripts/tool_path.py now finds gh at its known locations for every
// script an unattended run uses, and a gh that is truly absent ends the run with one plain sentence.
// Each test runs the REAL script with a stripped PATH and a throwaway HOME holding a stub gh, never the real one.
import { describe, it, expect, beforeEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const S = (f) => path.join(root, 'scripts', f);
const STRIPPED = '/usr/bin:/bin:/usr/sbin:/sbin';

let home;
beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-home-')); });
const withStubGh = () => {
  fs.mkdirSync(path.join(home, 'tools/bin'), { recursive: true });
  const gh = path.join(home, 'tools/bin/gh');
  // The stub answers `gh pr diff N --name-only` with one file, as GitHub would.
  fs.writeFileSync(gh, '#!/bin/sh\necho "stub-gh $*" >> "$HOME/gh-calls.log"\necho "scripts/example.py"\n');
  fs.chmodSync(gh, 0o755);
  return gh;
};
const run = (cmd, args) => spawnSync(cmd, args, { env: { PATH: STRIPPED, HOME: home }, encoding: 'utf8' });
const callHelper = (file, fn) => run('/usr/bin/python3', ['-c', `
import importlib.util, json, sys
sys.path.insert(0, ${JSON.stringify(path.join(root, 'scripts'))})
spec = importlib.util.spec_from_file_location("m", ${JSON.stringify(S(file))})
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
r = m.${fn}(["gh", "pr", "diff", "1026", "--name-only"])
print(json.dumps({"rc": r.returncode, "out": r.stdout.strip()}))
`]);

describe('finding 1483: gh is found when launchd leaves it off PATH', () => {
  it('fixer-merge.py check runs gh from ~/tools/bin under a stripped PATH', () => {
    withStubGh();
    const r = run('/usr/bin/python3', [S('fixer-merge.py'), 'check', '--pr', '1026']);
    expect(r.stderr).not.toMatch(/FileNotFoundError|Traceback/);
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout)).toMatchObject({ pr: 1026, files: 1, mayAutoMerge: true });
    expect(fs.readFileSync(path.join(home, 'gh-calls.log'), 'utf8')).toContain('stub-gh pr diff 1026 --name-only');
  });

  it('merge-pr.py, merge-approved.py and fixer-merge.py all resolve gh through the one helper', () => {
    withStubGh();
    for (const [file, fn] of [['merge-pr.py', 'run'], ['merge-approved.py', 'sh'], ['fixer-merge.py', 'sh']]) {
      const r = callHelper(file, fn);
      expect(r.stderr, file).not.toMatch(/FileNotFoundError|Traceback/);
      expect(JSON.parse(r.stdout), file).toEqual({ rc: 0, out: 'scripts/example.py' });
    }
  });

  it('a gh that is truly absent ends the run with one plain sentence and exit 2, never a traceback', () => {
    const r = run('/usr/bin/python3', [S('fixer-merge.py'), 'check', '--pr', '1026']);
    expect(r.status).toBe(2);
    expect(r.stderr).not.toMatch(/Traceback/);
    expect(r.stderr).toMatch(/^ERROR: gh is not installed where this run can find it: not on PATH/);
    expect(r.stderr).toContain(path.join(home, 'tools/bin/gh'));
  });

  it("agent-tools.sh puts gh's folder on the agent shell's PATH", () => {
    const gh = withStubGh();
    const r = run('/bin/bash', ['-c', `source ${JSON.stringify(S('agent-tools.sh'))} >/dev/null 2>&1; command -v gh`]);
    expect(r.stdout.trim()).toBe(gh);
  });

  it('attack: od_lane.py with no gh says so plainly, never an empty list read as "no PRs merged"', () => {
    const r = run('/usr/bin/python3', ['-c', `
import importlib.util, json, sys
sys.path.insert(0, ${JSON.stringify(path.join(root, 'scripts/content-engine'))})
spec = importlib.util.spec_from_file_location("od", ${JSON.stringify(S('content-engine/od_lane.py'))})
od = importlib.util.module_from_spec(spec); spec.loader.exec_module(od)
try:
    print(json.dumps({"prs": od.merged_prs()}))
except od.tool_path.ToolMissing as ex:
    print(json.dumps({"missing": str(ex)}))
`]);
    expect(r.stderr).not.toMatch(/Traceback/);
    const out = JSON.parse(r.stdout);
    expect(out.prs).toBeUndefined();
    expect(out.missing).toMatch(/^gh is not installed where this run can find it/);
    // tool_path is imported at the top of the file, not inside the function.
    const src = fs.readFileSync(S('content-engine/od_lane.py'), 'utf8');
    expect(src.indexOf('import tool_path')).toBeLessThan(src.indexOf('def merged_prs'));
    expect(src.match(/import tool_path/g)).toHaveLength(1);
  });

  it('attack: a gh that is there but cannot be run says that, not "not installed"', () => {
    const gh = withStubGh();
    fs.chmodSync(gh, 0o644);
    const r = run('/usr/bin/python3', [S('fixer-merge.py'), 'check', '--pr', '1026']);
    expect(r.status).toBe(2);
    expect(r.stderr).not.toMatch(/Traceback/);
    expect(r.stderr).toMatch(new RegExp(`^ERROR: gh is at ${gh.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} but is not executable by this run`));
  });
});
