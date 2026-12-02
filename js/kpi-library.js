// KPI Library — ADMIN ONLY tab (Leadership section).
//
// The catalogue of ready-made KPI templates a client picks from when their
// leadership dashboard is built. Seeded 1 Aug 2026 from a full harvest of
// every metric this platform already computes (docs/kpi-library-spec.md is
// the source of truth for the seed; this page renders it and enriches it
// with what is LIVE right now from the Projects table).
//
// ADMIN ONLY: this tab must never appear in a client tenant's shell. Today
// the whole GitHub Pages build is Kevin's private admin build, so hiding is
// inherent; the `adminOnly: true` flag on the PAGE_REGISTRY entry is the
// contract the Supabase migration must honour when real client shells exist.
//
// KPI_LIBRARY below is THE CANONICAL LIBRARY (the spec doc holds rationale).
// Three things keep it honest: the health check on this page flags any live
// KPI without a template on every open; the daily kpi-library-coverage
// invariant (scripts/check-data-invariants.py, run by the prod sweep) does
// the same without needing a browser and PARSES THIS ARRAY — keep the
// `name:`/`how:` single-quoted literal format or its parser fails loudly;
// and the CLAUDE.md rule requires new KPI compute code to ship its library
// entry in the same commit.

// ── The ten computation shapes ──────────────────────────────────────────
const KPI_SHAPES = [
    { id: 'T1',  name: 'Sum of transactions',        blanks: 'category · business · window · signed' },
    { id: 'T2',  name: 'Sum A minus sum B',          blanks: 'two sum configs · window' },
    { id: 'T3',  name: 'Count of matching records',  blanks: 'table · filters · date bounds' },
    { id: 'T4',  name: 'Ratio × 100',                blanks: 'numerator · denominator' },
    { id: 'T5',  name: 'Sum of a field',             blanks: 'table · field · filters' },
    { id: 'T6',  name: 'Funnel-stage count',         blanks: 'status field · ordered stages · threshold' },
    { id: 'T7',  name: 'Task completion on project', blanks: 'project (auto) · optional name match' },
    { id: 'T8',  name: 'Age / staleness',            blanks: 'date field · filters · max or average' },
    { id: 'T9',  name: 'Balance snapshot sum',       blanks: 'account set (tenant setting)' },
    { id: 'T10', name: 'Target wrapper',             blanks: 'any shape · target · direction · bands' },
];

