// Slack paused for everyone (Kevin, 16 Dec 2026).
//
// "Let's stop all of the Slack notifications at the moment because they're no
// longer being used." Asked whether Roy's and the contractors' messages stop
// too, he chose "Everyone". Every Worker holding the Slack bot token reads
// SLACK_PAUSED (scripts/slack-automation/slack-pause.js) and drops the message
// at its last hop.
//
// These drive the REAL handlers with a stubbed fetch and count calls to Slack's
// posting endpoints. Each paused case has an unpaused control that DOES reach
// Slack, so a stub that never records anything cannot pass as a pause. Deleting
// any one guard turns its paused case red.
import { describe, it, expect, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { slackPaused } from '../scripts/slack-automation/slack-pause.js';
import { runApprovalSweep } from '../scripts/slack-automation/approvals.js';
import notifyWorker from '../scripts/slack-automation/notify-slack-worker.js';
import moneyWorker from '../scripts/slack-automation/money-daily-worker.js';
import { handleSlackRelay, notifySlack } from '../workers/apple-inbound/worker.js';
import contractorBot from '../scripts/slack-automation/contractor-bot.js';
import { createHmac } from 'node:crypto';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PAUSED = '2026-12-16 Kevin: everyone';
const SLACK_WRITES = /slack\.com\/api\/(chat\.|reactions\.|files\.|conversations\.open)/;

// The CEO brief's first read is the two bank accounts it sums (money-daily-worker.js
// REC.santander, REC.tntZempler, F.accGBP). Invented balances.
const ACCOUNTS_TABLE = 'tbl1nr0EcX2T62KME';
const ACCOUNT_ROWS = [
    { id: 'rec3LiEiifomEHlvy', fields: { fldhDG5jDA8Tu2JyI: 1000 } },
    { id: 'recsR9QhRKYwgV8oP', fields: { fldhDG5jDA8Tu2JyI: 500 } },
];

// A fetch that answers every call plausibly and records it. Slack lookups find
// a user; Slack writes succeed; Airtable reads come back empty (bar the two bank
// accounts); writes return a row.
function recorder() {
    const calls = [];
    const fetchStub = vi.fn(async (input, init = {}) => {
        const url = String(input instanceof Request ? input.url : input);
        calls.push({ url, method: init.method || 'GET', body: typeof init.body === 'string' ? init.body : '' });
        let body = { ok: true };
        const write = init.method && init.method !== 'GET';
        if (url.includes('users.lookupByEmail')) body = { ok: true, user: { id: 'U0TEST' } };
        else if (url.includes('slack.com/api/chat.postMessage')) body = { ok: true, channel: 'D0TEST', ts: '1.0' };
        else if (url.includes('slack.com/api/conversations.open')) body = { ok: true, channel: { id: 'D0TEST' } };
        else if (url.includes('slack.com/api/conversations.replies')) body = { ok: true, messages: [{ ts: '1.0', text: 'A task for you. Task ID: `recTESTTASK000001`' }] };
        else if (url.includes('slack.com/api/users.info')) body = { ok: true, user: { real_name: 'Sam Example', profile: { email: 'sam@example.com' } } };
        else if (url.includes('slack.com/api/')) body = { ok: true, messages: [], channels: [] };
        else if (url.includes(ACCOUNTS_TABLE) && !write) body = { records: ACCOUNT_ROWS };
        else if (url.includes('api.airtable.com')) body = write ? { id: 'recWritten', records: [{ id: 'recWritten' }] } : { records: [] };
        return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });
    vi.stubGlobal('fetch', fetchStub);
    return { calls, slackWrites: () => calls.filter(c => SLACK_WRITES.test(c.url)) };
}

afterEach(() => { vi.unstubAllGlobals(); });

describe('the switch', () => {
    it('reads blank and the off words as Slack ON', () => {
        for (const v of [undefined, '', '  ', '0', 'false', 'No', 'OFF']) {
            expect(slackPaused({ SLACK_PAUSED: v })).toBe(false);
        }
        expect(slackPaused(undefined)).toBe(false);
    });
    it('reads the dated ruling as paused', () => {
        expect(slackPaused({ SLACK_PAUSED: PAUSED })).toBe(true);
    });
    it('is set in all four Slack Worker configs', () => {
        for (const p of ['scripts/slack-automation/wrangler.toml', 'scripts/slack-automation/wrangler.money-daily.toml',
            'scripts/slack-automation/wrangler.slack-notify.toml', 'workers/apple-inbound/wrangler.toml']) {
            const toml = readFileSync(join(ROOT, p), 'utf8');
            const m = toml.match(/^SLACK_PAUSED\s*=\s*"([^"]*)"/m);
            expect(m, `${p} has no SLACK_PAUSED`).not.toBeNull();
            expect(slackPaused({ SLACK_PAUSED: m[1] }), `${p} does not pause`).toBe(true);
        }
    });
});

