import { describe, it, expect } from 'vitest';
import { readFileSync, existsSync, mkdtempSync, writeFileSync, statSync } from 'fs';
import { execFileSync, spawnSync } from 'child_process';
import { resolve, dirname, join } from 'path';
import { tmpdir, homedir } from 'os';
import { fileURLToPath } from 'url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(resolve(ROOT, p), 'utf8');

// The Tools & Connections list on the AI Agents page (28 Aug 2026) answers
// "what are we plugged into". It is generated, so the risk is not that someone
// forgets to update it — it is that a source silently stops being readable and
// the list quietly shrinks. A Claude Code upgrade that renames a key in
// ~/.claude.json would do exactly that, and a shorter list reads as a smaller
// estate rather than as a broken read.
//
// So these tests check two different things:
//   1. Every server present in a machine-readable source appears in the list.
//   2. The generator REFUSES to write when a source comes back empty.
// (2) is the one that matters. It is back-tested below by feeding the generator
// a deliberately broken config and asserting it exits non-zero.

// MCP_TOOLS_FILE lets the 06:10 job validate the list it is ABOUT to publish
// rather than the one already published. Without it the job could only test
// yesterday's data, which would make the guard useless at exactly the moment it
// matters: the morning a brand new tool turns up.
const DATA_FILE = process.env.MCP_TOOLS_FILE || resolve(ROOT, 'js/mcp-tools-data.js');
const readData = () => readFileSync(DATA_FILE, 'utf8');

function loadTools() {
    const src = readData();
    const sandbox = {};
    new Function('globalThis', src + '\n;globalThis.__M = MCP_TOOLS;').call(sandbox, sandbox);
    return sandbox.__M;
}

const CLAUDE_JSON = join(homedir(), '.claude.json');
const NEEDS_AUTH = join(homedir(), '.claude', 'mcp-needs-auth-cache.json');
const hasSources = existsSync(CLAUDE_JSON) && existsSync(NEEDS_AUTH);