// ── The seed library ────────────────────────────────────────────────────
// status: 'live' = running with compute code on Kevin's projects today;
//         'ready' = shape proven elsewhere in the platform, template is a lift;
//         'setting' = needs a per-tenant setting first (the de-Kevin list);
//         'blocked' = known defect must be fixed before a client ever sees it;
//         'retired' = no longer shown as its own number on any dashboard (15 Oct 2026). The
//                     entry stays, with the date and what replaced it at the end of `how`,
//                     so the reasoning is never lost. Never delete a retired entry.
const KPI_LIBRARY = [
    // Tier 1 — generic core (ships with the spine)
    { tier: 1, group: 'Money', name: 'Monthly Recurring Revenue', shape: 'T1', status: 'live',
      how: 'Fixed-income category for the business, calendar month, signed so refunds net off.' },
    { tier: 1, group: 'Money', name: 'Revenue (period)', shape: 'T1', status: 'ready',
      how: 'Revenue categories over a chosen window. Same engine as the P&L revenue line.' },
    { tier: 1, group: 'Money', name: 'Cash collected', shape: 'T1', status: 'live',
      how: 'Revenue category + business inside the quarter. The "first cash through the door" KPI.' },
    { tier: 1, group: 'Money', name: 'Operating cushion (cash)', shape: 'T2', status: 'live',
      how: 'Income sums minus cost-linked sums over a rolling 31 days, reversal-aware.' },
    { tier: 1, group: 'Money', name: 'Monthly fixed costs', shape: 'T5', status: 'ready',
      how: 'Expected amount over active cost records — the AP Fixed headline.' },
    { tier: 1, group: 'Money', name: 'Net profit and margins', shape: 'T2', status: 'setting',
      how: 'P&L section sums. Needs the per-tenant chart-of-accounts mapping (today the section lists are hardcoded to Kevin\'s sub-categories).' },
    { tier: 1, group: 'Money', name: 'Cash balance', shape: 'T9', status: 'setting',
      how: 'Sum of chosen account balances. Needs the per-tenant account set (today two account record IDs are hardcoded).' },
    { tier: 1, group: 'Money', name: 'Safe to act today', shape: 'T2', status: 'setting',
      how: 'Balance minus protective floor minus uncovered costs. Flagship number; account set, wages float and reliability haircut become tenant settings.' },
    { tier: 1, group: 'Money', name: 'Outstanding / overdue invoices', shape: 'T5', status: 'ready',
      how: 'Sum and count over unpaid outbound invoices, overdue split by due date.' },
    { tier: 1, group: 'Money', name: 'Average days overdue', shape: 'T8', status: 'ready',
      how: 'Mean age past due across overdue invoices.' },
    { tier: 1, group: 'Work', name: 'Task completion %', shape: 'T7', status: 'live',
      how: 'Completed over total tasks on the project. Warning from the Q2 close: self-referential as a definition of done — pair it with an external-outcome KPI.' },
    { tier: 1, group: 'Work', name: 'Completed tasks (name-matched)', shape: 'T7', status: 'live',
      how: 'Counts completed tasks whose name matches a phrase — "rehearsal", "pack". Moves on its own when the team completes real work.' },
    { tier: 1, group: 'Work', name: 'Active / overdue task counts', shape: 'T3', status: 'ready',
      how: 'Open tasks, optionally overdue-only, for a project or the whole business.' },
    { tier: 1, group: 'Work', name: 'Work done by AI %', shape: 'T4', status: 'live',
      how: 'Estimated minutes of AI work over estimated minutes of all work, on tasks completed in the window. Time-weighted, never task counts: fifty 15-minute triages is not one 8-hour build. AI work means an agent on Team Member (agents cannot hold the Assignee collaborator field) OR work an agent raised that the owner approved first time — but NEVER work the owner sent back, which is the owner\'s hour however the links read. Publish coverage (share of completed tasks carrying a time estimate) beside it; the number is only as good as that, and completed tasks must be swept for estimates or they are invisible to both sides.' },
    { tier: 1, group: 'Work', name: 'AI hours + labour cost saved', shape: 'T5', status: 'live',
      how: 'The money view of the same engine as Work done by AI %: AI minutes on completed tasks (identical counting rules — Team Member agent OR approved first time, never sent-back work) × a fully-loaded hourly wage rate, shown as a rolling 30 days and a since-AI-go-live total plus a full-time-equivalent framing. The rate and the go-live date are constants today (Kevin: £17.50/hr, 1 Jun 2026) and become per-tenant settings — every client has their own wage cost and their own start date. Whole pounds only; pence on an estimate is false precision.' },
    { tier: 1, group: 'Work', name: 'Team utilisation %', shape: 'T4', status: 'setting',
      how: 'Allocated hours over capacity. BLOCKED on moving capacity out of localStorage into a tenant settings table.' },
    { tier: 1, group: 'Sales & growth', name: 'Prospects contacted', shape: 'T6', status: 'live',
      how: 'Prospects whose status has reached the contact stage or beyond in an ordered funnel.' },
    { tier: 1, group: 'Sales & growth', name: 'Funnel stage counts + conversion', shape: 'T4', status: 'ready',
      how: 'Counts per funnel stage plus found-to-call rate.' },
    { tier: 1, group: 'Sales & growth', name: 'Calls booked / attended', shape: 'T3', status: 'ready',
      how: 'The north-star pattern from the content playbook: judged on attended, not impressions.' },
    { tier: 1, group: 'Sales & growth', name: 'Pipeline value by stage', shape: 'T5', status: 'ready',
      how: 'Sum of deal values per CRM stage (Supabase side).' },
    { tier: 1, group: 'AI workforce', name: 'Agent accuracy %', shape: 'T4', status: 'setting',
      how: 'Per agent per task type, 20-decision bar. Must standardise on the ONE shared module — the platform currently holds three competing accuracy definitions.' },
    { tier: 1, group: 'AI workforce', name: 'Approvals waiting', shape: 'T3', status: 'ready',
      how: 'Tasks sitting at Status Approval — work an agent prepared that awaits a human yes.' },
    { tier: 1, group: 'AI workforce', name: 'AI agents live', shape: 'T3', status: 'ready',
      how: 'Register role agents at Status Live plus workflow agents in the live state, with register-linked workflows counted ONCE (AgentAccuracy.countAgents — the dashboard card and the Systemisation badge use the same subtraction). Live agents show their Metric Score against their Score Metric target.' },
    // The AI Team section of the Leadership Dashboard (Kevin, 9 Oct 2026; brain Decisions/2026-10-09).
    // Computed on the Mac by scripts/estate-status.py into the ai-team-health and agent-blockers rows.
    { tier: 1, group: 'AI workforce', name: 'Agent work in vs out', shape: 'T3', status: 'retired',
      how: 'Open tasks owned by an AI agent, split into parts that add up to the total: live (due now, not yet carried out), waiting for approval, waiting on a reply (the approved action is done, the task stays open for the answer, and no wall is open on it), scheduled for later (including approvals put off to a later date) and, shown only when there are any, tasks on no board. The headline is the live count. Stuck counts only agent tasks that should have moved and did not (scripts/loop-health.py), leaving out tasks the dispatcher holds under a lead task on purpose, plus any reply waited on for more than 14 days. Then agent tasks created against agent tasks done in the last 7 days: more in than done means work is piling up. Retired 15 Oct 2026: replaced on the dashboard by the Is the AI team healthy? panel; the split now sits inside Everything\'s moving and the 7-day counts are Agents are on top of their work.' },
    { tier: 1, group: 'AI workforce', name: 'Defect queue in vs out', shape: 'T3', status: 'retired',
      how: 'Open findings (scripts/findings.py BACKLOG: open, claimed, pending), each problem counted once: a repeat merged into the first report (findings.py dupe) is never open and never filed or fixed in its own right. Split into code (a repo change fixes it) and not code (no code change can close it, so it is moved to a task: findings.py close --outcome tasked). Refused, unread: findings the per-filer cap turned away into the overflow log that nobody has promoted, dismissed or folded in. Over the last 7 days, distinct findings filed against findings fixed (landed in a merged PR). Rejected findings carry no close time, so they are not counted as cleared. Retired 15 Oct 2026: replaced on the dashboard by the Is the AI team healthy? panel; its numbers now sit inside No bugs or errors.' },
    { tier: 1, group: 'AI workforce', name: 'Robots blocked (bottleneck)', shape: 'T3', status: 'retired',
      how: 'Open blocker walls from the half-hourly sweep (agent-dispatch.py blockers), grouped by kind: TOOL waits on a code fix, KEVIN on a step only he can do, SIGN-IN and SITE on him. The card names the biggest kind and how many need Kevin; red when a wall is 3 days old or a task closed while blocked. Retired 15 Oct 2026: replaced on the dashboard by the Is the AI team healthy? panel; the count by kind now sits inside No bottlenecks, which counts walls past their own clock.' },
    { tier: 1, group: 'AI workforce', name: 'Fix-of-a-fix rate', shape: 'T4', status: 'retired',
      how: 'scripts/rework-rate.py over 14 days: fixes that changed lines another fix wrote in the 7 days before, over all fixes (a commit title starting "fix"). Baseline 32% (36 of 111, 30 days to 28 Sep 2026). The one number Kevin judges the estate by; lower is better. Retired 15 Oct 2026: replaced on the dashboard by the Is the AI team healthy? panel; the rate now sits inside No bugs or errors.' },
    // The "Is the AI team healthy?" panel (Kevin, 15 Oct 2026): fourteen questions in three groups and
    // one verdict. Judged on the Mac by scripts/ai_team_health.py into the ai-team-verdict row; every
    // line goes grey ("Can't tell") when its source cannot be read, is missing or is stale, never green.
    { tier: 1, group: 'AI workforce', name: 'Emails cleared (old inbox mail)', shape: 'T3', status: 'live',
      how: 'Inbox mail older than 2 days still in the inbox after the last triage run, counted by the triage script from its own scan, never from its prose. Green 0, amber 1 to 5, red over 5 or when the last scheduled run did not start, failed, or wrote no end line within its own run limit (its slot record is written before it runs, so it is never trusted alone). A cut-off inbox listing makes the count a floor and is never green.' },
    { tier: 1, group: 'AI workforce', name: 'Email tasks waiting for a draft', shape: 'T8', status: 'live',
      how: 'Open inbound tasks an AI agent owns, due now, with no draft and no card, made more than 1 working day ago (weekends do not count). Walled tasks and tasks held under a lead task are left out. Green 0, amber 1 to 3, red over 3.' },
    { tier: 1, group: 'AI workforce', name: 'Live work stuck with nothing blocking it', shape: 'T4', status: 'live',
      how: 'Agent tasks on the not-moving list minus every task with an open wall (so a wall is never counted here and as a bottleneck), as a share of live agent work. Green 10% or less, amber up to 25%, red above.' },
    { tier: 1, group: 'AI workforce', name: 'Blocked tasks past their limit', shape: 'T8', status: 'live',
      how: 'Open walls older than their own clock, the task manager\'s clock: a sign-in 1 day, a code fix or the owner\'s own step 3 days. A wall nothing can date counts as past it. Green 0, amber 1 to 3, red over 3.' },
    { tier: 1, group: 'AI workforce', name: 'Approved work not carried out in 24 hours', shape: 'T8', status: 'live',
      how: 'Approved hand-backs still on the dispatcher\'s own carry-out list more than 24 hours after the approval. Read from the dispatcher\'s queue, so work carried out and kept open for a reply, or resting on a wall, is never counted. Green 0, amber 1 or 2, red over 2.' },
    { tier: 1, group: 'AI workforce', name: 'Agents idle with live work', shape: 'T3', status: 'live',
      how: 'AI agents that have held live, unwalled work for a day and did nothing in the last 24 hours: no run action, no completion, no note of their own. Green 0, amber 1, red 2 or more. Shown as "N idle, M of T worked today", so the number the trend compares is in the answer.' },
    { tier: 1, group: 'AI workforce', name: 'Scheduled jobs failing or blocked', shape: 'T3', status: 'live',
      how: 'Rows on the job status board whose last run failed or was blocked (an expired sign-in, no network, the drive unreadable, the lock lost, stopped for running too long), named in plain words. A Claude limit stop is the allowance line\'s, and the blocked-tasks report is the bottleneck line\'s. Green 0, amber 1 or 2, red 3 or more. When part of the board cannot be read, what is known shows in its colour as "at least N (partly read)"; grey only when nothing is known.' },
    { tier: 1, group: 'AI workforce', name: 'Open code problems against a week ago', shape: 'T3', status: 'live',
      how: 'Open code findings now against a week ago on TODAY\'S rules: each finding\'s status as it stood 7 days ago, leaving out any since merged as a repeat and using today\'s code or not-code tag, plus findings filed against fixed in 7 days. The answer says "code problems" and the detail shows all open problems beside it. Red when more are open than a week ago; green when no more are open and fixed keeps up with filed; amber when no more are open but filed beats fixed. The fix-of-a-fix rate rides in its detail.' },
    { tier: 1, group: 'AI workforce', name: 'Daily data check result', shape: 'T3', status: 'live',
      how: 'The daily live data check: green when every check holds, red when any finds wrong data (each named in plain words), grey when it has not run in 26 hours.' },
    { tier: 1, group: 'AI workforce', name: 'Things missed (no card, gave up, undecided)', shape: 'T3', status: 'live',
      how: 'In the last 24 hours: tasks a run left with no card that still have no card, wall or door; scheduled jobs that gave up waiting or were skipped or missed their time; old inbox mail nobody has decided. A job that gave up but then finished cleanly before its next due time ran late: listed, not counted. Green 0, amber 1, red 2 or more. A part that cannot be read makes the count a floor, shown in its colour as "at least N (partly read)"; grey only when nothing is known.' },
    { tier: 1, group: 'AI workforce', name: 'Agent work done against new (7 days)', shape: 'T4', status: 'live',
      how: 'Agent tasks done in the last 7 days as a share of agent tasks created, the share leading the answer. Green when done keeps up with new, amber at 80% or more, red below.' },
    { tier: 1, group: 'AI workforce', name: 'Approval queue size and oldest card', shape: 'T8', status: 'live',
      how: 'Cards at Approval not put off to a later date, and how long the oldest has waited since it last reached the owner (its newest send stamp, or the day a put-off ended; never Last Updated, which any edit moves). Green 10 or fewer and none over 2 days, amber up to 25 and 5 days, red beyond.' },
    { tier: 1, group: 'AI workforce', name: 'Drafts approved first time %', shape: 'T4', status: 'live',
      how: 'Of the agent cards whose FIRST verdict fell in the last 14 days (robot form cards left out), the share whose first verdict was Approved as-is with no words asking for a change and that were never sent back later in the same task (scripts/first_time_approval.py, 2 Dec 2026). Read from each card\'s whole history, because Approval Outcome holds only the last press: Feedback History (Kevin\'s words at each press) and the FEEDBACK ANSWERED receipts in Notes (each one a send-back answered). Approved with minor edits, Changes requested and an approval whose note asks for a change are corrections; Rejected is its own count; a knock-back, a done-your-step and an I-can\'t-do-this are not verdicts. Green 85% or more, amber 70% to 85%, red under 70%, judged on this first-time figure (Kevin, 2 Dec 2026), and so is the It can keep going light. Shown beside it, labelled final verdict approved: the old figure, Approved as-is over every final verdict in the window, which sets the colour only on a day the first-time figure cannot be worked out. Checked against the task board: a verdict the board shows and the read missed makes the line grey.' },
    { tier: 1, group: 'AI workforce', name: 'Agent hand-back score %', shape: 'T4', status: 'live',
      how: 'Kevin does four things only (16 Oct 2026): approve, correct wrong work, pay, give access. Over the last 14 days, the share of the agents\' cards (a verdict in the window, or a wall Kevin\'s side touched in it; robot form cards and people\'s cards left out) that asked him for nothing else. A card came back when a KEVIN wall opened for any step but payment or purchase (a sign-in or settings step, an ID check, a signature, an in-person step), when he said he could not do the step it gave him, or when he signed the robot in to a site it already had in the 30 days before (read from the robot browser\'s own sign-in log; a clear the check found live by itself asks nothing of him). A signature the robot made on his approval (a SIGN AS KEVIN card, 16 Oct 2026) never counts; a signature card closed as not signed by the robot does. Verdicts are not hand-backs: wrong work is Drafts approved first time %. Green 95% or more, amber 85% to 95%, red under 85%; a sign-in log that cannot be read is never green. Per agent on every AI Agents scorecard, from the same row. Checked against the task board: a decided agent card the board shows and the read missed makes the line grey.' },
    { tier: 1, group: 'AI workforce', name: 'Session hand-back score %', shape: 'T4', status: 'live',
      how: 'The same four (16 Oct 2026), for the Claude Code chats Kevin works in. Over the last 14 days, the share of the desktop sessions that asked him anything where every ask was approving, correcting, paying or giving access. An ask is an option question (a decision, unless it asks him to do a step), a next-step box question, or a closing line of a reply addressed to him ("Next: ...", "Can you ...", "Reply go"). A session came back when any ask was something else: run a command, check or test something, fetch a document, find a value, send a message, a physical step or a step in an app. Robot runs (they ask through cards, counted by the agent score) and scheduled runs are left out; a model switch is not counted, because only he can switch a session\'s model. Read from the chats on the Mac by scripts/session_handbacks.py; a chat that cannot be read is never green. Back-tested on 154 hand-labelled real asks: 20 of 21 hand-backs it counted were right. Green 95% or more, amber 85% to 95%, red under 85%.' },
    { tier: 1, group: 'AI workforce', name: 'Robot hours paused for the allowance', shape: 'T5', status: 'live',
      how: 'Hours the robots were stopped by the Claude limit in the last 7 days: the allowance guard\'s pauses joined with every limit line any job\'s own run log wrote (the guard missed the 3-4 Oct stop; the run logs did not), each stop running to the reset its own line names. Green no stop, amber a stop now over, red stopped now.' },
    // The simpler view of the same panel (Kevin, 15 Oct 2026: the fourteen lines were "too cluttered
    // and confusing"): one number against last week, weekly bars, three lights and one answer. The
    // fourteen lines above open from the lights. Judged by scripts/ai_team_health.py.
    { tier: 1, group: 'AI workforce', name: 'Things needing a fix (AI team)', shape: 'T3', status: 'live',
      how: 'The distinct real problems right now, summed over eleven of the fourteen checks: tasks stuck with nothing blocking them, every blocked task (inside its time limit or past it, so a stuck task that gets blocked never makes the number fall) with each code fault counted once however many blocked tasks wait on it (since 14 Nov 2026; a repeat finding counts toward the one that survives it, and a task waiting on two different faults makes two), approved work not carried out in 24 hours, idle agents, failing or blocked jobs, wrong data checks, things missed, emails over 2 days old, email tasks waiting for a draft, approval cards over 2 days old (fresh cards are not counted), and 1 for any allowance pause this week. The open code-problem backlog and the four rates (work done against new, drafts right first time, the agent and session hand-back scores) never add to it. A task, job, email or check two checks both count is counted once. A check that cannot be read, or was read only in part, makes it "at least N" and is named. Shown against last week, with one bar per London week (Monday to Sunday, the week\'s last daily number) for up to 8 weeks; shorter is better. The number the old way (one per blocked task) is still worked out and stored each day; while the bars hold weeks counted the old way, one line under the number gives it ("Counted per fault since 14 Nov 2026. By the old count: N"), last week is marked "old count", a dashed line marks the bar where the counting changed, and the answer compares a week counted the old way against this week counted the old way.' },
    { tier: 1, group: 'AI workforce', name: 'Work is flowing (light)', shape: 'T10', status: 'live',
      how: 'The worst colour of five checks: emails cleared, email drafts written, tasks moving, no blocked task past its limit, approved work carried out. Green says "Work is flowing"; red or amber says "Work is held up" with a few words naming the worst checks; grey (nothing readable) shows the question. Tap it to open the five checks.' },
    { tier: 1, group: 'AI workforce', name: 'Something is broken (light)', shape: 'T10', status: 'live',
      how: 'The worst colour of five checks: every agent working, no job failing, the code-problem backlog (red when more are open than a week ago), the data check, nothing missed. Green says "Nothing is broken"; red or amber says "Something is broken" and names the worst, counted problems before the backlog. A check that read red and cannot be read now keeps the light red.' },
    { tier: 1, group: 'AI workforce', name: 'It can keep going (light)', shape: 'T10', status: 'live',
      how: 'The worst colour of six checks: agents finishing at least as much work as they are given, the approval queue, drafts approved first time, the agents\' hand-back score and the sessions\' hand-back score (both 16 Oct 2026), and the Claude allowance. Green says "It can keep going"; red or amber says "It may not keep going" and names the worst.' },
    { tier: 1, group: 'AI workforce', name: 'AI team answer, week on week', shape: 'T10', status: 'live',
      how: 'One answer from the number and the lights, in order: red "Getting worse" when a light is red that was not on record as red at the end of last week (green, amber, grey or no record) or there are more things to fix than last week; grey "Can\'t tell" when more than 2 checks cannot be read or the number is "at least"; green "Working well" with no red light, no light worse than last week, every check read and 5 things or fewer; grey "Can\'t tell" with no number from last week; amber "Getting better" with fewer things and no light worse; amber "Not getting better" otherwise. A red light is always shown and named, even when the number falls.' },
    // Tier 2 — property pack (add-on only)
    { tier: 2, group: 'Property pack', name: 'Occupancy rate', shape: 'T4', status: 'ready', how: 'Occupied over total rental units.' },
    { tier: 2, group: 'Property pack', name: 'Rent roll (expected monthly income)', shape: 'T5', status: 'ready', how: 'Sum of rent by payment status over active tenancies.' },
    { tier: 2, group: 'Property pack', name: 'Paid tenancy rate', shape: 'T4', status: 'ready', how: 'In-payment over active tenancies.' },
    { tier: 2, group: 'Property pack', name: 'CFV count and exposure', shape: 'T5', status: 'ready', how: 'Count and rent sum of tenancies not paying.' },
    { tier: 2, group: 'Property pack', name: 'Arrears balance and days', shape: 'T8', status: 'ready', how: 'Owed minus paid per tenancy, days in arrears, Section 8 threshold at 62 days.' },
    { tier: 2, group: 'Property pack', name: 'Gross / net yield', shape: 'T4', status: 'ready', how: 'Annualised rent over portfolio value.' },
    { tier: 2, group: 'Property pack', name: 'LTV and equity', shape: 'T4', status: 'ready', how: 'Debt over value; value minus debt.' },
    { tier: 2, group: 'Property pack', name: 'Compliance certificates', shape: 'T3', status: 'ready', how: 'Expired, expiring within 30 days, active, missing.' },
    { tier: 2, group: 'Property pack', name: 'Payment-lag buffer days', shape: 'T8', status: 'ready', how: '80th percentile of rent payment lag — feeds the safe-to-act floor.' },
    { tier: 2, group: 'Property pack', name: 'Named units with a signed tenant in', shape: 'T3', status: 'live',
      how: 'Count of a NAMED list of rental units that hold a live tenancy (started, not ended). A unit can exclude a tenant who is moving out, so it only counts once somebody else lives there. Named by record id because a quarter that says "the four units" with no list gets counted two ways.' },
    { tier: 2, group: 'Property pack', name: 'New monthly rent in payment from named tenants', shape: 'T5', status: 'live',
      how: 'Sum of contracted rent across a NAMED list of tenants and units, counted only while the tenancy reads In Payment. Each tenancy counts once. A replacement tenant in any unit not on the list is never counted, so the figure measures the plan and not general lettings.' },
    { tier: 2, group: 'Property pack', name: 'Units moved to a new letting arrangement', shape: 'T3', status: 'live',
      how: 'Count of a NAMED list of units moving from one letting arrangement to another (for example serviced accommodation to a letting agent), counting a unit only once a tenancy that STARTS on or after the move date is live in it. Every tenancy under the old arrangement, including old records left open, never counts.' },
    { tier: 2, group: 'Fundraising pack', name: 'Pounds a cause confirms it received', shape: 'T5', status: 'live',
      how: 'Sum of a money record (one row per payment to a cause), counting a row only when it has a receipt or letter from the cause AND a Confirmed tick. The headline figure is shown beside it, never used as the measure. A ticked row with no receipt is flagged and not counted.' },
    { tier: 2, group: 'Fundraising pack', name: 'Partners signed (a written yes)', shape: 'T3', status: 'live',
      how: 'Count of a ranked partners list (a Dream 100) whose status is Signed AND carries the partner\'s written yes. Any kind counts: gear, content sharing, a collaboration or a sponsorship. Approaches sent are shown against the plan\'s number; a Signed row with no written yes, or an approached sole trader (cold email is limited companies only), is flagged.' },
    { tier: 2, group: 'Property pack', name: 'Self-managed properties fully compliant', shape: 'T3', status: 'live',
      how: 'Count of self-managed properties where gas (or a recorded no-gas mark), the electrical inspection and the insurance document are each in date AND have a file attached. States the number of properties it expects and warns when that count changes.' },
];