describe('08:00 approvals digest and approval cards (contractor-bot)', () => {
    const env = { SLACK_BOT_TOKEN: 'xoxb-test', AIRTABLE_PAT: 'pat-test' };

    it('paused: the sweep touches nothing and says paused', async () => {
        const r = recorder();
        const out = await runApprovalSweep({ ...env, SLACK_PAUSED: PAUSED });
        expect(out.ok).toBe(true);
        expect(out.paused).toBe(true);
        expect(r.calls).toHaveLength(0);
    });

    it('control, not paused: the sweep does call out', async () => {
        const r = recorder();
        await runApprovalSweep(env);
        expect(r.calls.length).toBeGreaterThan(0);
    });
});

describe('a reply typed in Slack (contractor-bot events)', () => {
    // A thread reply to an old task DM is still saved as a comment on the task while
    // paused (nobody's words are lost), but nothing is posted back to Slack: no
    // fan-out DMs to collaborators, no tick reaction. Any other Slack event is
    // acknowledged and never routed, because every other route answers in Slack.
    const SECRET = 'signing-test';
    const signed = (event) => {
        const raw = JSON.stringify({ type: 'event_callback', event });
        const ts = String(Math.floor(Date.now() / 1000));
        const sig = 'v0=' + createHmac('sha256', SECRET).update(`v0:${ts}:${raw}`).digest('hex');
        return new Request('https://contractor-bot.test/', {
            method: 'POST', body: raw,
            headers: { 'Content-Type': 'application/json', 'X-Slack-Request-Timestamp': ts, 'X-Slack-Signature': sig },
        });
    };
    const REPLY = { type: 'message', channel_type: 'im', channel: 'D0TEST', user: 'U0TEST', ts: '2.0', thread_ts: '1.0', text: 'done' };
    const run = async (event, extraEnv) => {
        const r = recorder();
        vi.spyOn(console, 'log').mockImplementation(() => {});
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        const routed = [];
        const res = await contractorBot.fetch(signed(event), { SLACK_BOT_TOKEN: 'xoxb-test', SLACK_SIGNING_SECRET: SECRET, AIRTABLE_PAT: 'pat-test', ...extraEnv },
            { waitUntil: (p) => routed.push(p.catch(() => {})) });
        await Promise.all(routed);
        vi.restoreAllMocks();
        return { res, routed, r };
    };
    const commentPosts = (r) => r.calls.filter(c => /recTESTTASK000001\/comments/.test(c.url) && c.method === 'POST');
    const reactions = (r) => r.calls.filter(c => c.url.includes('reactions.add'));

    it('paused: a thread reply is saved as a task comment and nothing is posted to Slack', async () => {
        const { res, r } = await run(REPLY, { SLACK_PAUSED: PAUSED });
        expect(res.status).toBe(200);
        expect(commentPosts(r)).toHaveLength(1);
        expect(r.slackWrites()).toHaveLength(0);
        expect(reactions(r)).toHaveLength(0);
    });

    it('control, not paused: the same reply is saved and ticked in Slack', async () => {
        const { r } = await run(REPLY, {});
        expect(commentPosts(r)).toHaveLength(1);
        expect(reactions(r)).toHaveLength(1);
    });

    it('paused: any other Slack event is acknowledged and never routed', async () => {
        const { res, routed, r } = await run({ ...REPLY, thread_ts: undefined, channel_type: 'channel', channel: 'C0TEST' }, { SLACK_PAUSED: PAUSED });
        expect(res.status).toBe(200);
        expect(routed).toHaveLength(0);
        expect(r.calls).toHaveLength(0);
    });

    it('paused: the hand-run approval rewrite and purge routes refuse', async () => {
        for (const path of ['/approvals/rewrite?task=recTESTTASK000001', '/approvals/purge?match=x']) {
            const r = recorder();
            const env = { SLACK_BOT_TOKEN: 'xoxb-test', SLACK_SIGNING_SECRET: SECRET, AIRTABLE_PAT: 'pat-test', SLACK_PAUSED: PAUSED };
            const req = new Request(`https://contractor-bot.test${path}&key=admin-test`, { method: 'POST' });
            const res = await contractorBot.fetch(req, { ...env, APPROVALS_ADMIN_KEY: 'admin-test' }, { waitUntil: () => {} });
            expect((await res.json()).paused, path).toBe(true);
            expect(r.slackWrites(), path).toHaveLength(0);
        }
    });
});

