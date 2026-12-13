// scripts/agent-section-write.py (approved build recCigVR9IC5dh1Sh, Kevin, 20 Nov 2026): the robots'
// door for adding ONE approved section to an agent file. It only adds, only above the Lessons and the
// binding-rules block, never into ESTATE.md, GUARDRAILS.md or BINDING-RULES.md, and only on a card that
// carries real approval marks.
//
// Driven as a real CLI against a temp OD_AGENTS_DIR, with OD_TASK_JSON standing in for the Airtable read
// (honoured only when OD_AGENTS_DIR is set). HOME is pointed at a temp folder so backups and the log stay
// out of the real ~/knowledge-os.
//
// Back-tested 13 Dec 2026 against origin/main: the script does not exist there, so every case fails.
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(root, 'scripts/agent-section-write.py');
const CARD = 'recCigVR9IC5dh1Sh';
const ANCHOR = '## A fact about a tenancy goes ON the tenancy (Kevin, 9 Oct 2026)';
const SECTION = '## A room enquiry goes ON the leads table (Kevin, 20 Nov 2026)\nRecord the person.\n';
const AGENT = [
    '# Customer Service', '', '## Roy (Kevin, 24 Sep 2026)', 'roy text', '',
    ANCHOR, 'tenancy text', '', '## What you receive', 'receive text', '',
    '## Lessons', 'a lesson', '', '<!-- BINDING RULES: BLOCK START -->', '## Rules', 'rule',
    '<!-- BINDING RULES: BLOCK END -->', '',
].join('\n');
const APPROVED = {
    createdTime: '2026-11-21T10:00:00.000Z',
    fields: { fld30Yw8SWYVp049g: ['recSOMEAGENT'], fldr4Mvf2RzKvhZhi: '2026-11-22T12:28:43.460Z' },
};

function setup({ agent = AGENT, task = APPROVED, extraFiles = {} } = {}) {
    const box = fs.mkdtempSync(path.join(os.tmpdir(), 'section-write-'));
    const agents = path.join(box, 'agents');
    fs.mkdirSync(agents);
    fs.writeFileSync(path.join(agents, 'inbound-comms-response.md'), agent);
    for (const [n, t] of Object.entries(extraFiles)) fs.writeFileSync(path.join(agents, n), t);
    const taskFile = path.join(box, 'task.json');
    if (task !== null) fs.writeFileSync(taskFile, JSON.stringify(task));
    return { box, agents, taskFile };
}

function run(env, { agent = 'inbound-comms-response', after = ANCHOR, section = SECTION, card = CARD, check = false } = {}) {
    const sec = path.join(env.box, 'section.md');
    fs.writeFileSync(sec, section);
    const args = [SCRIPT, '--agent', agent, '--after', after, '--from', sec, '--approved-on', card];
    if (check) args.push('--check');
    const p = spawnSync('python3', args, {
        encoding: 'utf8',
        env: { ...process.env, HOME: env.box, OD_AGENTS_DIR: env.agents, OD_TASK_JSON: env.taskFile },
    });
    return { code: p.status, out: p.stdout + p.stderr };
}

const file = (env, n = 'inbound-comms-response.md') => fs.readFileSync(path.join(env.agents, n), 'utf8');

describe('agent-section-write', () => {
    it('adds the section before the next heading after the anchor, keeps every line, backs up and logs', () => {
        const env = setup();
        const r = run(env);
        expect(r.code).toBe(0);
        expect(r.out).toMatch(/^written: /);
        const text = file(env);
        expect(text.indexOf('## A room enquiry')).toBeGreaterThan(text.indexOf(ANCHOR));
        expect(text.indexOf('## A room enquiry')).toBeLessThan(text.indexOf('## What you receive'));
        for (const line of AGENT.split('\n')) expect(text.split('\n')).toContain(line);
        const logs = path.join(env.box, 'knowledge-os/logs/agent-files');
        expect(fs.readdirSync(logs).some((f) => f.startsWith('inbound-comms-response-'))).toBe(true);
        const log = JSON.parse(fs.readFileSync(path.join(logs, 'write.log'), 'utf8').trim());
        expect(log.card).toBe(CARD);
        expect(log.slug).toBe('inbound-comms-response');

        const again = run(env);
        expect(again.code).toBe(0);
        expect(again.out).toMatch(/already present/);
        expect(file(env)).toBe(text);
    });

    it('--check writes nothing', () => {
        const env = setup();
        const r = run(env, { check: true });
        expect(r.code).toBe(0);
        expect(r.out).toMatch(/would add/);
        expect(file(env)).toBe(AGENT);
    });

    it('refuses an anchor found twice or not at all, below Lessons or binding rules, and a changed heading', () => {
        const twice = setup({ agent: AGENT.replace('## What you receive', ANCHOR) });
        expect(run(twice).out).toMatch(/matches 2/);
        expect(run(setup(), { after: '## Not here' }).out).toMatch(/matches 0/);
        expect(run(setup(), { after: '## Lessons' }).out).toMatch(/below '## Lessons'/);
        expect(run(setup(), { after: '## Rules' }).out).toMatch(/below '## Lessons' or the binding-rules/);
        const env = setup();
        expect(run(env).code).toBe(0);
        const changed = run(env, { section: SECTION.replace('Record the person.', 'Something else.') });
        expect(changed.code).toBe(1);
        expect(changed.out).toMatch(/different text/);
    });

    it('refuses the shared files, a ../ slug, a binding marker, and a card with no approval marks', () => {
        const env = setup({ extraFiles: { 'ESTATE.md': AGENT, 'GUARDRAILS.md': AGENT, 'BINDING-RULES.md': AGENT } });
        for (const agent of ['ESTATE', 'GUARDRAILS', 'BINDING-RULES', '../inbound-comms-response']) {
            const r = run(env, { agent });
            expect(r.code).toBe(1);
        }
        for (const n of ['ESTATE.md', 'GUARDRAILS.md', 'BINDING-RULES.md']) expect(file(env, n)).toBe(AGENT);
        const marker = run(env, { section: SECTION + '<!-- BINDING RULES: BLOCK START -->\n' });
        expect(marker.code).toBe(1);
        expect(marker.out).toMatch(/binding-rules marker/);
        const undated = run(env, { section: '## No ruling here\nx\n' });
        expect(undated.code).toBe(1);
        const unapproved = setup({ task: { createdTime: '2026-11-21T10:00:00.000Z', fields: {} } });
        const r = run(unapproved);
        expect(r.code).toBe(1);
        expect(r.out).toMatch(/carries no real approval/);
        expect(file(unapproved)).toBe(AGENT);
        expect(file(env)).toBe(AGENT);
    });

    it('a task read that fails exits 2 and writes nothing', () => {
        const env = setup({ task: null });
        const r = run(env);
        expect(r.code).toBe(2);
        expect(file(env)).toBe(AGENT);
    });
});