// Known defects the harvest surfaced — a client must NEVER see these. Kept on
// the admin page so they stay visible until fixed.
const KPI_DEKEVIN = [
    'Hardcoded bank account record IDs in four places → per-tenant "accounts in cleared balance" setting.',
    'Hardcoded sub-category name lists (P&L sections, cashflow, personal expenses) → per-tenant chart-of-accounts mapping at onboarding.',
    'localStorage-only inputs (team capacity, task-hours budget, comms accuracy log) → tenant settings tables.',
    'Three competing "AI accuracy" definitions → one shared module (js/agent-accuracy.js is the keeper).',
    'kpi-sources "Completed tasks this month" is a stub that always returns 0 but renders as a real value.',
    'Operations → Customers KPI grid runs on three hardcoded demo rows.',
    'Browser-side new Function() compute → server-side template evaluation at the Supabase cutover.',
];

// Projects table fields read for the "live right now" panel.
const KPILIB_PROJ_F = {
    name:           'fldiMZICg1KOORpte',
    kpiName:        'fldABYFMf2yBKWdlD',
    kpiUnit:        'fldrYZEghROXYf6w0',
    kpiTarget:      'fldaI0voHia91SYZz',
    kpiCurrent:     'fldB1QJDUsukxKzjQ',
    kpiComputeCode: 'fldA7vPiLnbgEoKh1',
    kpiLastUpdated: 'fldNk2U74jBxZ6esJ',
    closedOn:       'fldzGI0ywBTpOK2dy',
};

