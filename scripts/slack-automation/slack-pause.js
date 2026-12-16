// slack-pause.js — the one switch that stops every Slack message the estate sends.
// =====================================================================
//
// WHY (Kevin, 16 Dec 2026): "Let's stop all of the Slack notifications at the
// moment because they're no longer being used." He no longer reads the 09:00
// CEO brief or the 08:00 approvals count, never read the Duckworth electric
// balances, and chose "Everyone" when asked whether Roy's and the
// contractors' messages stop too. Brain: Decisions/2026-12-16 Slack paused
// for everyone.
//
// HOW: every Worker that holds SLACK_BOT_TOKEN (contractor-bot,
// money-confidence-daily, slack-notify, apple-inbound) carries the plain var
// SLACK_PAUSED in its wrangler config. While it is set, each one drops the
// message at its last hop and answers its caller "paused", never an error:
// an error makes the padel page, the allowance alert and the dashboard's
// notification catch-up retry, and a retry loop against a paused Slack is
// work for nothing.
//
// The value is the date and who ruled, so the config says why it is set.
// Blank, "0", "false", "no" or "off" means Slack is ON. To turn Slack back
// on, blank the var in all four configs and redeploy all four: one Worker
// left paused is a sender that silently stops.
//
// Nothing else changes while paused: the CEO brief is still written and
// stored (Home shows it), approvals still wait in the dashboard queue, and
// Slack lookups that send nothing still work.

const OFF_WORDS = new Set(['', '0', 'false', 'no', 'off']);

export function slackPaused(env) {
    const v = String((env && env.SLACK_PAUSED) || '').trim().toLowerCase();
    return !OFF_WORDS.has(v);
}

// What a paused sender logs and returns, in one wording, so the Workers Logs
// for all four read the same way.
export function pausedNote(what) {
    return `Slack is paused (SLACK_PAUSED): ${what} not sent`;
}