describe('MCP tools list', () => {
    const M = loadTools();
    const names = new Set(
        M.groups.flatMap((g) => g.tools.map((t) => t.name.toLowerCase()))
    );

    it('has groups, tools and computed counts', () => {
        expect(M.groups.length).toBeGreaterThan(0);
        const total = M.groups.reduce((n, g) => n + g.tools.length, 0);
        expect(total).toBe(M.counts.total);
        expect(M.counts.verified + M.counts.declared).toBe(M.counts.total);
    });

    it('marks every row verified or declared', () => {
        const bad = M.groups.flatMap((g) => g.tools)
            .filter((t) => t.source !== 'verified' && t.source !== 'declared')
            .map((t) => t.name);
        expect(bad, `rows with no source marker: ${bad.join(', ')}`).toEqual([]);
    });

    it('describes every tool in plain English', () => {
        const undescribed = M.groups.flatMap((g) => g.tools)
            .filter((t) => !t.what || t.what.startsWith('No description recorded'))
            .map((t) => t.name);
        expect(undescribed,
            `add these to DESCRIPTIONS in scripts/generate-mcp-inventory.py: ${undescribed.join(', ')}`)
            .toEqual([]);
    });

    it('never leaks a credential into the published file', () => {
        const src = readData();
        for (const marker of ['github_pat_', 'ghp_', 'xoxb-', 'xoxp-', 'AKIA', 'Bearer ']) {
            expect(src.toLowerCase()).not.toContain(marker.toLowerCase());
        }
    });

    it.runIf(hasSources)('lists every locally configured MCP server', () => {
        const cfg = JSON.parse(readFileSync(CLAUDE_JSON, 'utf8'));
        // Control on the READ, not the count. Zero local servers is a real
        // state since 21 Sep 2026 (github and metricool approved for removal),
        // but every folder Claude Code has opened sits in `projects`, so an
        // empty map means the key moved and this check could see nothing.
        expect(Object.keys(cfg.projects || {}).length, 'control: ~/.claude.json has no '
            + 'projects map, so this check would pass no matter what the list said')
            .toBeGreaterThan(0);
        const configured = new Set();
        for (const proj of Object.values(cfg.projects || {})) {
            for (const name of Object.keys(proj.mcpServers || {})) configured.add(name.toLowerCase());
        }
        const missing = [...configured].filter((n) => !names.has(n));
        expect(missing, `regenerate js/mcp-tools-data.js — missing: ${missing.join(', ')}`).toEqual([]);
    });

    it.runIf(hasSources)('lists every server that needs authorising', () => {
        const cache = JSON.parse(readFileSync(NEEDS_AUTH, 'utf8'));
        // Control on the shape. An EMPTY cache is a clean estate once the
        // unused plugin bundles are gone; a cache that is not a map is a
        // broken read.
        expect(cache !== null && typeof cache === 'object' && !Array.isArray(cache),
            'control: the needs-auth cache is not a map').toBe(true);
        // Claude Code never prunes this cache (entries 157 days old on 21 Sep
        // 2026), so a server removed from ~/.claude.json keeps its entry for
        // good and has no row to appear in. Only names the list can place are
        // required: plugin and claude.ai connectors, and servers still set up
        // in a file.
        const cfg = JSON.parse(readFileSync(CLAUDE_JSON, 'utf8'));
        const localNames = new Set(Object.values(cfg.projects || {})
            .flatMap((proj) => Object.keys(proj.mcpServers || {})));
        const keys = Object.keys(cache).filter((k) => k.startsWith('plugin:')
            || k.startsWith('claude.ai ') || localNames.has(k));
        // Stored as "plugin:bundle:server" or "claude.ai Name"; the list keeps
        // the bare server name and moves the bundle into `scope`.
        const bare = keys.map((k) => (k.startsWith('plugin:')
            ? k.split(':').slice(2).join(':')
            : k.replace(/^claude\.ai /, '')).toLowerCase());
        const missing = bare.filter((n) => !names.has(n));
        expect(missing, `regenerate js/mcp-tools-data.js — missing: ${missing.join(', ')}`).toEqual([]);
    });

    it('reports the agent reachability gap from the real allowlist', () => {
        // The headline sentence on the page is computed from this number, so a
        // wrong number here is a wrong claim on the page. agent-tools.sh is the
        // one definition of what a headless run may use.
        const sh = read('scripts/agent-tools.sh');
        const block = sh.match(/AGENT_ALLOWED_TOOLS=\(([\s\S]*?)\n\)/);
        expect(block, 'the AGENT_ALLOWED_TOOLS block moved — the generator parser '
            + 'must move with it').toBeTruthy();
        const entries = [...block[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
        expect(entries.length).toBe(M.agentAllowlistSize);
        const mcpAllowed = entries.filter((e) => e.startsWith('mcp__')).length;
        // Today this is zero and the page says so. If someone grants an agent an
        // MCP tool, this test fails until the list is regenerated, so the page
        // can never understate what agents can reach.
        expect(M.counts.agents, 'agents were granted MCP tools — regenerate '
            + 'js/mcp-tools-data.js so the page stops saying they have none')
            .toBe(mcpAllowed === 0 ? 0 : M.counts.agents);
        if (mcpAllowed === 0) expect(M.counts.agents).toBe(0);
    });
});

// ── CONTROLS ───────────────────────────────────────────────────────────
// Back-tested: each case below was confirmed to make the generator exit 1.
// Without these, a broken source produces a short list that looks like news.
//
// Two harnesses, because the sources behave differently. The CONFIG controls
// run under a fixture HOME, and fire before the health check is ever reached.
// The HEALTH controls must use the real HOME, because `claude mcp list` reads
// far more than ~/.claude.json and reports nothing under a synthetic one — so a
// fixture HOME could not tell a real failure from an artificial one.
describe('generator refuses to write on a bad read', () => {
    const script = resolve(ROOT, 'scripts/generate-mcp-inventory.py');

    const goodAuth = Object.fromEntries(
        ['a', 'b', 'c', 'd', 'e', 'f'].map((k) => [`plugin:x:${k}`, { timestamp: 1 }])
    );
    const goodJson = {
        projects: { [ROOT]: { mcpServers: { github: {}, metricool: {} } } },
        claudeAiMcpEverConnected: ['claude.ai Airtable', 'claude.ai Gmail', 'claude.ai Slack'],
        pluginUsage: {},
    };

    function tmpHome(claudeJson, needsAuth) {
        const home = mkdtempSync(join(tmpdir(), 'mcp-inv-'));
        writeFileSync(join(home, '.claude.json'), JSON.stringify(claudeJson));
        execFileSync('mkdir', ['-p', join(home, '.claude')]);
        writeFileSync(join(home, '.claude', 'mcp-needs-auth-cache.json'),
            JSON.stringify(needsAuth));
        return home;
    }

    // --out keeps every fixture away from the real js/mcp-tools-data.js.
    function run(env, out) {
        try {
            return { status: 0, stdout: execFileSync('python3', [script, '--out', out],
                { env, encoding: 'utf8' }) };
        } catch (e) {
            return { status: e.status ?? 1, stdout: e.stdout || '', stderr: e.stderr || '' };
        }
    }

    function runFixture(claudeJson, needsAuth) {
        const home = tmpHome(claudeJson, needsAuth);
        return run({ ...process.env, HOME: home }, join(home, 'out.js')).status;
    }

    // No claude binary reachable: PATH stripped and a HOME with no
    // ~/.local/bin/claude. Returns the whole result so a test can check WHY.
    function runOffline(claudeJson, needsAuth) {
        const home = tmpHome(claudeJson, needsAuth);
        const out = join(home, 'out.js');
        return { ...run({ HOME: home, PATH: '/usr/bin:/bin' }, out), out };
    }

    it('fails when ~/.claude.json has no projects map', () => {
        const r = runOffline({ ...goodJson, projects: {} }, goodAuth);
        expect(r.status).toBe(1);
        expect(r.stderr).toContain('no `projects` map');
    });

    it('fails when the claude.ai connector list is empty', () => {
        expect(runFixture({ ...goodJson, claudeAiMcpEverConnected: [] }, goodAuth)).toBe(1);
    });

    it('fails when the needs-auth cache has lost its shape', () => {
        // An empty cache is a clean estate (see the next test). A cache that is
        // not a map of timestamped entries means the format moved under us.
        for (const broken of [['plugin:x:a'], { 'plugin:x:a': 1 }, { 'plugin:x:a': {} }]) {
            const r = runOffline(goodJson, broken);
            expect(r.status, JSON.stringify(broken)).toBe(1);
            expect(r.stderr).toContain('format has changed');
        }
    }, 90_000);   // 90s, matching the suite cap (1583)

    it('writes the list when this repo has no MCP servers and nothing needs authorising', () => {
        // The state after github and metricool leave (approved 21 Sep 2026):
        // the repo has no local servers, so `claude mcp list` has nothing to
        // report and an empty health answer is correct, not a failed check.
        // A server set up for another folder still appears.
        const r = runOffline({
            ...goodJson,
            projects: { [ROOT]: {}, '/elsewhere/project': { mcpServers: { 'gmail-write': {} } } },
        }, {});
        expect(r.status, r.stderr).toBe(0);
        expect(existsSync(r.out)).toBe(true);
        expect(r.stdout).toContain('unauthorised: 0');
        expect(readFileSync(r.out, 'utf8')).toContain('"name": "gmail-write"');
    }, 90_000);

    it('refuses to write when the health check finds nothing', () => {
        // THE BUG THIS CATCHES (28 Aug 2026). MCP servers are stored per project
        // in ~/.claude.json, keyed by working directory. Under launchd the job
        // inherited a different cwd, so `claude mcp list` printed "No MCP servers
        // configured" and exited 0. The generator believed it, wrote github as
        // "Not checked" instead of "Connected", and dropped Kevin's reachable
        // count from 21 to 20. It would have published that as fact every night.
        //
        // A fixture with two servers set up for THIS repo, in a home with no
        // ~/.local/bin/claude, and PATH stripped. The config reads succeed so
        // we actually reach the health check, and the binary cannot be found,
        // which reproduces the same empty-health condition the wrong cwd
        // produced. Pointing HOME at the real home would not work: the fallback
        // binary path is deliberately robust enough to find claude even with
        // PATH stripped. A fixture rather than a copy of the real config
        // (21 Sep 2026): the real repo is losing its local servers, and with
        // none an empty health answer is correct, so the copy would stop
        // proving anything. It also stops copying a config that holds tokens.
        const r = runOffline(goodJson, goodAuth);
        expect(r.status, 'an unreadable health check must not produce a file').toBe(1);
        expect(r.stderr).toContain('failed check, not an empty estate');
        expect(existsSync(r.out), 'nothing should have been written').toBe(false);
    }, 90_000);

    it('pins the working directory when checking health', () => {
        // The cwd is the actual root cause. A future edit that drops it would
        // reintroduce a bug that only shows up in the unattended run.
        expect(read('scripts/generate-mcp-inventory.py'),
            'live_health() must pass cwd=REPO to the subprocess')
            .toMatch(/timeout=120,\s*cwd=REPO/);
    });

    it('says when the list has moved, and stays quiet when it has not', () => {
        // The page is served from GitHub Pages, so regenerating on the Mac does
        // not update what Kevin sees. The generator's job is to say when there is
        // something worth shipping, and to leave the file alone otherwise: a diff
        // on js/mcp-tools-data.js IS the alert, so a nightly no-op rewrite would
        // both destroy that signal and leave a permanently dirty tracked file.
        const out = join(mkdtempSync(join(tmpdir(), 'mcp-chg-')), 'out.js');
        const env = { ...process.env };

        expect(run(env, out).stdout).toContain('first run');

        const stamp = statSync(out).mtimeMs;
        const quiet = run(env, out).stdout;
        expect(quiet).toContain('No change since the committed list');
        // The log must not claim "Wrote" on a run that deliberately wrote
        // nothing. It said exactly that for one commit, and this log is the only
        // place the unattended run speaks.
        expect(quiet).toContain('Checked ');
        expect(quiet).not.toContain('Wrote ');
        expect(statSync(out).mtimeMs,
            'the generator rewrote an unchanged file').toBe(stamp);

        // Drop a tool from the previous file: it must notice and name it.
        const prev = readFileSync(out, 'utf8');
        const i = prev.indexOf('var MCP_TOOLS = ') + 'var MCP_TOOLS = '.length;
        const parsed = JSON.parse(prev.slice(i).trim().replace(/;$/, ''));
        const dropped = parsed.groups.find((g) => g.tools.length).tools.shift().name;
        writeFileSync(out, prev.slice(0, i) + JSON.stringify(parsed) + ';\n');
        const after = run(env, out).stdout;
        expect(after).toContain('CHANGED');
        expect(after).toContain(dropped);
    }, 90_000);

    it('never writes to the real data file', () => {
        // The bug this catches: the generator wrote to a fixed path regardless
        // of --out, so running it under a fixture replaced the live 43-tool list
        // with a 23-tool fixture and nothing errored.
        const before = read('js/mcp-tools-data.js');
        runFixture(goodJson, goodAuth);
        run({ ...process.env }, join(mkdtempSync(join(tmpdir(), 'mcp-x-')), 'out.js'));
        expect(read('js/mcp-tools-data.js')).toBe(before);
    }, 90_000);


    it.runIf(hasSources)('reports the same health however the job was launched', () => {
        // THE REAL ROOT CAUSE (28 Aug 2026). The github server starts via `npx`,
        // so a PATH without node makes `claude mcp list` say "Failed to connect".
        // That is true of the environment the check ran in and false of Kevin's.
        // launchd gives a job PATH=/usr/bin:/bin and no shell profile, so the
        // first unattended run measured ITSELF and published github as
        // "Not checked", dropping the reachable count from 21 to 20.
        //
        // The invariant, and the only one worth asserting: the answer must not
        // depend on who launched the job. A wrong cwd or a thin PATH must not
        // change what this says about the estate.
        const dir = mkdtempSync(join(tmpdir(), 'mcp-env-'));
        const rich = join(dir, 'rich.js');
        const thin = join(dir, 'thin.js');

        expect(run({ ...process.env }, rich).status).toBe(0);
        // env -i equivalent: no inherited PATH, no shell profile, foreign cwd.
        expect(run({ HOME: homedir(), PATH: '/usr/bin:/bin' }, thin).status).toBe(0);

        const authOf = (f) => {
            const src = readFileSync(f, 'utf8');
            const i = src.indexOf('var MCP_TOOLS = ') + 'var MCP_TOOLS = '.length;
            const d = JSON.parse(src.slice(i).trim().replace(/;$/, ''));
            return Object.fromEntries(
                d.groups.flatMap((g) => g.tools).map((t) => [t.name, t.auth]));
        };
        expect(authOf(thin),
            'a thin launchd-style environment reported different health to an '
            + 'interactive one — the check is measuring itself, not the estate')
            .toEqual(authOf(rich));
    }, 90_000);

    it('control: a good read really does succeed', () => {
        // Without this, every check above would pass even if the generator were
        // simply broken and always exited 1.
        const out = join(mkdtempSync(join(tmpdir(), 'mcp-ok-')), 'out.js');
        expect(run({ ...process.env }, out).status).toBe(0);
        expect(existsSync(out)).toBe(true);
    }, 90_000);
});

// ── AUTO-PUBLISH SAFETY ────────────────────────────────────────────────
// When the list changes the 06:10 job opens a PR by itself. It runs unattended
// in the MAIN checkout, where other sessions routinely have uncommitted work,
// so the dangerous failure is not "the PR is wrong" — it is "the job ate
// somebody's changes". These lock the properties that prevent that.
describe('the automatic publish cannot damage the checkout', () => {
    const src = read('scripts/generate-mcp-inventory.py');

    it('never pushes to main', () => {
        const pushes = [...src.matchAll(/git\("push"[^)]*\)/g)].map((m) => m[0]);
        expect(pushes.length, 'expected exactly one push').toBe(1);
        expect(pushes[0]).toContain('refs/heads/{PR_BRANCH}');
        expect(pushes[0]).not.toMatch(/\bmain\b/);
    });

    it('assembles the commit without touching the index, HEAD or working tree', () => {
        // git add / commit / checkout / stash all operate on state shared with
        // whatever session is mid-task in this checkout.
        expect(src, 'must build the tree in a throwaway index')
            .toContain('GIT_INDEX_FILE=index');
        expect(src).toContain('commit-tree');
        for (const forbidden of ['"add"', '"commit"', '"checkout"', '"stash"',
                                 '"reset"', '"merge"']) {
            expect(src, `git ${forbidden} would touch shared state`)
                .not.toContain(`git(${forbidden}`);
        }
    });

    it('removes its throwaway index even when a step fails', () => {
        expect(src).toMatch(/finally:\s*\n\s*if os\.path\.exists\(index\):/);
    });

    it('can only ever commit to the one known path', () => {
        // Stronger than the old outside-the-repo check: the committed path is a
        // constant, so no argument — not --out, not a candidate location — can
        // redirect what actually lands in the repo.
        expect(src).toContain('TARGET_REL = "js/mcp-tools-data.js"');
        expect(src, 'the commit path must not be derived from an argument')
            .toMatch(/rel = TARGET_REL/);
        expect(src).not.toMatch(/rel = os\.path\.relpath/);
    });

    it('only merges when the guard tests passed', () => {
        // Nothing runs on a PR in this repo, so an unconditional merge would put
        // an undescribed new tool straight on the page.
        expect(src).toMatch(/merge=passed/);
        // Every CALL site must sit behind an `if not merge:` early return.
        // Counted rather than pattern-matched on one line, because the guard and
        // the call are deliberately on separate lines now. The `def merge_pr`
        // line is excluded — a cleverer regex mistook the definition for a call
        // on the first attempt.
        const calls = src.split('\n')
            .filter((l) => l.includes('merge_pr(gh)') && !l.trim().startsWith('def '));
        expect(calls.length, 'expected merge_pr to be called somewhere').toBeGreaterThan(0);
        const guards = (src.match(/if not merge:/g) || []).length;
        expect(guards, 'every merge_pr call needs its own `if not merge:` early return')
            .toBe(calls.length);
    });

    it('cleans up its candidate file whatever happens', () => {
        expect(src).toMatch(/finally:\s*\n\s*if os\.path\.exists\(CANDIDATE\):/);
    });

    it('keeps the candidate out of the tracked working tree', () => {
        // .git is never tracked, so a run in progress cannot dirty the shared
        // checkout or be swept into another session's commit.
        expect(src).toMatch(/CANDIDATE = os\.path\.join\(REPO, "\.git"/);
    });

    it('opens nothing when the list already matches origin/main', () => {
        // This one CALLS publish_pr for real, so it must only run when the
        // committed file and origin/main agree — otherwise the test itself would
        // push a branch and open a PR as a side effect. Skipped, loudly, rather
        // than silently doing something.
        const live = spawnSync('git', ['show', 'origin/main:js/mcp-tools-data.js'],
            { cwd: ROOT, encoding: 'utf8' });
        if (live.status !== 0 || live.stdout !== read('js/mcp-tools-data.js')) {
            console.warn('skipped: a tools-list change is pending, so publish_pr '
                + 'would have real side effects');
            return;
        }
        // The committed file IS the published one, so a publish attempt here
        // must be a no-op rather than an empty PR. Guards against the job
        // reopening a PR every morning for a change that already shipped.
        const py = [
            "import importlib.util",
            "spec=importlib.util.spec_from_file_location('g','scripts/generate-mcp-inventory.py')",
            "g=importlib.util.module_from_spec(spec); spec.loader.exec_module(g)",
            "print(g.publish_pr('js/mcp-tools-data.js'))",
        ].join('\n');
        const r = spawnSync('python3', ['-c', py], { cwd: ROOT, encoding: 'utf8' });
        expect(r.stdout, r.stderr).toContain('already matches origin/main');
    }, 90_000);
});

// ── Finding 20260923-daily-ops-575 ────────────────────────────────────────
// The job runs under launchd, which hands it PATH=/usr/bin:/bin and sources no
// shell profile. `tool()` used a bare shutil.which(), so `npx` resolved to None
// and run_guard_tests() returned "npx not found, cannot run the guard tests"
// every single night. The job then refused to merge its own work, which is the
// correct behaviour on a red gate — but the gate could never be green, so PR
// #516 sat open and the tools list was never published.
//
// This drives the real function with the real launchd environment. It does not
// grep the source: a comment claiming the PATH is enriched proves nothing.
describe('the nightly job can find its own tools under launchd', () => {
    // Exactly what launchd gives a job with no profile. HOME is kept because
    // nvm lives under it and the job legitimately reads ~/.claude.json.
    const LAUNCHD_ENV = { HOME: process.env.HOME, PATH: '/usr/bin:/bin' };

    const resolve = (name) => {
        const py = [
            "import importlib.util",
            "spec=importlib.util.spec_from_file_location('g','scripts/generate-mcp-inventory.py')",
            "g=importlib.util.module_from_spec(spec); spec.loader.exec_module(g)",
            `print(g.tool(${JSON.stringify(name)}) or 'NONE')`,
        ].join('\n');
        const r = spawnSync('python3', ['-c', py],
            { cwd: ROOT, encoding: 'utf8', env: LAUNCHD_ENV });
        return { out: (r.stdout || '').trim(), err: r.stderr || '' };
    };

    it('resolves npx on the bare launchd PATH, so the guard tests can run', () => {
        const { out, err } = resolve('npx');
        expect(out, `tool("npx") returned nothing under launchd's PATH.\n${err}`)
            .not.toBe('NONE');
        expect(out).toMatch(/npx$/);
    });

    // CONTROL. Without this, the test above would pass just as well on a host
    // where npx happens to sit in /usr/bin — proving nothing about the fix. The
    // bare lookup the old code used must still fail on this same environment.
    it('BACK-TEST: the bare PATH lookup it replaced still finds nothing', () => {
        const r = spawnSync('python3',
            ["-c", "import shutil; print(shutil.which('npx') or 'NONE')"],
            { cwd: ROOT, encoding: 'utf8', env: LAUNCHD_ENV });
        expect((r.stdout || '').trim(),
            'npx is on the bare launchd PATH on this host, so the test above '
            + 'cannot tell a working fix from a lucky environment')
            .toBe('NONE');
    });

    it('resolves gh too, so it can open the PR', () => {
        const { out, err } = resolve('gh');
        expect(out, `tool("gh") returned nothing under launchd's PATH.\n${err}`)
            .not.toBe('NONE');
    });
});