let _kpiLibLiveRows = null;   // cache of live automated KPIs (null = not fetched)
let _kpiLibFetchError = '';

async function kpiLibFetchLive() {
    const params = new URLSearchParams({
        filterByFormula: 'AND({KPI Name} != "", {Closed On} = BLANK())',
        returnFieldsByFieldId: 'true',
        pageSize: '100',
    });
    Object.values(KPILIB_PROJ_F).forEach(fid => params.append('fields[]', fid));
    const res = await fetch(`https://api.airtable.com/v0/${BASE_ID}/${TABLES.projects}?${params.toString()}`, {
        headers: { 'Authorization': `Bearer ${PAT}` },
    });
    if (!res.ok) throw new Error(`Airtable ${res.status}`);
    const data = await res.json();
    return (data.records || []).map(r => ({
        project: r.fields[KPILIB_PROJ_F.name] || '(unnamed project)',
        kpi: r.fields[KPILIB_PROJ_F.kpiName] || '',
        unit: r.fields[KPILIB_PROJ_F.kpiUnit] || '',
        target: r.fields[KPILIB_PROJ_F.kpiTarget],
        current: r.fields[KPILIB_PROJ_F.kpiCurrent],
        automated: !!r.fields[KPILIB_PROJ_F.kpiComputeCode],
        lastUpdated: r.fields[KPILIB_PROJ_F.kpiLastUpdated] || '',
    }));
}