describe('task DMs from the dashboard (slack-notify)', () => {
    const env = { SLACK_BOT_TOKEN: 'xoxb-test', ALLOWED_ORIGIN: '*' };
    const ask = (action) => new Request('https://slack-notify.test/', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ recipientEmail: 'contractor@example.com', taskName: 'Fix the gutter', taskId: 'recTEST00000000001', actorName: 'Test', action }),
    });

    it('paused: answers 200 paused and posts nothing', async () => {
        const r = recorder();
        const res = await notifyWorker.fetch(ask('assigned'), { ...env, SLACK_PAUSED: PAUSED });
        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({ ok: true, paused: true });
        expect(r.slackWrites()).toHaveLength(0);
    });

    it('paused: a missing token never turns a paused send into an error to retry', async () => {
        const r = recorder();
        vi.spyOn(console, 'log').mockImplementation(() => {});
        const res = await notifyWorker.fetch(ask('comment'), { ALLOWED_ORIGIN: '*', SLACK_PAUSED: PAUSED });
        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({ ok: true, paused: true });
        expect(r.calls).toHaveLength(0);
        vi.restoreAllMocks();
    });

    it('paused: a lookup still answers, because it sends nothing', async () => {
        recorder();
        const res = await notifyWorker.fetch(ask('lookup-only'), { ...env, SLACK_PAUSED: PAUSED });
        expect(await res.json()).toMatchObject({ ok: true, lookupOnly: true, userId: 'U0TEST' });
    });

    it('control, not paused: the DM is posted', async () => {
        const r = recorder();
        const res = await notifyWorker.fetch(ask('assigned'), env);
        expect(res.status).toBe(200);
        expect(r.slackWrites().map(c => c.url)).toEqual(['https://slack.com/api/chat.postMessage']);
    });
});

describe('the Slack relay (utility balances, padel, allowance alert)', () => {
    const env = { SLACK_BOT_TOKEN: 'xoxb-test', SLACK_RELAY_KEY: 'relay-test' };
    const relay = (key, recipients) => new Request('https://apple-inbound.test/slack-relay', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Relay-Key': key },
        body: JSON.stringify({ text: 'Duckworth electric', recipients }),
    });

    it('paused: answers 200 paused to Kevin and Roy and posts nothing', async () => {
        const r = recorder();
        const res = await handleSlackRelay(relay('relay-test', ['kevin@runpreneur.org.uk', 'roy.lavin1978@gmail.com']), { ...env, SLACK_PAUSED: PAUSED });
        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({ ok: true, paused: true, sent: [] });
        expect(r.calls).toHaveLength(0);
    });

    it('paused: a wrong key is still refused, and a stranger still bounces', async () => {
        recorder();
        const bad = await handleSlackRelay(relay('wrong', ['kevin@runpreneur.org.uk']), { ...env, SLACK_PAUSED: PAUSED });
        expect(bad.status).toBe(401);
        const stranger = await handleSlackRelay(relay('relay-test', ['someone@example.com']), { ...env, SLACK_PAUSED: PAUSED });
        expect(stranger.status).toBe(400);
    });

    it('control, not paused: the message is posted', async () => {
        const r = recorder();
        const res = await handleSlackRelay(relay('relay-test', ['kevin@runpreneur.org.uk']), env);
        expect(res.status).toBe(200);
        expect(r.slackWrites()).toHaveLength(1);
    });
});

describe('the Apple Watch new-task notice (apple-inbound)', () => {
    it('paused: posts nothing', async () => {
        const r = recorder();
        vi.spyOn(console, 'log').mockImplementation(() => {});
        await notifySlack({ SLACK_BOT_TOKEN: 'xoxb-test', SLACK_PAUSED: PAUSED }, 'New task from Apple Watch');
        expect(r.calls).toHaveLength(0);
        vi.restoreAllMocks();
    });
    it('control, not paused: the notice is posted', async () => {
        const r = recorder();
        await notifySlack({ SLACK_BOT_TOKEN: 'xoxb-test' }, 'New task from Apple Watch');
        expect(r.slackWrites()).toHaveLength(1);
    });
});

