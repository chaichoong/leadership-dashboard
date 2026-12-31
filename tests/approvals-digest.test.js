// The 08:00 approvals digest replaced Kevin's per-task Slack cards
// (his ruling, 1 Sep 2026: 20+ cards a day buried the phone and stopped being
// read). These tests hold the new contract:
//   1. Kevin's lane gets NO per-task card, ever — postPending skips it.
//   2. He gets ONE digest DM in the 08:00 London hour, deduped via KV, silent
//      on a zero-pending morning.
//   3. Mica's lane still gets full cards — her machinery is untouched.
// If a future change quietly re-enables Kevin's cards, the first test fails.

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { londonParts, buildDigestText, handledLine, handledKinds, HANDLED_FORMULA, contentLine, buildContentOnlyText, CONTENT_REPORT_KEY, billsLine, BILLS_KEY } from '../scripts/slack-automation/approvals.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SRC = readFileSync(join(ROOT, 'scripts/slack-automation/approvals.js'), 'utf8');

describe('Kevin gets no per-task cards', () => {
    it('postPending skips his lane before any Slack call', () => {
        const fn = SRC.match(/async function postPending\(env[\s\S]*?\n\}/);
        expect(fn).not.toBeNull();
        const kevinSkip = fn[0].indexOf("if (approver.key === 'kevin') { kevinHeld++; continue; }");
        const firstPost = fn[0].indexOf('SLACK.post');
        expect(kevinSkip, 'the kevin-lane skip must exist in postPending').toBeGreaterThan(-1);
        expect(kevinSkip, 'the skip must come before the card is posted').toBeLessThan(firstPost);
    });
    it('his skipped rows cannot starve Mica: read wide, cap the posts', () => {
        // Kevin's rows never get a Slack TS, so they match the unposted
        // formula forever. Reading only MAX_POSTS_PER_RUN rows let ten of his
        // rows occupy the whole page and silently stop Mica's cards (review
        // finding, 1 Sep 2026). The read must be far wider than the post cap.
        const fn = SRC.match(/async function postPending\(env[\s\S]*?\n\}/)[0];
        expect(fn).toMatch(/queryTasks\(env, [\s\S]*?, 200\)/);
        expect(fn).toContain('if (posted >= MAX_POSTS_PER_RUN) break;');
        expect(fn, 'held-back rows must be visible in the log').toContain('kevin-lane pending without cards');
    });
    it('queryTasks follows the offset token instead of capping at one page', () => {
        const fn = SRC.match(/async function queryTasks\(env[\s\S]*?\n\}/)[0];
        expect(fn).toMatch(/data\.offset/);
        expect(fn).toMatch(/while \(offset/);
    });
    it('the sweep still posts, reconciles and reads reactions for live cards (Mica + legacy)', () => {
        expect(SRC).toMatch(/phase\('post', \(\) => postPending/);
        expect(SRC).toMatch(/phase\('reconcile', \(\) => reconcileDecidedElsewhere/);
        expect(SRC).toMatch(/phase\('reactions', \(\) => processResponses/);
    });
});

describe('the 08:00 digest', () => {
    it('runs as a sweep phase', () => {
        expect(SRC).toMatch(/phase\('digest', \(\) => postKevinDigest/);
    });
    it('the hour lives in code in Europe/London, never in the cron', () => {
        // Same rule as the CEO brief: Cloudflare crons are UTC and its week
        // starts on Sunday, so local-time decisions belong in the worker.
        expect(SRC).toMatch(/timeZone: 'Europe\/London'/);
        expect(SRC).toMatch(/if \(hour !== 8\) return 0;/);
    });
    it('londonParts reads the London clock through both halves of the year', () => {
        // GMT: 08:30 UTC is 08:30 London.
        expect(londonParts(new Date('2026-01-15T08:30:00Z')).hour).toBe(8);
        // BST: 07:30 UTC is 08:30 London — a UTC-hour gate would miss this.
        expect(londonParts(new Date('2026-07-15T07:30:00Z')).hour).toBe(8);
        expect(londonParts(new Date('2026-07-15T08:30:00Z')).hour).toBe(9);
        expect(londonParts(new Date('2026-01-15T08:30:00Z')).date).toBe('2026-01-15');
    });
    it('sends once per London day via a KV marker, written even on a quiet morning', () => {
        expect(SRC).toMatch(/apv-digest-\$\{date\}/);
        // The marker write sits OUTSIDE the "anything pending" branch, so a
        // task arriving at 08:40 waits for tomorrow rather than pinging him.
        expect(SRC).toMatch(/env\.STATE\.put\(kvKey, mine\.length \? 'sent' : 'content-only'/);
    });
    // Kevin, 15 Sep 2026: the publishing report reaches him every morning, approvals or not.
    it('carries the content publishing line, and a quiet approvals morning still sends it', () => {
        const now = new Date('2026-09-16T07:00:00Z');
        const row = { fields: { Detail: 'Content: NOTHING went out yesterday. Today: nothing approved to publish. No episode cards wait for you.', Updated: '2026-09-16T06:15:00.000Z' } };
        const line = contentLine(row, now);
        expect(line).toContain('NOTHING went out yesterday');
        expect(line).toContain('#publishing');
        expect(buildDigestText(2, ['A', 'B'], 'u', false, [], 0, line)).toContain('NOTHING went out yesterday');
        expect(buildContentOnlyText(line)).toMatch(/^\*No approvals wait for you today\.\*/);
        const fn = SRC.match(/async function postKevinDigest\(env[\s\S]*?\n\}/)[0];
        expect(fn).toMatch(/buildContentOnlyText\(content, blockers, bills\)/);
        expect(fn).not.toMatch(/staying quiet/);
    });
    // Kevin, 30 Nov 2026: he hears of every new bill the day it lands. The line always speaks.
    it('carries the new bills line whether or not approvals wait', () => {
        const now = new Date('2026-12-01T08:00:00Z');
        const fresh = { fields: { Detail: '1 new bill: Oak & <b>Ash</b>, £90.00, due 4 Dec.', Updated: '2026-12-01T06:31:00.000Z' } };
        const line = billsLine(fresh, now);
        expect(line).toContain('Oak &amp; &lt;b&gt;Ash&lt;/b&gt;, £90.00');
        expect(line).toContain('#invoices');
        expect(line).not.toMatch(/has stopped/);
        expect(buildDigestText(1, ['A'], 'u', false, [], 0, '', '', line)).toContain(line);
        expect(buildContentOnlyText('', '', line)).toContain(line);
        const fn = SRC.match(/async function postKevinDigest\(env[\s\S]*?\n\}/)[0];
        expect(fn).toMatch(/billsLine\(await readEstateRow\(env, BILLS_KEY, log\)\)/);
        expect(fn).toMatch(/handled, content, blockers, bills\)/);
        expect(BILLS_KEY).toBe('payment-run-new-bills');
    });
    it('says so when the new bills row is unreadable, missing, empty or stale', () => {
        const now = new Date('2026-12-01T08:00:00Z');
        expect(billsLine(undefined, now)).toMatch(/could not be read this morning/);
        expect(billsLine(null, now)).toMatch(/No new bills report has been written yet/);
        expect(billsLine({ fields: { Updated: '2026-12-01T06:31:00.000Z' } }, now)).toMatch(/has been written yet/);
        expect(billsLine({ fields: { Detail: 'No new bills', Updated: '2026-11-30T05:00:00.000Z' } }, now))
            .toMatch(/27 hours ago: the payment list check has stopped/);
        expect(billsLine({ fields: { Detail: 'No new bills' } }, now)).toMatch(/at an unknown time/);
    });
    it('says so when the report is stale, missing or unreadable, never skips it', () => {
        const now = new Date('2026-09-16T07:00:00Z');
        expect(contentLine({ fields: { Detail: 'x', Updated: '2026-09-14T06:00:00.000Z' } }, now)).toMatch(/49 hours ago: the content publisher has stopped/);
        expect(contentLine(null, now)).toMatch(/No content publishing report has been written yet/);
        expect(contentLine(undefined, now)).toMatch(/could not be read this morning/);
        expect(contentLine({ fields: { Detail: '<b>&', Updated: '2026-09-16T06:00:00.000Z' } }, now)).toContain('&lt;b&gt;&amp;');
        // written 20:15 London the evening before, and the 07:15 run did not happen: said, not passed off as today's
        const old = contentLine({ fields: { Detail: 'Content: Episode 2057 out', Updated: '2026-09-15T19:15:00.000Z' } }, now);
        expect(old).toMatch(/this morning's update has not run/);
        expect(contentLine({ fields: { Detail: 'x', Updated: '2026-09-16T06:15:00.000Z' } }, now)).not.toMatch(/has not run/);
    });
    it('claims the day before posting and releases the claim when the post fails', () => {
        const fn = SRC.match(/async function postKevinDigest\(env[\s\S]*?\n\}/)[0];
        const firstPost = fn.indexOf('slack(env, SLACK.post');
        expect(fn.indexOf('await claim()')).toBeGreaterThan(-1);
        expect(fn.indexOf('await claim()')).toBeLessThan(firstPost);
        expect(fn.lastIndexOf('await claim()')).toBeLessThan(fn.lastIndexOf('slack(env, SLACK.post'));
        expect((fn.match(/await release\(\); return -1;/g) || []).length).toBe(2);
        expect((fn.match(/catch \(e\) \{ res = \{ ok: false/g) || []).length, 'a post that throws must release the claim, or no digest goes out that day').toBe(2);
        expect(CONTENT_REPORT_KEY).toBe('content-publishing');
    });
    it('fails CLOSED when the KV binding is missing', () => {
        // Falling through without send-once memory means a DM every minute
        // for the whole hour — the exact flood the digest exists to end.
        expect(SRC).toMatch(/if \(!env\.STATE\) \{ log\.push\('digest SKIPPED: STATE KV binding missing/);
    });
    it('counts the SAME population as the dashboard queue it links to', () => {
        // APV_QUEUE_FORMULA in os/agents/index.html requires Sent For
        // Approval By; a digest without that clause counts items the page
        // cannot show, and Kevin can never find the difference.
        const digest = SRC.match(/async function postKevinDigest[\s\S]*?\n\}/)[0];
        expect(digest).toContain("LEN({Sent For Approval By}&'')>0");
        const dashboard = readFileSync(join(ROOT, 'os/agents/index.html'), 'utf8');
        expect(dashboard).toContain("LEN({Sent For Approval By}&'')>0");
    });
    it('a zero count is only trusted after a control read proves the field works', () => {
        // A broken value comparison returns 200 OK and zero rows — identical
        // to an empty queue — and quiet-zero then locks in for the day.
        const digest = SRC.match(/async function postKevinDigest[\s\S]*?\n\}/)[0];
        expect(digest).toContain('digest CONTROL FAILED');
    });
    it('long agent task names cannot kill the one message of the day', () => {
        // Slack rejects the whole message if a block passes ~3000 chars.
        const digest = SRC.match(/async function postKevinDigest[\s\S]*?\n\}/)[0];
        expect(digest).toMatch(/esc\(truncate\(t\.name, 120\)\)/);
        const build = SRC.match(/export function buildDigestText[\s\S]*?\n\}/)[0];
        expect(build).toMatch(/truncate\([\s\S]*2900\)/);
        // And a capped read says so rather than presenting the cap as truth.
        expect(buildDigestText(500, ['A', 'B', 'C'], 'u', true)).toContain('*500+ items');
    });
    it('says the count, the top names, and where to decide — nothing else', () => {
        const url = 'https://example.test/queue';
        const one = buildDigestText(1, ['Pay the licence fee'], url);
        expect(one).toContain('*1 item waiting for your approval.*');
        expect(one).toContain('• Pay the licence fee');
        expect(one).toContain(url);
        const five = buildDigestText(5, ['A', 'B', 'C', 'D', 'E'], url);
        expect(five).toContain('*5 items waiting for your approval.*');
        expect(five).toContain('…and 2 more.');
        expect(five).not.toContain('• D');
        expect(five).toContain('Nothing has been sent or actioned');
    });
    it('links the dashboard approvals tab, which is where decisions happen now', () => {
        expect(SRC).toContain('os/agents/index.html#tab=approvals');
    });
});

// Kevin's ruling, 4 Sep 2026: a task waiting on a site sign-in is a wait, not
// a decision. The morning digest names the sites so the sitting is one visit.
import { signInsWaiting } from '../scripts/slack-automation/approvals.js';
describe('the digest names the sign-ins waiting', () => {
    const tasks = [
        { agentOutput: 'Verified from the register.\nSIGN-IN NEEDED: Companies House WebFiling (https://ewf.companieshouse.gov.uk/seclogin?tc=1)' },
        { agentOutput: 'SIGN-IN NEEDED: Pingen (https://app.pingen.com/)\n' },
        { agentOutput: 'Prepared letter.\nsign-in needed: companies house webfiling' },
        { agentOutput: 'A normal draft with no sign-in line.' },
        // The unverified aside a submit appends when the session walk could not run (15 Sep 2026).
        { agentOutput: 'SIGN-IN NEEDED: Pingen (https://app.pingen.com/) — (unverified: profile busy)\n\n**Carrying this out will involve:** nothing yet.' },
    ];
    it('groups by site, most waiting first, case-insensitively', () => {
        expect(signInsWaiting(tasks)).toEqual([{ site: 'Companies House WebFiling', n: 2 }, { site: 'Pingen', n: 2 }]);
    });
    it('says how many of the items are sign-ins and names the sites', () => {
        const text = buildDigestText(4, ['a', 'b', 'c', 'd'], 'https://x', false, signInsWaiting(tasks));
        expect(text).toMatch(/4 of them just need you signed in/);
        expect(text).toMatch(/Companies House WebFiling \(2\), Pingen \(2\)/);
        expect(text).toMatch(/Sign in to all/);
    });
    it('says nothing about sign-ins when none are waiting', () => {
        expect(buildDigestText(2, ['a', 'b'], 'https://x', false, [])).not.toMatch(/signed in/);
    });
});

// Level A (Kevin's ruling, 7 Sep 2026): what ran without a card is NAMED in
// the same message, so a suppression is never silent. The count comes from
// the dispatcher's Notes marker, modified in the last 24 hours.
describe('the digest counts what was handled without Kevin', () => {
    it('reads the dispatcher\'s marker over the last 24 hours', () => {
        expect(HANDLED_FORMULA).toContain("FIND('HANDLED WITHOUT YOU', {Notes})");
        expect(HANDLED_FORMULA).toMatch(/LAST_MODIFIED_TIME\(\), DATEADD\(NOW\(\), -24, 'hours'\)/);
        expect(SRC).toMatch(/handled = handledKinds\(\(await queryTasks\(env, HANDLED_FORMULA, DIGEST_MAX\)\)\.map\(taskView\)\)/);
    });
    // Since PR #925 a status update with nothing to approve is handled without him too. The sentence
    // used to name a fixed list (closes, diary entries, Roy handovers) whatever was counted, so on a
    // morning of status updates it named three things that had not happened and not the one that had.
    it('names each kind it counted, status updates included, from the category on each task\'s newest stamp', () => {
        const stamp = (cat) => `[14 Nov 2026 09:00 — agent-dispatch] HANDLED WITHOUT YOU (${cat}): x.`;
        const tasks = [
            { notes: stamp('close: duplicate') },
            { notes: stamp('close: already handled') },
            { notes: stamp('status update') },
            { notes: stamp('close: duplicate') + '\n' + stamp('status update') },   // the newest stamp decides
            { notes: stamp('status update') },
            { notes: stamp('pass to Roy') },
            { notes: stamp('roy answer') },
            { notes: stamp('quote request') },
            { notes: stamp('something new') },
        ];
        const kinds = handledKinds(tasks);
        expect(kinds).toMatchObject({ total: 9, closed: 2, status: 3, roy: 1, royAnswer: 1, sent: 1, other: 1 });
        const text = buildDigestText(2, ['a', 'b'], 'https://x', false, [], kinds);
        expect(text).toContain("*9 things handled without you* since yesterday's message: 2 closed, 3 status updates "
            + 'with nothing to approve, 1 passed to Roy, 1 answered for Roy, 1 sent under a standing rule, 1 other. '
            + 'Check or reverse them here:');
        expect(text).not.toMatch(/diary/);
        expect(handledLine(handledKinds([{ notes: stamp('status update') }]))).toMatch(
            /\*1 thing handled without you\* since yesterday's message: 1 status update with nothing to approve\./);
        expect(handledLine(handledKinds([]))).toBe('');
        expect(text).not.toMatch(/—/);
    });
    it('names the count and where to reverse them', () => {
        const text = buildDigestText(2, ['a', 'b'], 'https://x', false, [], 3);
        expect(text).toMatch(/\*3 things handled without you\*/);
        expect(text).toMatch(/#tab=checks/);
        expect(handledLine(1)).toMatch(/1 thing handled/);
    });
    it('says nothing when nothing was handled', () => {
        expect(buildDigestText(2, ['a', 'b'], 'https://x', false, [])).not.toMatch(/handled without you/);
        expect(handledLine(0)).toBe('');
    });
    it('a failed count is logged as unknown, never as a clean zero', () => {
        expect(SRC).toMatch(/handled-without-you count FAILED/);
    });
});