const KPILIB_STATUS = {
    live:    { label: 'LIVE',           colour: 'var(--success)', bg: 'var(--success-bg)', hint: 'Running with compute code on a real project today' },
    ready:   { label: 'READY',          colour: 'var(--info)',    bg: 'var(--info-bg)',    hint: 'Shape proven elsewhere in the platform — template is a lift' },
    setting: { label: 'NEEDS SETTING',  colour: 'var(--warning)', bg: 'var(--warning-bg)', hint: 'Needs a per-tenant setting before a client can use it' },
    blocked: { label: 'BLOCKED',        colour: 'var(--danger)',  bg: 'var(--danger-bg)',  hint: 'Known defect — fix before any client sees it' },
    retired: { label: 'RETIRED',        colour: 'var(--text-muted)', bg: 'var(--bg-subtle)', hint: 'No longer shown as its own number; kept so the reasoning is not lost' },
};

function kpiLibChip(status) {
    const s = KPILIB_STATUS[status] || KPILIB_STATUS.ready;
    return `<span title="${escHtml(s.hint)}" style="font-size:var(--fs-xs);font-weight:var(--fw-bold);letter-spacing:0.04em;padding:2px 8px;border-radius:var(--radius-full);color:${s.colour};background:${s.bg}">${s.label}</span>`;
}