describe('09:00 CEO brief (money-confidence-daily)', () => {
    // No PROXY binding, so the CEO layer fails and the fallback path runs: the
    // path that, unpaused, still sends the money DM. Paused, it must store the
    // row (Home shows it; the later firings read it) and send nothing.
    const env = { SLACK_BOT_TOKEN: 'xoxb-test', AIRTABLE_PAT: 'pat-test', TRIGGER_KEY: 'k' };
    const send = () => new Request('https://money.test/?mode=send&key=k');
    const BRIEFS = 'tblIxbzDSOCI5hqJn';

    it('paused: stores the brief row, says nothing was sent, and posts nothing', async () => {
        const r = recorder();
        vi.spyOn(console, 'error').mockImplementation(() => {});
        vi.spyOn(console, 'log').mockImplementation(() => {});
        const res = await moneyWorker.fetch(send(), { ...env, SLACK_PAUSED: PAUSED });
        expect(r.calls.filter(c => c.url.includes('slack.com'))).toHaveLength(0);
        const stored = r.calls.filter(c => c.url.includes(BRIEFS) && c.method !== 'GET');
        expect(stored.length).toBeGreaterThan(0);
        // Home shows this row: it must not claim a message went out.
        expect(stored.map(c => c.body).join(' ')).toMatch(/Slack is paused, so nothing was sent/);
        expect(stored.map(c => c.body).join(' ')).not.toMatch(/was sent instead/);
        expect(await res.json()).toMatchObject({ ok: true, sent: false, paused: true });
        vi.restoreAllMocks();
    });

    it('paused: the brief is still stored with no Slack token at all', async () => {
        const r = recorder();
        vi.spyOn(console, 'error').mockImplementation(() => {});
        vi.spyOn(console, 'log').mockImplementation(() => {});
        const res = await moneyWorker.fetch(send(), { AIRTABLE_PAT: 'pat-test', TRIGGER_KEY: 'k', SLACK_PAUSED: PAUSED });
        expect(res.status).toBe(200);
        expect(r.calls.some(c => c.url.includes(BRIEFS) && c.method !== 'GET')).toBe(true);
        vi.restoreAllMocks();
    });

    it('control, not paused: the fallback money DM is posted', async () => {
        const r = recorder();
        vi.spyOn(console, 'error').mockImplementation(() => {});
        await moneyWorker.fetch(send(), env);
        expect(r.slackWrites().length).toBeGreaterThan(0);
        expect(r.calls.filter(c => c.url.includes(BRIEFS) && c.method !== 'GET').map(c => c.body).join(' ')).toMatch(/was sent instead/);
        vi.restoreAllMocks();
    });

    // scheduled() inside the London window (Wed 16 Dec 2026, 09:00), with Airtable
    // failing every read, is the path that reaches alertFailure.
    async function failingMorning(extraEnv) {
        const calls = [];
        vi.spyOn(console, 'error').mockImplementation(() => {});
        vi.spyOn(console, 'log').mockImplementation(() => {});
        vi.stubGlobal('fetch', vi.fn(async (input, init = {}) => {
            const url = String(input instanceof Request ? input.url : input);
            calls.push({ url, method: init.method || 'GET' });
            if (url.includes('api.airtable.com')) return new Response('{}', { status: 500 });
            return new Response(JSON.stringify({ ok: true, user: { id: 'U0TEST' }, channel: 'D0TEST', ts: '1.0' }), { status: 200 });
        }));
        const waits = [];
        await moneyWorker.scheduled({ scheduledTime: Date.parse('2026-12-16T09:00:00Z') }, { ...env, ...extraEnv },
            { waitUntil: (p) => waits.push(p.catch(() => {})) });
        await Promise.all(waits);
        vi.restoreAllMocks();
        return calls;
    }

    it('paused: a failure alert is not sent either', async () => {
        const calls = await failingMorning({ SLACK_PAUSED: PAUSED });
        expect(calls.filter(c => c.url.includes('slack.com'))).toHaveLength(0);
    });

    it('control, not paused: the failure alert is posted', async () => {
        const calls = await failingMorning({});
        expect(calls.filter(c => SLACK_WRITES.test(c.url)).length).toBeGreaterThan(0);
    });
});