function kpiLibEntryCard(e) {
    return `<div style="background:var(--bg-surface);border:1px solid var(--border-default);border-radius:var(--radius-lg);padding:12px 14px;display:flex;flex-direction:column;gap:6px">
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
            <span style="font-weight:var(--fw-semibold);color:var(--text-primary)">${escHtml(e.name)}</span>
            <span style="font-size:var(--fs-xs);color:var(--text-muted);background:var(--bg-subtle);border-radius:var(--radius-sm);padding:1px 6px" title="${escHtml((KPI_SHAPES.find(s => s.id === e.shape) || {}).name || '')}">${escHtml(e.shape)}</span>
            <span style="margin-left:auto">${kpiLibChip(e.status)}</span>
        </div>
        <div style="font-size:var(--fs-sm);color:var(--text-secondary)">${escHtml(e.how)}</div>
    </div>`;
}

function kpiLibGroupedGrid(entries) {
    const groups = [];
    entries.forEach(e => { if (!groups.includes(e.group)) groups.push(e.group); });
    return groups.map(g => `
        <div style="font-size:var(--fs-xs);font-weight:var(--fw-semibold);color:var(--text-muted);text-transform:uppercase;letter-spacing:0.05em;margin:14px 0 8px">${escHtml(g)}</div>
        <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(300px,1fr));gap:10px">
            ${entries.filter(e => e.group === g).map(kpiLibEntryCard).join('')}
        </div>`).join('');
}

function registerKpiLibSyncBar() {
    if (typeof registerSyncBar !== 'function') return;
    registerSyncBar('kpi-library', {
        refreshFn: () => { _kpiLibLiveRows = null; return renderKpiLibraryTab(); },
        checks: [
            {
                name: 'Admin-only flag set', kind: 'sync', run: () => {
                    const entry = (typeof PAGE_REGISTRY !== 'undefined') ? PAGE_REGISTRY.find(p => p.id === 'kpi-library') : null;
                    if (!entry) return { status: 'fail', detail: 'kpi-library missing from PAGE_REGISTRY' };
                    if (!entry.adminOnly) return { status: 'fail', detail: 'adminOnly flag missing — a client shell could render this page after migration' };
                    return { status: 'pass', detail: 'Registry entry carries adminOnly: true — the migration contract for hiding this page from clients' };
                }
            },
            {
                name: 'Library data integrity', kind: 'sync', run: () => {
                    const shapeIds = KPI_SHAPES.map(s => s.id);
                    const bad = KPI_LIBRARY.filter(e => !shapeIds.includes(e.shape) || !e.name || !e.how);
                    if (bad.length) return { status: 'fail', detail: `${bad.length} entr${bad.length === 1 ? 'y' : 'ies'} with an unknown shape or missing fields` };
                    const names = KPI_LIBRARY.map(e => e.name.toLowerCase());
                    const dupes = names.filter((n, i) => names.indexOf(n) !== i);
                    if (dupes.length) return { status: 'fail', detail: `Duplicate entries: ${dupes.join(', ')}` };
                    return { status: 'pass', detail: `${KPI_LIBRARY.length} entries across ${shapeIds.length} shapes, no duplicates` };
                }
            },
            {
                name: 'Live KPIs fetched from Projects', kind: 'sync', run: () => {
                    if (_kpiLibFetchError) return { status: 'fail', detail: `Projects fetch failed: ${_kpiLibFetchError}` };
                    if (_kpiLibLiveRows === null) return { status: 'warn', detail: 'Not fetched yet — open the tab or press Refresh' };
                    // Control: Kevin always has at least one open automated KPI.
                    // Zero rows here means the query or field map broke, not that
                    // the business stopped measuring things.
                    const auto = _kpiLibLiveRows.filter(r => r.automated).length;
                    if (_kpiLibLiveRows.length === 0) return { status: 'fail', detail: 'Query returned ZERO open KPIs — the filter or field map is broken (control expects at least one)' };
                    return { status: 'pass', detail: `${_kpiLibLiveRows.length} open project KPI(s), ${auto} automated with compute code` };
                }
            },
            {
                name: 'Every live automated KPI maps to a library shape', kind: 'automation', run: () => {
                    if (!_kpiLibLiveRows) return { status: 'warn', detail: 'Awaiting fetch' };
                    // The standing rule: every KPI written for Kevin is written
                    // generically. This check keeps the library honest — a live
                    // KPI with no library counterpart means a new template is due.
                    // Matching is stem overlap on significant words (5-char
                    // prefixes), so "Recovery packs complete" finds "Completed
                    // tasks" rather than false-flagging on word order.
                    const stems = s => String(s || '').toLowerCase().split(/[^a-z]+/)
                        .filter(w => w.length >= 5).map(w => w.slice(0, 5));
                    const libStems = KPI_LIBRARY.map(e => stems(e.name + ' ' + e.how));
                    const orphans = _kpiLibLiveRows.filter(r => {
                        if (!r.automated) return false;
                        const ks = stems(r.kpi);
                        return !libStems.some(ls => ks.some(k => ls.includes(k)));
                    });
                    if (orphans.length) return { status: 'warn', detail: `${orphans.length} live KPI(s) with no obvious library entry — add the template: ${orphans.map(o => o.kpi).join(', ')}` };
                    return { status: 'pass', detail: 'Every live automated KPI has a library counterpart' };
                }
            },
            {
                name: 'De-Kevining list not empty-stated', kind: 'automation', run: () => {
                    if (!KPI_DEKEVIN.length) return { status: 'warn', detail: 'The blocker list is empty — verify against docs/kpi-library-spec.md before believing it' };
                    return { status: 'pass', detail: `${KPI_DEKEVIN.length} known blockers tracked until fixed` };
                }
            },
        ],
    });
}

async function renderKpiLibraryTab() {
    const el = document.getElementById('tab-kpi-library');
    if (!el) return;
    registerKpiLibSyncBar();

    if (_kpiLibLiveRows === null) {
        el.innerHTML = `<div data-sync-bar="kpi-library"></div>
            <div style="display:flex;align-items:center;justify-content:center;min-height:200px;color:var(--text-muted)">
                <div style="text-align:center"><div class="spinner" style="margin:0 auto 12px"></div><div>Loading the KPI library…</div></div>
            </div>`;
        registerKpiLibSyncBar();
        try {
            _kpiLibFetchError = '';
            _kpiLibLiveRows = await kpiLibFetchLive();
        } catch (e) {
            _kpiLibFetchError = e.message || String(e);
            _kpiLibLiveRows = [];
        }
    }

    const tier1 = KPI_LIBRARY.filter(e => e.tier === 1);
    const tier2 = KPI_LIBRARY.filter(e => e.tier === 2);
    const liveCount = _kpiLibLiveRows.filter(r => r.automated).length;

    const liveRowsHtml = _kpiLibLiveRows.length
        ? _kpiLibLiveRows.map(r => {
            const fmtVal = v => (v == null || v === '') ? '—' : (r.unit === '£' ? `£${Number(v).toLocaleString('en-GB')}` : `${v}${r.unit === '%' ? '%' : r.unit ? ' ' + r.unit : ''}`);
            return `<tr>
                <td style="padding:6px 10px;border-bottom:1px solid var(--border-subtle);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:340px" title="${escHtml(r.project)}">${escHtml(r.project)}</td>
                <td style="padding:6px 10px;border-bottom:1px solid var(--border-subtle)">${escHtml(r.kpi)}</td>
                <td style="padding:6px 10px;border-bottom:1px solid var(--border-subtle);text-align:right">${escHtml(fmtVal(r.current))} / ${escHtml(fmtVal(r.target))}</td>
                <td style="padding:6px 10px;border-bottom:1px solid var(--border-subtle)">${r.automated ? '<span style="color:var(--success);font-weight:var(--fw-semibold)">Auto</span>' : '<span style="color:var(--warning)">Manual</span>'}</td>
                <td style="padding:6px 10px;border-bottom:1px solid var(--border-subtle);color:var(--text-muted)">${escHtml((r.lastUpdated || '').slice(0, 10) || '—')}</td>
            </tr>`;
        }).join('')
        : `<tr><td colspan="5" style="padding:14px;text-align:center;color:var(--text-muted)">${_kpiLibFetchError ? 'Could not load live KPIs: ' + escHtml(_kpiLibFetchError) : 'No open project KPIs found.'}</td></tr>`;

    el.innerHTML = `<div data-sync-bar="kpi-library"></div>
    <div class="section">
        <div style="display:flex;align-items:baseline;justify-content:space-between;flex-wrap:wrap;gap:8px;margin-bottom:4px">
            <h2 class="section-title" style="margin-bottom:0">📚 KPI Library</h2>
            <span style="font-size:var(--fs-xs);font-weight:var(--fw-bold);letter-spacing:0.05em;color:var(--accent);background:var(--accent-soft);padding:3px 10px;border-radius:var(--radius-full)" title="Never rendered in a client tenant's shell — the adminOnly registry flag carries this rule into the Supabase migration">ADMIN ONLY — HIDDEN FROM CLIENTS</span>
        </div>
        <p style="font-size:var(--fs-sm);color:var(--text-secondary);max-width:860px;margin-bottom:16px">
            The templates a client picks from when their leadership dashboard is built. Each entry is a computation shape plus a few blanks —
            a client fills blanks, never writes code. Anything a client asks for that is not here goes through the request queue, is built
            generically, and becomes the next entry. Seeded 1 Aug 2026 from every metric this platform already computes.
        </p>

        <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:10px;margin-bottom:20px">
            <div class="kpi-card"><div style="font-size:var(--fs-2xl);font-weight:var(--fw-bold);color:var(--text-primary)">${tier1.length}</div><div style="font-size:var(--fs-xs);color:var(--text-muted)">Generic core entries</div></div>
            <div class="kpi-card"><div style="font-size:var(--fs-2xl);font-weight:var(--fw-bold);color:var(--text-primary)">${tier2.length}</div><div style="font-size:var(--fs-xs);color:var(--text-muted)">Property pack entries</div></div>
            <div class="kpi-card"><div style="font-size:var(--fs-2xl);font-weight:var(--fw-bold);color:var(--text-primary)">${KPI_SHAPES.length}</div><div style="font-size:var(--fs-xs);color:var(--text-muted)">Computation shapes</div></div>
            <div class="kpi-card"><div style="font-size:var(--fs-2xl);font-weight:var(--fw-bold);color:var(--success)">${liveCount}</div><div style="font-size:var(--fs-xs);color:var(--text-muted)">Automated KPIs live right now</div></div>
        </div>

        <h3 style="font-size:var(--fs-lg);font-weight:var(--fw-semibold);color:var(--text-primary);margin:18px 0 8px">Live on the platform right now</h3>
        <p style="font-size:var(--fs-sm);color:var(--text-secondary);margin-bottom:8px">Open project KPIs from the Projects table — the proof each template works before a client ever picks it. Closed quarters are excluded.</p>
        <div style="overflow-x:auto;background:var(--bg-surface);border:1px solid var(--border-default);border-radius:var(--radius-lg)">
            <table style="width:100%;border-collapse:collapse;font-size:var(--fs-sm)">
                <thead><tr style="background:var(--bg-subtle)">
                    <th style="text-align:left;padding:8px 10px">Project</th>
                    <th style="text-align:left;padding:8px 10px">KPI</th>
                    <th style="text-align:right;padding:8px 10px">Current / target</th>
                    <th style="text-align:left;padding:8px 10px">Updates</th>
                    <th style="text-align:left;padding:8px 10px">Last moved</th>
                </tr></thead>
                <tbody>${liveRowsHtml}</tbody>
            </table>
        </div>

        <h3 style="font-size:var(--fs-lg);font-weight:var(--fw-semibold);color:var(--text-primary);margin:24px 0 8px">The ten computation shapes</h3>
        <p style="font-size:var(--fs-sm);color:var(--text-secondary);margin-bottom:8px">Every entry below is one of these shapes plus blanks. The engine builds the shapes once; library entries are data, not code.</p>
        <div style="overflow-x:auto;background:var(--bg-surface);border:1px solid var(--border-default);border-radius:var(--radius-lg)">
            <table style="width:100%;border-collapse:collapse;font-size:var(--fs-sm)">
                <thead><tr style="background:var(--bg-subtle)"><th style="text-align:left;padding:8px 10px;width:60px">Shape</th><th style="text-align:left;padding:8px 10px">What it computes</th><th style="text-align:left;padding:8px 10px">The blanks a client fills</th></tr></thead>
                <tbody>${KPI_SHAPES.map(s => `<tr>
                    <td style="padding:6px 10px;border-bottom:1px solid var(--border-subtle);font-weight:var(--fw-semibold);color:var(--accent)">${escHtml(s.id)}</td>
                    <td style="padding:6px 10px;border-bottom:1px solid var(--border-subtle)">${escHtml(s.name)}</td>
                    <td style="padding:6px 10px;border-bottom:1px solid var(--border-subtle);color:var(--text-secondary)">${escHtml(s.blanks)}</td>
                </tr>`).join('')}</tbody>
            </table>
        </div>

        <h3 style="font-size:var(--fs-lg);font-weight:var(--fw-semibold);color:var(--text-primary);margin:24px 0 0">Tier 1 — Generic core <span style="font-size:var(--fs-sm);font-weight:var(--fw-regular);color:var(--text-muted)">(ships with every client's dashboard)</span></h3>
        ${kpiLibGroupedGrid(tier1)}

        <h3 style="font-size:var(--fs-lg);font-weight:var(--fw-semibold);color:var(--text-primary);margin:24px 0 0">Tier 2 — Property pack <span style="font-size:var(--fs-sm);font-weight:var(--fw-regular);color:var(--text-muted)">(add-on clients only)</span></h3>
        ${kpiLibGroupedGrid(tier2)}

        <h3 style="font-size:var(--fs-lg);font-weight:var(--fw-semibold);color:var(--text-primary);margin:24px 0 8px">Before any client sees this — the de-Kevining list</h3>
        <div style="background:var(--warning-bg);border-left:4px solid var(--warning);border-radius:var(--radius-md);padding:12px 16px">
            <ul style="margin:0;padding-left:18px;display:flex;flex-direction:column;gap:6px;font-size:var(--fs-sm);color:var(--text-primary)">
                ${KPI_DEKEVIN.map(d => `<li>${escHtml(d)}</li>`).join('')}
            </ul>
        </div>

        <p style="font-size:var(--fs-xs);color:var(--text-muted);margin-top:16px">Source of truth: docs/kpi-library-spec.md · Build trigger: the picker and server-side template engine land with client one's leadership-dashboard build (Supabase side).</p>
    </div>`;

    if (typeof markTabSynced === 'function') markTabSynced('kpi-library');
}
window.renderKpiLibraryTab = renderKpiLibraryTab;
