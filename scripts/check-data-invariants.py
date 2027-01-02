#!/usr/bin/env python3
"""Live Airtable data invariants — the regression net the fixture suite cannot cast.

WHY THIS EXISTS, SEPARATE FROM tests/sync-invariants/
----------------------------------------------------
tests/sync-invariants/ mocks the Airtable API (page.route intercepts /v0/**) so the
pre-push gate stays deterministic and offline. That is correct for catching JS
regressions, but it means those tests stub out the exact layer that has caused this
platform's two worst incidents. A formula bug lives INSIDE Airtable; a test that
fakes Airtable's response can never see it.

Both incidents below shipped green through a full fixture suite. They are only
visible by asking the real base what it computes.

INVARIANTS
----------
1. report-amount-populated
   Jul 2026: `Report Amount`'s guard was changed from `ABS({override}) > 0` to
   `{override} != 0` to allow negative overrides. In Airtable a blank number is NOT
   equal to 0, so `{blank} != 0` is TRUE — every record without an override took the
   override branch and returned blank. 8,667 of 8,690 transactions blanked, taking
   out P&L, dashboard, Wealth and cashflow at once.
   Invariant: if **GBP has a value, Report Amount must have one too.

2. split-override-sign
   The split modal collects positive magnitudes (Math.abs; validation requires each
   portion > 0), and `Report Amount` returns the override verbatim. Writing a positive
   override on an expense flips an outflow into revenue across every report. Inflow
   splits hid this for years because their sign is already positive; the first expense
   split would have posted £1,742.60 of costs as income.
   Invariant: where an override is set, sign(Report Amount) == sign(**GBP).

Adding one: append to INVARIANTS. Each needs a real incident behind it, a
filterByFormula that returns ONLY violations, and a `control` formula proving the
filter can fire (a population the bug would corrupt). A check whose control returns 0
is asserting nothing and fails the run — that is deliberate, and it is what stops this
file quietly rotting into 'all green, testing nothing'.

A guard on a BRAND-NEW feature has a real problem here: its population is legitimately
zero until the feature sees traffic, and a check that reports BROKEN every day is a
check nobody reads. For those, add `field_probe`: a formula that is TRUE for every
record AND names the same fields. Airtable rejects a formula with a bad field name
outright, so the probe still catches a typo; an empty control WITH a passing probe
reports WAITING instead of BROKEN, and starts asserting the moment real records exist.
Do not add `field_probe` to an invariant whose population should already be non-empty —
there, an empty control is the bug.

Airtable formula gotchas, learned the hard way:
  - No SIGN(). Compare signs explicitly with AND/OR.
  - Blank != 0 is TRUE. Use ABS({field}) > 0 to mean "set and non-zero".

Usage:  python3 scripts/check-data-invariants.py [--json]
Exit:   0 = all invariants hold, 1 = violation or control failure.
Auth:   ~/.config/od/airtable_pat (never printed).
"""

import datetime
import json
import os
import re
import sys
import urllib.parse
import urllib.request

BASE_ID = "appnqjDpqDniH3IRl"

# Overridable so the regression test can point the same code at a local stub server.
# Nothing else may set this — it defaults to the real API on every real run.
API_BASE = os.environ.get("AIRTABLE_API_BASE", "https://api.airtable.com").rstrip("/")
TX = "tbln0gzhCAorFc3zB"  # Transactions
BRIEFS = "tblIxbzDSOCI5hqJn"  # CEO Briefs
TASKS = "tblqB8b22hKBL4PF1"  # Tasks
PROJECTS = "tblHrpTMd5LNYn8v1"  # Projects (quarterly projects from the Strategy push)
BMS = "tblyr4h3Dap0EDN6S"  # Business Monthly Summary
PROSPECTS = "tbljHVGJoKJf8acy3"  # Prospects (cold outbound)

INVARIANTS = [
    {
        "name": "report-amount-populated",
        "table": TX,
        "incident": "Jul 2026 — blanked Report Amount on 8,667/8,690 txns; P&L, dashboard, Wealth, cashflow all down",
        "asserts": "**GBP set => Report Amount set",
        "violation": "AND(ABS({**GBP}) > 0, {Report Amount} = BLANK())",
        "control": "ABS({**GBP}) > 0",
        "control_means": "transactions with a GBP value (the population the bug blanked)",
        "fields": ["Report Amount", "**GBP"],
    },
    {
        "name": "split-override-sign",
        "table": TX,
        "incident": "Jul 2026 — a positive override on an expense split posts costs as income (£1,742.60 caught pre-write)",
        "asserts": "override set => sign(Report Amount) == sign(**GBP)",
        "violation": (
            "AND(ABS({Split Override Amount}) > 0, "
            "OR(AND({Report Amount} > 0, {**GBP} < 0), "
            "AND({Report Amount} < 0, {**GBP} > 0)))"
        ),
        "control": "AND(ABS({Split Override Amount}) > 0, {Split Override Amount} < 0)",
        "control_means": "negatively-signed overrides (expense splits — the ones the bug flips)",
        "fields": ["Report Amount", "**GBP", "Split Override Amount"],
    },
    {
        # The browser guard (approvalGateBlocks) and the Slack worker both refuse
        # this move, but neither can stop a write made straight to the Airtable
        # API — by an automation, a script, or an agent. A completed piece of
        # agent work with no recorded verdict means something shipped without
        # Kevin seeing it, which is the whole failure the gate exists to prevent.
        "name": "agent-work-completed-without-approval",
        "table": TASKS,
        "incident": "Jul 2026 — 157 of 315 open tasks moved to AI agents with no approval mechanism at all",
        "asserts": "agent-worked AND completed => an approval outcome is recorded",
        "violation": (
            "AND({Processed by AI Agent} = 1, {Status} = 'Completed', "
            "LEN({Approval Outcome} & '') = 0, "
            "LEN(ARRAYJOIN({Sent For Approval By}) & '') > 0)"
        ),
        "control": "LEN(ARRAYJOIN({Sent For Approval By}) & '') > 0",
        "control_means": "tasks an agent has ever raised for approval (the population this can corrupt)",
        # TRUE for every record, and it touches all three field names, so a typo
        # is still caught while the loop is waiting for its first real task.
        "field_probe": ("OR(LEN({Approval Outcome} & '') >= 0, {Processed by AI Agent} = 1, "
                        "LEN(ARRAYJOIN({Sent For Approval By}) & '') >= 0)"),
        "fields": ["Task Name", "Status", "Approval Outcome", "Processed by AI Agent"],
    },
    {
        # EVERY SURFACE READS STATUS. Dispatch and loop-health key on
        # Today/Overdue (plus due Upcoming), the gate on Approval, Kevin's
        # board on the same three. The agent-task create used to POST whatever
        # Status it was handed with typecast on, so "Open" and "2026-09-10"
        # became new select options silently and the tasks carrying them were
        # on no surface at all — a creditor debt notice and two council-tax
        # enforcement replies among them. Nothing errored: a select field with
        # thirteen options looks exactly like one with eleven. Back-tested
        # read-only on 15 Sep 2026: 21 open tasks outside the set (12 'To do',
        # 4 'Open', 2 blank, 'This week', 'This month', 'Current'). A blank
        # Status is a violation too: it is on no board either.
        "name": "open-task-status-is-a-board-status",
        "table": TASKS,
        "incident": "Sep 2026 — create-agent-task.py minted Status options 'Open' and '2026-09-10' via typecast; four live matters were invisible to dispatch, the gate and the board",
        "asserts": "not Completed/Cancelled => Status is Today, Upcoming, Overdue or Approval",
        "violation": (
            "AND({Status}!='Completed',{Status}!='Cancelled',{Status}!='Today',"
            "{Status}!='Upcoming',{Status}!='Overdue',{Status}!='Approval')"
        ),
        # No field_probe: Today is never legitimately empty, so an empty
        # control here is a broken read and must fail, not skip.
        "control": "{Status}='Today'",
        "control_means": "tasks at Status Today (the population every surface reads)",
        "fields": ["Task Name", "Status", "Due Date"],
    },
    {
        # THE GATE DROPS A CARD WITH NO SENDER. APV_QUEUE_FORMULA on the AI
        # Agents page, the Slack digest and the Task Manager's gate lane all
        # require Sent For Approval By, so a task parked at Approval without
        # one is waiting on Kevin from nowhere he can see it, and nothing says
        # so. reck9rYvAt5n2vAtf sat that way from 26 Aug 2026 (a prospecting
        # deliverability finding). One day's grace: a submit writes both
        # fields in one PATCH, so a row still bare after a day is a real gap,
        # not a write in flight. Anchored on when Status last CHANGED, not on
        # creation — a task created weeks ago and moved to Approval this
        # morning is not late yet. LAST_MODIFIED_TIME({Status}) is BLANK for a
        # row whose Status was set once at creation and never edited, so that
        # shape falls back to the creation time or it would never fire.
        "name": "approval-row-carries-its-sender",
        "table": TASKS,
        "incident": "26 Aug – 15 Sep 2026 — reck9rYvAt5n2vAtf at Approval with Sent For Approval By blank: hidden from the gate, the digest and the Task Manager for three weeks",
        "asserts": "Status = Approval for more than a day => Sent For Approval By is set",
        "violation": (
            "AND({Status}='Approval', LEN(ARRAYJOIN({Sent For Approval By})&'')=0, "
            "IS_BEFORE(IF(LAST_MODIFIED_TIME({Status}), LAST_MODIFIED_TIME({Status}), CREATED_TIME()), "
            "DATEADD(NOW(),-1,'days')))"
        ),
        # No field_probe: Approval is never legitimately empty (Kevin's queue).
        "control": "{Status}='Approval'",
        "control_means": "tasks currently at Approval (the population the gate must show)",
        "fields": ["Task Name", "Status", "Team Member"],
    },
    {
        # An approval that cannot be handed back to anyone dead-ends: Kevin says
        # yes and nothing carries the action out. Cheap to catch, invisible
        # otherwise, because the task simply sits there looking fine.
        "name": "waiting-approval-has-an-agent",
        "table": TASKS,
        "incident": "Jul 2026 — approval returns work to 'Sent For Approval By'; with that empty there is nobody to return it to",
        "asserts": "Status = Approval AND agent-worked => an agent is recorded",
        "violation": (
            "AND({Status} = 'Approval', {Processed by AI Agent} = 1, "
            "LEN(ARRAYJOIN({Sent For Approval By}) & '') = 0, "
            "LEN(ARRAYJOIN({Team Member}) & '') = 0)"
        ),
        "control": "{Status} = 'Approval'",
        "control_means": "tasks currently waiting for Kevin's approval",
        "field_probe": ("OR({Status} = 'Approval', {Processed by AI Agent} = 1, "
                        "LEN(ARRAYJOIN({Team Member}) & '') >= 0)"),
        "fields": ["Task Name", "Status", "Processed by AI Agent"],
    },
    {
        # THE SPLIT DEPENDS ENTIRELY ON THIS FIELD BEING WRITTEN.
        # 27 Aug 2026: all 58 rejections Kevin had ever made were classified and
        # NOT ONE was about the draft — every one was about the task existing.
        # So a rejection with no reason recorded is the old, wrong behaviour
        # returning, and it returns SILENTLY: the score simply stays at 66.9%
        # instead of the 96.7% the drafts are actually worth, and the guardrail
        # bands keep tightening on agents that did nothing wrong. Nothing errors
        # and every surface looks healthy, which is exactly the shape of failure
        # this file exists for.
        #
        # Only rejections decided AFTER the chips shipped count: everything
        # before carries no reason and nothing may guess one on Kevin's behalf.
        # The date is the line between "not built yet" and "built, not working".
        # A KNOCK-BACK MUST NEVER BECOME A DISAPPEARANCE.
        # 28 Aug 2026: Kevin can now defer an approval to a date ("we need
        # authentication codes, it takes a week for those to arrive"). The task
        # keeps Status Approval and every surface hides it until the date
        # passes. That is safe ONLY because the date is in the future — a task
        # left with a PAST date is meant to be back in his queue, and if any
        # surface ever writes one without meaning to, the item is not late, it
        # is invisible, and nothing errors. The four surfaces agree on the rule
        # in code (tests/approval-defer.test.js); this checks the DATA, which
        # a fixture test cannot see.
        #
        # The violation is a knocked-back task that is not at Approval at all:
        # a stale date riding on a task that has since been approved or
        # rejected. Harmless on the approval surfaces, which check the status
        # too — but it is the shape of a bug that would hide live work if the
        # status clause were ever dropped, and it means a decision path failed
        # to clear the date it should have.
        #
        # ONE EXEMPTION (task rec49fYcq1qg7jYZD, 1 Dec 2026). `agent-dispatch.py
        # complete --keep-open` writes Deferred Until on a Hard Deadline task
        # whose date has passed, so hard-deadline-passed-still-open below reads
        # it as looked after, not missed. That task is at Today, not Approval.
        # Nothing hides work on a non-Approval task by this date, and submit,
        # escalate and close all clear it. Narrow on purpose: the tick AND the
        # dispatcher's own marker line (CARRIED_OUT_MARK) must both be there.
        "name": "knock-back-only-parks-live-approvals",
        "table": TASKS,
        "incident": "28 Aug 2026 — deferring an approval hides it from four surfaces at once; a date left behind on a decided task is the same mechanism pointed at live work",
        "asserts": "Deferred Until in the future => the task is still at Status Approval, or is a hard-deadline task kept open to a next look",
        "violation": (
            "AND(IS_AFTER({Deferred Until}, TODAY()), {Status} != 'Approval', "
            "NOT(AND({Hard Deadline} = 1, "
            "FIND('CARRIED OUT (task left open):', {Notes}) > 0)))"
        ),
        # Every task ever raised for approval — the population a stray
        # knock-back date could hide. Deliberately NOT "tasks with a Deferred
        # Until set": on the day nothing is knocked back that would be zero and
        # the check would report a control failure for a perfectly healthy base.
        "control": "LEN(ARRAYJOIN({Sent For Approval By}) & '') > 0",
        "control_means": "tasks an agent has ever raised for approval (the population a stray knock-back date could hide)",
        "field_probe": "OR(IS_AFTER({Deferred Until}, TODAY()), {Status} = 'Approval')",
        "fields": ["Task Name", "Status", "Deferred Until", "Hard Deadline"],
    },
    {
        "name": "rejections-record-why",
        "table": TASKS,
        "incident": "27 Aug 2026 — 58 of 58 rejections carried no reason, so every one counted against the agent that wrote the draft rather than whatever created the task",
        "asserts": "a rejection decided after 27 Aug 2026 carries a Verdict Reason",
        "violation": (
            "AND({Approval Outcome} = 'Rejected', "
            "LEN({Verdict Reason} & '') = 0, "
            "IS_AFTER({Approved At}, DATETIME_PARSE('2026-08-28', 'YYYY-MM-DD')))"
        ),
        "control": "{Approval Outcome} = 'Rejected'",
        "control_means": "rejections (the population that loses its reason)",
        # TRUE for every record and naming both fields, so a rename is caught
        # even while the control is legitimately empty.
        "field_probe": ("OR(LEN({Verdict Reason} & '') >= 0, "
                        "LEN({Approval Outcome} & '') >= 0)"),
        "fields": ["Task Name", "Approval Outcome", "Approved At"],
    },
    {
        # THE LEARNING LOOP (26 Aug 2026). Kevin ticks "reject and remember"
        # when his reason should become a standing rule for that agent;
        # scripts/agent-dispatch.py lessons writes it into the agent's own
        # definition file and stamps Lesson Written At.
        #
        # This is the live half of the guard, and it is the half that matters.
        # The fixture tests mock Airtable, so they cannot see the failure that
        # actually happened here: the rule existed, nothing enforced it, and 54
        # redos produced zero stored lessons while every surface looked healthy.
        # A ticked box with no stamp a day later means the writer has stopped
        # and Kevin is teaching an agent that is not listening.
        #
        # A day of grace, not the writer's 90 minutes: this runs once daily and
        # must not fire on a lesson ticked an hour before the sweep.
        "name": "remembered-feedback-reaches-the-agent",
        "table": TASKS,
        "incident": "26 Aug 2026 — 47 of 60 pieces of Kevin's feedback were rejections, which never reached an agent at all; 14 of 15 agent Learning Logs were empty",
        "asserts": "Remember This ticked and decided yesterday or earlier => a lesson has been written",
        "violation": (
            "AND({Remember This}, LEN({Lesson Written At} & '') = 0, "
            "IS_BEFORE({Approved At}, DATEADD(TODAY(), -1, 'days')))"
        ),
        "control": "{Remember This}",
        "control_means": "tasks Kevin has asked an agent to remember (the population this can silently drop)",
        # TRUE for every record and touching all three field names, so a rename
        # is caught even while the control is legitimately empty — which it is
        # until the first "reject and remember" is ever used.
        "field_probe": ("OR({Remember This}, NOT({Remember This}), "
                        "LEN({Lesson Written At} & '') >= 0, "
                        "LEN({Approval Feedback} & '') >= 0)"),
        "fields": ["Task Name", "Approval Outcome", "Approval Feedback"],
    },
    {
        # A Hard Deadline is a real-world date lifted from the letter itself —
        # a court date, a pay-by, a filing window — stamped by inbound triage
        # from the post-manager email's Deadline line. One PASSING with the
        # task still open means the exact failure the deadline chain was built
        # to end: between 3 Jul and 24 Aug 2026 several dated legal response
        # windows closed unread because no surface ever alarmed on the date.
        # The softer within-3-days warning lives in scripts/loop-health.py
        # (rule "deadline"); this invariant is the hard line: a missed
        # deadline on an open task is always wrong.
        #
        # The UC verification lane is excluded by name prefix, in step with
        # loop-health: its dates are enforced by the dedicated UC watchdog,
        # and its routinely open-past-date reminders contributed 24 of 30
        # hits on the day this was written — a flood that would have made
        # the alarm unreadable from day one.
        # A FUTURE `Deferred Until` is a DECISION, not a miss (finding
        # 20260830-exceptions-413, 30 Aug 2026). Kevin knocking an approval
        # back to a later date is the documented park mechanism, and the
        # knock-back-only-parks-live-approvals invariant separately guards that
        # those tasks stay at Status Approval. Without this clause the parked
        # task reads identically to one nobody has touched: recM60eTkHuO7fTdV
        # (Sefton HMO licence fee, 23 Viola Street, due 28 Aug, parked to
        # 27 Sep) would have reported a violation every morning until 27 Sep,
        # which trains the routine to skim the count — and the genuinely
        # unattended council tax summons was sitting in the same list of three.
        # Blank-safe by construction: an empty date field is falsey in Airtable,
        # so AND({Deferred Until}, ...) is FALSE when blank and NOT() keeps the
        # task in the population. The control deliberately still matches the
        # FULL overrun population, so a typo'd field name here fails loudly
        # instead of quietly excluding everything.
        "name": "hard-deadline-passed-still-open",
        "table": TASKS,
        "incident": "3 Jul – 24 Aug 2026 — dated legal response windows in scanned post closed unread; no task ever carried the date",
        "asserts": "hard-deadline task with its date passed, and not deliberately parked to a future date => the task is closed",
        "violation": (
            "AND({Hard Deadline} = 1, {Due Date}, {Due Date} < TODAY(), "
            "{Status} != 'Completed', {Status} != 'Cancelled', "
            "NOT(AND({Deferred Until}, {Deferred Until} > TODAY())), "
            "FIND('UC verification:', {Task Name}) = 0)"
        ),
        "control": "AND({Hard Deadline} = 1, {Due Date})",
        "control_means": "hard-deadline tasks carrying a due date (the population triage stamps)",
        "fields": ["Task Name", "Status", "Due Date", "Hard Deadline", "Deferred Until"],
    },
    {
        # THE OTHER HALF OF THE SAME INCIDENT (4 Sep 2026, finding
        # 20260904-daily-ops-450). The invariant above only ever sees a task
        # that is already MARKED Hard Deadline — and almost none were. On
        # 4 Sep 2026, 448 tasks carried `POST:` in their name and SIX had the
        # box ticked, so the guard above had been reading an empty field and
        # reporting nothing wrong for two months. The date was never lost in
        # the letter: the post-manager routine lifts it out and emails it on a
        # line of its own ("Deadline: 2026-09-29"). Nothing in the agent path
        # read that line, and the description only ever held a truncated Gmail
        # snippet that stops before it, so the date never reached Airtable at
        # all. scripts/create-agent-task.py now parses it and stamps Due Date
        # and Hard Deadline together; this asserts the stamp actually happened.
        #
        # Scope is mail-derived tasks only (POST: / INBOUND:), because there a
        # stated deadline IS the obligation. The control is deliberately the
        # honest population — tasks whose description states a date — which is
        # small and brand new, so `field_probe` keeps an empty day reporting
        # WAITING rather than BROKEN while still catching a field rename.
        "name": "stated-deadline-is-a-hard-deadline",
        "table": TASKS,
        "incident": "3 Jul – 4 Sep 2026 — the post-manager stated the deadline on every scanned letter; 442 of 448 POST tasks reached Airtable with Hard Deadline empty, so every guard keyed on it stayed silent",
        "asserts": "mail-derived task whose description states a deadline date => Hard Deadline is ticked",
        "violation": (
            "AND(OR(FIND('POST:', {Task Name}) > 0, FIND('INBOUND:', {Task Name}) > 0), "
            "OR(FIND('Deadline: 20', {Description}) > 0, "
            "FIND('DEADLINE FROM THE LETTER: 20', {Description}) > 0), "
            "{Hard Deadline} != 1)"
        ),
        "control": (
            "AND(OR(FIND('POST:', {Task Name}) > 0, FIND('INBOUND:', {Task Name}) > 0), "
            "OR(FIND('Deadline: 20', {Description}) > 0, "
            "FIND('DEADLINE FROM THE LETTER: 20', {Description}) > 0))"
        ),
        "control_means": "mail-derived tasks whose description states a deadline date (the population this chain must stamp)",
        "field_probe": ("OR(LEN({Task Name} & '') >= 0, LEN({Description} & '') >= 0, "
                        "{Hard Deadline} >= 0)"),
        "fields": ["Task Name", "Due Date", "Hard Deadline"],
    },
    {
        # THE STAMPED DATE IS THE DUE DATE (28 Oct 2026, finding
        # 20261024-phase-3-1067). The invariant above only asks whether Hard
        # Deadline is TICKED. Four tasks created on 23 Oct 2026 had it ticked,
        # carried the letter's date on the stamped marker line, and still held
        # the creation day in Due Date, because the duplicate gate's
        # "two hard dates keep the earlier" kept a model-judged creation day
        # over a code-parsed 27 Oct and 4 Nov. Hard Deadline plus a creation
        # day makes a task overdue the next morning, so the chase is dated
        # wrong AND hard-deadline-passed-still-open fills with dates that were
        # never deadlines (it read 15 on 24 Oct with these four inside it).
        # The marker is written by create-agent-task.py's apply_letter_deadline
        # and by nothing else, so its date is the letter's own.
        #
        # A formula, over real descriptions, so no fixture test can see it.
        "name": "stamped-letter-deadline-is-the-due-date",
        "table": TASKS,
        "incident": "23 Oct 2026 — four open tasks stamped 2026-10-27 and 2026-11-04 from the letter and held Due Date 2026-10-23, the day they were created",
        "asserts": "open task carrying a DEADLINE FROM THE LETTER line => its Due Date is that date",
        # A card RAISED ABOUT this invariant quotes the stamped line verbatim as
        # its evidence, so it joins the population it reports on and the check
        # can never clear (finding 20261109-phase-2-1248: recU4TebZkJOD8skY,
        # raised 8 Nov, quoted recypOxnK6GYf1pAK's stamp and was flagged itself
        # from 9 Nov). The meta-task is taken OUT of the violation, not matched
        # more loosely: every phase-2 card carries both of these headers and
        # nothing else does, so a real post task cannot be excused by accident.
        # The control still counts it, so a typo in the stamp still fails loudly.
        "violation": (
            "AND(FIND('DEADLINE FROM THE LETTER: 20', {Description}) > 0, "
            "NOT(AND(FIND('Raised by daily-ops phase 2', {Description}) > 0, "
            "FIND('THE INVARIANT asserts', {Description}) > 0)), "
            "{Status} != 'Completed', {Status} != 'Cancelled', "
            "OR({Due Date} = BLANK(), "
            "MID({Description}, FIND('DEADLINE FROM THE LETTER: ', {Description}) + 26, 10) "
            "!= DATETIME_FORMAT({Due Date}, 'YYYY-MM-DD')))"
        ),
        "control": (
            "AND(FIND('DEADLINE FROM THE LETTER: 20', {Description}) > 0, "
            "{Status} != 'Completed', {Status} != 'Cancelled')"
        ),
        "control_means": "open tasks carrying the stamped letter deadline (the only population this bug can corrupt)",
        # Small and recent, so an empty day must read WAITING, not BROKEN,
        # while a renamed field still fails loudly.
        "field_probe": ("OR(LEN({Description} & '') >= 0, LEN({Status} & '') >= 0, "
                        "LEN({Due Date} & '') >= 0)"),
        "fields": ["Task Name", "Status", "Due Date", "Hard Deadline"],
    },
    {
        # `Completion Date` is a dateTime and `Due Date` is a plain date, which
        # Airtable reads as midnight. So the original formula
        # (`{Completion Date} <= {Due Date}`) scored EVERY task finished on its
        # own due date as late — only work finished a full day early ever passed.
        # It reported Mica at 11% and Ericamae at 4% when the honest by-day
        # figures were 40% and 63%. A fixture test cannot see this: it is a
        # formula over real data shapes, so it has to be checked live.
        # Any comparison of a dateTime against a date needs this treatment.
        "name": "on-time-counts-the-due-date-itself",
        "table": TASKS,
        "incident": "Aug 2026 — 'Completed On Time' compared a dateTime to a date, marking 105 of Mica's and 137 of Ericamae's on-the-day completions late",
        "asserts": "completed ON the due date => Completed On Time = 1",
        "violation": (
            "AND({Is Complete} = 1, {Completion Date}, {Due Date}, "
            "IS_SAME({Completion Date}, {Due Date}, 'day'), "
            "{Completed On Time} != 1)"
        ),
        "control": ("AND({Is Complete} = 1, {Completion Date}, {Due Date}, "
                    "IS_SAME({Completion Date}, {Due Date}, 'day'))"),
        "control_means": "tasks finished on the exact day they were due (the only population this bug can corrupt)",
        # TRUE for every record and touches all three fields, so a renamed or
        # typo'd field still fails loudly rather than returning a quiet zero.
        "field_probe": ("OR({Completed On Time} >= 0, {Is Complete} >= 0, "
                        "LEN({Completion Date} & '') >= 0, LEN({Due Date} & '') >= 0)"),
        "fields": ["Task Name", "Due Date", "Completion Date", "Completed On Time"],
    },
    {
        # Airtable stamps "Not Started" on every project the Strategy push
        # creates, and for a year nothing ever cleared it. Both display copies
        # of the health rule then returned early on that value, so the quarter's
        # real position was never calculated. It is invisible by construction:
        # the dashboard looked calm, the projects looked new, and the only
        # symptom was a number that never moved.
        #
        # scripts/sync-project-status.mjs writes the derived status daily. This
        # is the control on that job — a job that stops running, or runs and
        # writes nothing, is indistinguishable from a healthy one otherwise.
        #
        # 7 days, not 0: inside the first 5% of a quarter "Not Started" is the
        # correct derived answer (see js/project-health.js), and 5% of a 91-day
        # quarter is ~4.5 days.
        "name": "started-projects-are-not-still-not-started",
        "table": PROJECTS,
        "incident": "Aug 2026 — 5 Q3 projects read 'Not Started' from 1 Jul to 3 Aug while sitting at 0 of 48 tasks and £0 of an £1,850 target",
        # Tightened from 7 days to any day after the start (Kevin, 2 Oct 2026: a project
        # counts as started from its start date, so day two is already late). The window
        # it replaced let a genuinely running project read Not Started for a week.
        "asserts": "any day after the start date AND not closed => status is no longer 'Not Started'",
        "violation": (
            "AND({Project Status} = 'Not Started', "
            "{Days from Start Date} > 0, "
            "LEN({Closed On} & '') = 0)"
        ),
        "control": "AND({Days from Start Date} > 0, LEN({Closed On} & '') = 0)",
        "control_means": "open projects whose start date has passed (the only population that can go stale)",
        # TRUE for every record and touches all three fields, so a renamed field
        # fails loudly instead of returning a quiet zero.
        "field_probe": ("OR(LEN({Project Status} & '') >= 0, {Days from Start Date} >= 0, "
                        "LEN({Closed On} & '') >= 0)"),
        "fields": ["Project Name", "Project Status", "Days from Start Date"],
    },
    {
        # An OPEN task carrying a Completion Date. Found 7 Aug 2026 by the
        # agent-dispatch routine; measured the same day at 143 open tasks, every
        # one of which also carries a Completed Month.
        #
        # It is not one bad bulk edit. The dates spread across late Apr and early
        # May 2026 and the statuses are mixed (56 Upcoming, 41 Today, 27
        # Approval, 16 blank, 3 Overdue), which is the shape of tasks that were
        # completed, had the date stamped by the "Change Status to Completed"
        # automation (see os/tasks/workflow.html), and were later REOPENED
        # without anything clearing the stamp. Reopening is the uncovered path.
        #
        # Why it matters beyond tidiness: `Completed Month` is what monthly
        # throughput is grouped by, so an open task counts toward a month it was
        # never finished in, and it inflates April/May for ever. A fixture test
        # cannot see this — it is the shape of real data, not of the code.
        #
        # NOTE ON FIRST RUN: this invariant fails immediately, because the 143
        # are still there. That is deliberate and correct — the alternative is
        # knowing about them and staying quiet. Clearing them is a bulk write on
        # Kevin's own data and is his call, not the sweep's.
        "name": "open-tasks-carry-no-completion-date",
        "table": TASKS,
        "incident": "Aug 2026 — 143 open tasks carried a Completion Date and Completed Month from Apr/May, inflating monthly throughput with work that was never finished",
        "asserts": "not completed => no Completion Date",
        "violation": "AND({Is Completed} = 0, {Completion Date})",
        # Every open task: the exact population a stale stamp can corrupt. If
        # this ever matches nothing the run FAILS rather than reading as clean.
        "control": "{Is Completed} = 0",
        "control_means": "open tasks (the only population that can carry a stale completion stamp)",
        # TRUE for every record and touches all three fields, so a rename or a
        # typo 422s loudly instead of returning a quiet zero. Note the base has
        # BOTH {Is Complete} and {Is Completed}; this uses {Is Completed}, which
        # is the one the 143 figure was measured against.
        #
        # Every term is LEN(x & '') >= 0, never a bare `{x} >= 0`. Measured here
        # 7 Aug 2026: `{Is Completed} >= 0` alone matches 6,864 of 7,023+ records,
        # i.e. it is FALSE for the ~159 whose value is blank — the CLAUDE.md trap
        # that blanked 8,667 transactions. Inside this OR the LEN terms happen to
        # rescue it, so the probe was not broken; it was one edit away from being
        # broken, and the day someone drops the other two terms it silently stops
        # covering blanks. Coercing to text is true for blank and populated alike.
        "field_probe": ("OR(LEN({Is Completed} & '') >= 0, LEN({Completion Date} & '') >= 0, "
                        "LEN({Completed Month (YYYY-MM)} & '') >= 0)"),
        "fields": ["Task Name", "Status", "Completion Date", "Completed Month (YYYY-MM)"],
    },
    {
        # Tasks.Category is a formula with two branches:
        #
        #   IF({Amount In (GBP)} > 0,  "AR - Variable",
        #   IF({Amount Out (GBP)} > 0, "AP - Variable", ""))
        #
        # and `Amount Out (GBP)` is itself the formula `0`. A literal zero. So
        # the AP branch is unreachable BASE-WIDE and every task carrying money is
        # coded AR, whatever direction the money actually goes. Verified 13 Aug
        # 2026: "Fwd: Invoice INV-0549 from PPE & Sons Heating & Plumbing Ltd"
        # (£168, a bill Kevin OWES) reads "AR - Variable", i.e. money owed TO
        # him. So does "Fwd: Cleaning Invoice".
        #
        # This is invisible in every other check. The formula is valid, the field
        # renders, the value is a plausible string, and nothing is ever blank.
        # The agents found it the only way it can be found: one proposed an
        # AR-to-AP correction and the write could not take effect, because
        # Category is a formula and has no writable side.
        #
        # NOTE ON LAYER: this is an Airtable-side bug. A fixture test cannot see
        # it — it would stub out the formula that is broken. Hence a live
        # invariant, per the CLAUDE.md table.
        #
        # It is expressed through the CONTROL on purpose. There is no per-record
        # violation to find: every record is equally miscoded, and no formula can
        # tell an AP task from an AR one while the input that would distinguish
        # them is hardcoded to zero. What CAN be asserted is that the AP branch
        # is reachable at all. The control asks for one single task with a
        # non-zero Amount Out (GBP); while the formula is `0` that matches
        # nothing and the run FAILS with "asserting nothing", which is the
        # truthful report. It starts passing the day the formula is repaired.
        #
        # FIXED 21 Aug 2026 on Kevin's explicit instruction, after this check had
        # sat red and failed the whole sweep. What was done and why:
        #
        #   Amount Out (GBP):  0                        -> IF(ABS({Amount})>0, ABS({Amount}), 0)
        #   Amount In  (GBP):  IF({Amount},{Amount},0)  -> 0
        #
        # BOTH had to change. Fixing only Amount Out would have made this control
        # pass while every task stayed coded AR, because Category tests Amount In
        # FIRST and that branch matched everything. The sweep would have gone green
        # with the bug fully intact -- the exact fake-pass this file exists to stop.
        #
        # The rollup the earlier note nominated as 'the intended source'
        # (fldptiq0PPQ6Qr2J8) was MEASURED before being trusted, and returns 0 on
        # every task including ones with Reconciled TX Count = 1. Not fit for
        # purpose; that route was abandoned rather than shipped blind.
        #
        # WHY PAYABLES-ONLY. All 263 money-carrying tasks were reviewed. 257 are
        # unambiguously bills (contractors, HMRC, councils, utilities, bailiffs).
        # An intermediate attempt keyed direction off a Tenant/Tenancy link and was
        # WRONG: 43 of the 49 it coded AR were contractor bills at a tenanted
        # property. No field separates the remaining 6 'Tenant/Tenancy Agreement'
        # tasks, and name-matching would make a string load-bearing. Those 6 carry a
        # rent figure as REFERENCE data, and rent income is already counted from
        # Tenancies (Expected Monthly Rent), so coding them AR would DOUBLE-COUNT
        # rent. Tasks is a payables ledger. The base's own parallel 'AP *' fields
        # already said so (AP Category is a literal), which the generic set now matches.
        #
        # Verified after the change: 263/263 read AP, 0 have a non-zero Amount In,
        # and 200 no-Amount tasks were checked to confirm a blank record still yields
        # no category and no figure. That blank check is mandatory here: this is the
        # edit class that blanked Report Amount on 8,667 txns in Jul 2026.
        #
        # The violation below now uses the EN DASH. Category emits U+2013 and this
        # formula was written with a plain hyphen, so it could never have matched a
        # single record: a guard that could not fire, under a control that could not
        # pass. Finding 20260813-agent-dispatch-121.
        "name": "task-category-ap-branch-is-reachable",
        "table": TASKS,
        "incident": "Aug 2026 — Amount Out (GBP) was the literal formula 0, so Tasks.Category could never return AP and all 263 payables were coded as receivables",
        "asserts": "the AP branch of Category is reachable, and no task carrying an outflow is coded AR",
        # No per-record violation exists — see the note above. The assertion is
        # carried entirely by the control.
        "violation": "AND(ABS({Amount Out (GBP)}) > 0, {Category} = 'AR – Variable')",
        "control": "ABS({Amount Out (GBP)}) > 0",
        "control_means": "tasks with a real money-OUT figure (empty means Amount Out (GBP) has been reverted to a constant and no task can be coded AP again)",
        "fields": ["Task Name", "Amount", "Category", "Amount Out (GBP)", "Amount In (GBP)"],
    },
    {
        # A KPI marked automated carries a green "Auto" badge on the dashboard,
        # which reads as "this number maintains itself". When the compute code
        # cannot run, the badge stays and the value stays blank — the one state
        # that looks like "no data yet" rather than "broken".
        #
        # That is exactly what happened: the 6 May 2026 hardening banned the
        # backtick character outright, silently blocking five compute scripts,
        # one of them on a backtick inside a COMMENT. Two live KPIs never
        # produced a number between 6 May and 9 Aug and nothing said so.
        #
        # If a KPI claims to be automated and carries code, it must have run.
        "name": "automated-kpis-have-actually-run",
        "table": PROJECTS,
        "incident": "Aug 2026 — the compute denylist blocked 5 KPI scripts on a backtick; 2 live KPIs sat blank behind an 'Auto' badge for 3 months",
        # "Never ran" is not enough on its own. Written that way, this check
        # would NOT have caught the incident it was written for: had those two
        # KPIs computed even once before 6 May, the stamp would have sat there
        # for ever and the check would have been green through the entire
        # three-month outage. It has to catch "stopped running" too, so a KPI
        # whose stamp has not moved in 14 days counts as broken.
        #
        # The compute runs in the browser, so a fortnight of nobody opening the
        # dashboard also trips it. That is the correct answer, not noise: the
        # numbers really are that old.
        "asserts": "automated AND has compute code AND project open => KPI Last Updated is set AND fresher than 14 days",
        "violation": (
            "AND({KPI Automated} = 1, "
            "LEN({KPI Compute Code} & '') > 0, "
            "LEN({Closed On} & '') = 0, "
            "OR(LEN({KPI Last Updated} & '') = 0, "
            "IS_BEFORE({KPI Last Updated}, DATEADD(TODAY(), -14, 'days'))))"
        ),
        "control": ("AND({KPI Automated} = 1, LEN({KPI Compute Code} & '') > 0, "
                    "LEN({Closed On} & '') = 0)"),
        "control_means": "open projects with automated KPI compute code (the only population this can silently kill)",
        "field_probe": ("OR({KPI Automated} >= 0, LEN({KPI Compute Code} & '') >= 0, "
                        "LEN({KPI Last Updated} & '') >= 0)"),
        "fields": ["Project Name", "KPI Name", "KPI Automated", "KPI Last Updated"],
    },
    {
        # Kevin's Q4 2026 real estate projects are steered by three KPIs that nobody types
        # in: named units let, named rent in payment, properties compliant. The dashboard
        # works each one out on load and saves it to its project. The general check above
        # allows 14 days, which is too slow for numbers Roy and the agents are worked
        # against weekly. These four must have been saved in the last 2 days (the fourth,
        # the Intus move, joined 10 Oct 2026 as a one-quarter exception to the cap of three).
        #
        # The compute refuses to save when its inputs did not load (ctx.reKpis throws on a
        # red alarm), so a dead compliance fetch or a missing named unit stops the stamp
        # moving and lands here, rather than saving a calm-looking 0.
        "name": "q4-real-estate-kpis-are-current",
        "table": PROJECTS,
        "incident": "Q3 2026 — the real estate project KPI was read off a mixed personal-and-property basis all quarter; the Q4 KPIs are automated on the condition that they say so when they stop",
        "asserts": "each of the four Q4 2026 real estate projects, while open => KPI Automated, compute code present, KPI Last Updated within 2 days",
        "violation": (
            "AND(OR(RECORD_ID() = 'recYhSC4pQTWAjD1o', RECORD_ID() = 'reczzyVGR4Ci8CFob', "
            "RECORD_ID() = 'recpaMGugoVrwTJde', RECORD_ID() = 'recGUIJ28kfPJBwy8'), "
            "LEN({Closed On} & '') = 0, "
            "OR(NOT({KPI Automated} = 1), "
            "LEN({KPI Compute Code} & '') = 0, "
            "LEN({KPI Last Updated} & '') = 0, "
            "IS_BEFORE({KPI Last Updated}, DATEADD(NOW(), -2, 'days'))))"
        ),
        # The four records themselves. If an id is mistyped or a record is deleted the
        # control matches fewer than it should; zero fails the run outright.
        "control": ("OR(RECORD_ID() = 'recYhSC4pQTWAjD1o', RECORD_ID() = 'reczzyVGR4Ci8CFob', "
                    "RECORD_ID() = 'recpaMGugoVrwTJde', RECORD_ID() = 'recGUIJ28kfPJBwy8')"),
        "control_means": "the four Q4 2026 real estate project records (retire this check when the quarter is closed)",
        # All four or the check is asserting on fewer projects than it claims to.
        "control_expected": 4,
        "field_probe": ("OR({KPI Automated} >= 0, LEN({KPI Compute Code} & '') >= 0, "
                        "LEN({KPI Last Updated} & '') >= 0, LEN({Closed On} & '') >= 0)"),
        "fields": ["Project Name", "KPI Name", "KPI Automated", "KPI Last Updated"],
    },
    {
        # The dated update line (Kevin, 10 Oct 2026: the projects overview's last piece). The 06:45
        # project-status-sync job writes one on every open project each morning. A line that stops
        # moving is the failure a trust surface must report, so the dashboard flags it after 2 days
        # and this check fails the sweep.
        "name": "project-updates-are-current",
        "table": PROJECTS,
        "incident": "Oct 2026 — KPI Last Updated is re-stamped by every dashboard load, so it never showed whether anything moved; the update line exists to say so, and must not go quiet",
        "asserts": "every open project (not closed, not completed) => Latest Update written within 2 days",
        "violation": (
            "AND(LEN({Closed On} & '') = 0, NOT({Project Completed?}), {Project Status} != 'Completed', "
            "OR(LEN({Latest Update At} & '') = 0, IS_BEFORE({Latest Update At}, DATEADD(NOW(), -2, 'days'))))"
        ),
        "control": "AND(LEN({Closed On} & '') = 0, NOT({Project Completed?}), {Project Status} != 'Completed')",
        "control_means": "open projects the 06:45 job must write an update line on",
        "field_probe": "OR(LEN({Latest Update At} & '') >= 0, LEN({Latest Update} & '') >= 0, LEN({Closed On} & '') >= 0)",
        "fields": ["Project Name", "Latest Update At", "Latest Update"],
    },
    {
        # The Runpreneur Q4 2026 project KPIs (Kevin, 10 Oct 2026: every new project's metric updates
        # itself). Same rule as the real estate check above: the dashboard works each out on load and
        # saves it, and refuses to save when the money record did not load, so a dead read stops the
        # stamp moving and lands here rather than saving a calm £0.
        "name": "runpreneur-q4-kpis-are-current",
        "table": PROJECTS,
        "incident": "Oct 2026 — the Runpreneur headline (£76,920) had a record behind only £6,922; its metrics are automated on the condition that they say so when they stop",
        "asserts": "each Runpreneur Q4 2026 project, while open => KPI Automated, compute code present, KPI Last Updated within 2 days",
        "violation": (
            "AND(OR(RECORD_ID() = 'recvnvG2vNROrBG9P', RECORD_ID() = 'rec2VlYDH1bxyfQQP'), "
            "LEN({Closed On} & '') = 0, "
            "OR(NOT({KPI Automated} = 1), "
            "LEN({KPI Compute Code} & '') = 0, "
            "LEN({KPI Last Updated} & '') = 0, "
            "IS_BEFORE({KPI Last Updated}, DATEADD(NOW(), -2, 'days'))))"
        ),
        "control": "OR(RECORD_ID() = 'recvnvG2vNROrBG9P', RECORD_ID() = 'rec2VlYDH1bxyfQQP')",
        "control_means": "the Runpreneur Q4 2026 project records this check covers, by id (retire it when the quarter is closed)",
        "control_expected": 2,
        "field_probe": ("OR({KPI Automated} >= 0, LEN({KPI Compute Code} & '') >= 0, "
                        "LEN({KPI Last Updated} & '') >= 0, LEN({Closed On} & '') >= 0)"),
        "fields": ["Project Name", "KPI Name", "KPI Automated", "KPI Last Updated"],
    },
    {
        # The Site Map's "Update All Out-of-Sync SOPs" button writes a Pending row here
        # and then told Kevin the work was "Processing". Nothing processes it: the SOP
        # phase was absorbed into daily-ops and never wired back, so a request could sit
        # Pending indefinitely behind a green tick. The button now says "waiting for a
        # writer" (js/sitemap.js), and this makes the waiting audible: anything Pending
        # for more than 48 hours is work that has been forgotten, not work in progress.
        #
        # A fixture test cannot see this — it is the age of real rows in a real table.
        #
        # NOTE ON THE CONTROL: today (16 Aug 2026) the table holds 19 rows and ZERO are
        # Pending, so the control is legitimately empty and the run reports WAITING
        # rather than BROKEN. The field_probe still catches a renamed field. Back-tested
        # by swapping only the status term to 'Completed' — same fields, same date
        # clause — which matched 18 of the 19 rows, so the formula fires when a row
        # qualifies.
        "name": "sop-queue-not-abandoned",
        "table": "tbltuZz5Omrpo7t1x",  # SOP Update Queue
        "incident": "Aug 2026 — the Site Map queued SOP updates nothing consumes and reported them as 'Processing'",
        "asserts": "SOP request Pending => requested within the last 48 hours",
        "violation": "AND({Status} = 'Pending', IS_BEFORE({Requested At}, DATEADD(NOW(), -48, 'hours')))",
        "control": "{Status} = 'Pending'",
        "control_means": "queued-but-unprocessed SOP requests (the only rows that can be abandoned)",
        "field_probe": ("OR(LEN({Status} & '') >= 0, LEN({Requested At} & '') >= 0, "
                        "LEN({Request} & '') >= 0)"),
        "fields": ["Request", "Status", "Requested At", "Page ID"],
    },
    {
        # Kevin's four-line shape, adopted 21 Aug 2026 after 137 cold emails produced
        # zero replies. The first touch asks a question the reader can answer in one
        # line; the booking link moves to touch 2 or 3, after they have replied. The
        # rule lives in .claude/skills/prospect-daily/SKILL.md §4.5, which is a PROMPT.
        # Nothing mechanical stops the agent drifting back to pasting the link, and
        # this engine has drifted before: the PECR gate was "a field the agent wrote
        # about its own work" until Aug 2026. A prompt without a guard is a preference.
        #
        # Only UNSENT drafts are checked. The 130 already sent carry the link by design
        # and are history, not defects.
        #
        # Back-tested read-only on 21 Aug 2026: control 137, the same FIND without the
        # status bound matched 130 historical drafts (so the FIND genuinely fires), and
        # the violation itself returned 0.
        "name": "first-touch-carries-no-booking-link",
        "table": PROSPECTS,
        "incident": "Aug 2026 — 137 cold emails asked a stranger to book a calendar slot before exchanging a word; zero replies, zero bookings",
        "asserts": "unsent cold-email draft => no booking link in the first touch",
        "violation": ("AND({Contact Route} = 'Email sequence (Ltd)', "
                      "{Status} = 'Ready for Review', {Draft Message} != '', "
                      "FIND('book-a-demo', {Draft Message}))"),
        "control": "AND({Contact Route} = 'Email sequence (Ltd)', {Draft Message} != '')",
        "control_means": "cold-email drafts (the population the first-touch rule governs)",
        "fields": ["Name", "Company", "Status", "Contact Route", "Draft Message"],
    },
    {
        # The tenant-finding chain (Kevin, 25 Sep 2026). A form sign-up with no stage is on
        # no list: Roy is never told, and the monitor that should say so is the same job
        # that failed to screen it. This asks the table directly, so a chain that has
        # stopped still shows up here. The class of failure is the Payment Run's: 70 days
        # with every check green because none asked "did the feed actually run".
        #
        # NOTE ON THE CONTROL: form sign-ups start at zero (the 248 imported past
        # applicants carry a Legacy Ref and a stage), so it reports WAITING until the first
        # real sign-up; field_probe still catches a renamed field. Back-tested read-only on
        # 25 Sep 2026 with the same shape pointed at the imported rows (Legacy Ref set, stage
        # 'Past applicant', created before 2 days from now): 154 rows, the imported count, so
        # the formula fires when a row qualifies. 'New' is NOT a violation: it is the known
        # state of a sign-up with no date of birth, which the chain's monitor flags itself.
        "name": "tenant-signups-get-screened",
        "table": "tbliYKA44VBFeLduP",  # Tenant Leads
        "incident": "Sep 2026 design: an unscreened sign-up reaches nobody, and the chain's own monitor cannot report a chain that stopped",
        "asserts": "a form sign-up older than 2 days has a stage (the screen step writes one every run)",
        "violation": ("AND(LEN({Legacy Ref} & '') = 0, LEN({Stage} & '') = 0, "
                      "IS_BEFORE(CREATED_TIME(), DATEADD(TODAY(), -2, 'days')))"),
        "control": "LEN({Legacy Ref} & '') = 0",
        "control_means": "sign-ups from the form (the only rows the screen step creates a stage for)",
        "field_probe": "OR(LEN({Legacy Ref} & '') >= 0, LEN({Stage} & '') >= 0, LEN({Name} & '') >= 0)",
        "fields": ["Name", "Stage", "Legacy Ref"],
    },
    {
        # The insurance tasks the daily certificate watch raises (scripts/certificate_watch.py)
        # reach Kevin's 09:00 brief ONLY through the Hard Deadline tick and a Due Date: the
        # brief's deadline list keys on the tick, whoever holds the task
        # (scripts/slack-automation/money-daily-worker.js selectDeadlines). In Sep 2026 three
        # landlord policies renewed with no replacement quote and nothing told Kevin in time. A
        # tick wiped later (the Some Day automation clears Status, Due Date and Assignee) would
        # take the line off the brief with no error, so this checks it stays on.
        # Back-tested 7 Oct 2026 by evaluating the same violation over open "INSURANCE:" tasks,
        # read-only: it returns the open ones with no tick, so the formula fires.
        "name": "insurance-quote-task-reaches-the-brief",
        "table": TASKS,
        "incident": "Sep 2026 — three landlord policies renewed with no replacement quote; Oct 2026 design: the watch's tasks reach the brief by the Hard Deadline tick alone",
        "asserts": "an open insurance task raised by the certificate watch (renewal quote, renewal passed, premium rise) carries the Hard Deadline tick and a Due Date",
        # The keys are certificate_watch.INSURANCE_KEY and PREMIUM_KEY; a formula sees
        # the rich-text Description as plain text.
        "violation": ("AND(OR(FIND('CERTWATCH-INSURANCE ', {Description}), "
                      "FIND('CERTWATCH-PREMIUM ', {Description})), "
                      "{Status} != 'Completed', {Status} != 'Cancelled', "
                      "OR(NOT({Hard Deadline}), NOT({Due Date})))"),
        "control": ("OR(FIND('CERTWATCH-INSURANCE ', {Description}), "
                    "FIND('CERTWATCH-PREMIUM ', {Description}))"),
        "control_means": "tasks the certificate watch raised for a landlord insurance renewal or a premium rise",
        # The watch raises one only inside 30 days of a renewal, so the population is
        # legitimately empty for weeks at a time.
        "field_probe": "OR(LEN({Description} & '') >= 0, {Hard Deadline} = 1, LEN({Due Date} & '') >= 0)",
        "fields": ["Task Name", "Status", "Hard Deadline", "Due Date"],
    },
    {
        # The tenant-chain row on the Estate Status board is Kevin's proof the chain works
        # (his condition for letting Roy take its tasks unasked, 25 Sep 2026). A row that
        # stopped updating looks exactly like a chain with nothing to report, so its age is
        # checked here, outside the job that writes it. 26 hours: one missed 08:10 run.
        "name": "tenant-chain-monitor-is-current",
        "table": "tblZVrdzivyBueZVf",  # Estate Status
        "incident": "Sep 2026 design: a monitor that stops writing reads as all-clear (the 70-day Payment Run feed)",
        "asserts": "the tenant-chain status row was written in the last 26 hours",
        "violation": "AND({Key} = 'tenant-chain', IS_BEFORE({Last Run}, DATEADD(NOW(), -26, 'hours')))",
        "control": "{Key} = 'tenant-chain'",
        "control_means": "the one tenant-chain row (written by every run of scripts/tenant-leads.py)",
        "field_probe": "OR(LEN({Key} & '') >= 0, LEN({Last Run} & '') >= 0)",
        "fields": ["Key", "Last Run", "Status", "Detail"],
    },
    {
        # The rent-position row is the Rent line on Kevin's Home screen (2 Oct 2026, phase 1 of
        # the Accounts Receivable agent). Home says "has not run today" when the row is old, but only
        # to someone looking at Home; this check finds a stopped rent check whoever is looking.
        # It runs at 07:30 and 12:30, so 26 hours is a whole day of missed runs.
        "name": "rent-position-is-current",
        "table": "tblZVrdzivyBueZVf",  # Estate Status
        "incident": "Oct 2026 design: a rent check that stops writing reads as nobody late",
        "asserts": "the rent-position status row was written in the last 26 hours",
        "violation": "AND({Key} = 'rent-position', IS_BEFORE({Last Run}, DATEADD(NOW(), -26, 'hours')))",
        "control": "{Key} = 'rent-position'",
        "control_means": "the one rent-position row (written by every run of scripts/rent-check.py)",
        "field_probe": "OR(LEN({Key} & '') >= 0, LEN({Last Run} & '') >= 0)",
        "fields": ["Key", "Last Run", "Status", "Detail"],
    },
    {
        # The triage history book is WHERE HUMANS FILED each sender's mail, and it is
        # the only thing stopping the agent filing from its own guesses. It is rebuilt
        # weekly. It stopped rebuilding on 1 Sep 2026 and nobody found out for 24 days
        # (finding 20260926-exceptions-627): every rebuild failed on the Gmail
        # per-minute metric, the cooldown deferred each one with a soothing line, and
        # the slot exited 0. The freshness check has to live OUTSIDE the job that
        # writes the book, for the same reason the tenant-chain row above does.
        # 14 days = two missed weekly rebuilds.
        "name": "triage-history-book-is-current",
        "table": "tblK1aGR7dYYYX2Bo",  # Triage History Book
        "incident": "Sep 2026 — the book went 24 days without a rebuild; three slots a day reported ok while the agent filed against 1 Sep sender knowledge",
        "asserts": "every history-book row was rebuilt within the last 14 days",
        # Last Built is singleLineText holding an ISO datetime, so it needs parsing:
        # IS_BEFORE on the bare text returns nothing and reads as a pass for ever.
        "violation": ("AND(LEN({Last Built} & '') > 0, "
                      "IS_BEFORE(DATETIME_PARSE({Last Built}), "
                      "DATEADD(NOW(), -14, 'days')))"),
        "control": "LEN({Last Built} & '') > 0",
        "control_means": "history-book rows carrying a build stamp (the population a dead rebuild staleness-corrupts)",
        "field_probe": "OR(LEN({Sender} & '') >= 0, LEN({Last Built} & '') >= 0)",
        # Deliberately NOT Sender: the violation sample is printed into the sweep
        # log and quoted into reports, and this repo is public. inbound-triage.py
        # holds the same rule for runs.log. The build stamp is what is wrong here,
        # and the record id is enough to find the row.
        "fields": ["Dominant", "Last Built"],
    },
]


def scan_all(pat, table, fields):
    """Every record in a table, paginated. For invariants that compare records to each
    other — filterByFormula can only test one record at a time."""
    records = []
    offset = None
    while True:
        qs = urllib.parse.urlencode({"pageSize": "100"})
        for f in fields:
            qs += "&" + urllib.parse.urlencode({"fields[]": f})
        if offset:
            qs += "&" + urllib.parse.urlencode({"offset": offset})
        url = f"{API_BASE}/v0/{BASE_ID}/{table}?{qs}"
        req = urllib.request.Request(url, headers={"Authorization": f"Bearer {pat}"})
        try:
            with urllib.request.urlopen(req, timeout=60) as resp:
                body = json.load(resp)
        except urllib.error.HTTPError as e:
            detail = e.read().decode("utf-8", "replace")[:200]
            raise RuntimeError(f"HTTP {e.code}: {detail}") from None
        except Exception as e:
            raise RuntimeError(f"request failed: {e}") from None
        if "error" in body:
            raise RuntimeError(f"Airtable error: {body['error']}")
        records += body.get("records", [])
        offset = body.get("offset")
        if not offset:
            return records


def _first_alias(copies):
    """The account alias of the first copy that HAS one, never blindly copies[0].

    Found 2026-11-07 (finding 20261107-phase-2-1235): a duplicate pair sits on two
    DIFFERENT Airtable Account records for one real bank account, and only one of
    them carries an alias. Reading copies[0] alone made 20 of 36 reported pairs read
    "(unknown account)", so the operator could not tell which account to go and look
    at. Fall back to the **Account record ids, which are always present on a linked
    row, rather than to a word that names nothing.
    """
    for copy in copies:
        alias = copy["fields"].get("Account Alias (from **Account)")
        if isinstance(alias, list):
            alias = next((a for a in alias if a), None)
        if alias:
            return alias
    account_ids = []
    for copy in copies:
        linked = copy["fields"].get("**Account") or []
        if isinstance(linked, str):
            linked = [linked]
        for rec in linked:
            if rec and rec not in account_ids:
                account_ids.append(rec)
    if account_ids:
        return "(no alias; account " + ", ".join(account_ids) + ")"
    return "(unknown account)"


def _bank_tx_id(record):
    """The bank's own transaction id, read out of the raw open-banking payload.

    This is the only identifier that survives a feed migration. **Plaid TX ID is
    "<providerAccountId>--<providerTxId>", and the provider has changed BOTH halves:
    on 20 Aug 2026 Fintable moved Santander onto a "gocardless_v3_<sha256>" id
    scheme, so the same payment arrived under a different account id AND a different
    provider tx id. The bank's own transactionId was byte-identical on both copies.
    """
    raw = record["fields"].get("**Raw") or ""
    match = re.search(r'"transactionId"\s*:\s*"([^"]+)"', raw)
    return match.group(1) if match else None


def _signed_amount_key(record):
    """The bank's own SIGNED amount for this row, as a comparable string.

    A copy of one payment carries the same signed amount. The two legs of a
    transfer between two of the bank's own accounts do not: they carry one
    transactionId and opposite signs (finding 20261117-agent-dispatch-1339).

    Read from the raw payload's transactionAmount.amount, which is the bank's own
    figure, and fall back to **GBP. Returns (key, is_zero); key is None when
    neither can be read, which groups such rows on the bank id alone rather than
    losing the detection.
    """
    raw = record["fields"].get("**Raw") or ""
    match = re.search(r'"transactionAmount"\s*:\s*\{[^}]*?"amount"\s*:\s*"?(-?[0-9.]+)"?', raw)
    text = match.group(1) if match else record["fields"].get("**GBP")
    if text is None or text == "":
        return None, False
    try:
        value = float(text)
    except (TypeError, ValueError):
        return None, False
    # Normalised to pence so "-5.00", "-5" and -5.0 are one key.
    return str(int(round(value * 100))), round(value, 2) == 0


def check_reimport_duplicates(pat):
    """Same bank transaction imported twice — one real payment, two records.

    Found 2026-07-21: three Santander accounts were re-linked, so the feed re-imported
    their history under a NEW Plaid account id. 64 duplicate transactions, £2,316 of
    double-counted money, sitting in the Wealth and P&L figures unnoticed for months.

    Found AGAIN 2026-08-20 — and the check written for the first incident could not
    see the second. It keyed on the suffix of **Plaid TX ID, assuming a re-import
    changes only the account-id prefix. Fintable migrated Santander onto a
    "gocardless_v3_<sha256>" id scheme, which changed the suffix too, so the two
    copies landed under two different keys and the check reported 0 violations while
    201 duplicates sat in the table (£31,443.90 in, £31,650.67 out, re-imported across
    Feb, Mar, May and Jun 2026). A guard that keys on a value the vendor owns is only
    as stable as the vendor's schema.

    So key on the bank's own transactionId out of **Raw, which was identical on both
    copies. Matching on date+amount instead would flag genuine same-day same-value
    pairs (two £56.99 Amazon charges on 20 Mar 2026 were real, not duplicates) — the
    bank id does not have that problem.

    The bank id alone is not the whole key, though (finding 20261117-agent-dispatch-1339,
    raised 17 Nov 2026 and re-raised on six mornings, high by 22 Dec). A bank issues ONE
    transactionId for BOTH legs of a transfer between two accounts it holds, so every
    Monese move between the current account and the Presents pot read as a duplicate
    pair. Read live on 23 Dec 2026: 16 of 17 violations were those legs (+5 on one
    account, -5 on the other, net zero), and the 17th was a 0.00 foreign-currency memo
    line the bank sends beside a real charge. The invariant had failed on exit 1 every
    morning since at least 1 Dec on a clean population, and a daily red that is always
    wrong is a daily red nobody reads.

    So the key is the bank id AND the SIGNED amount, and a row whose amount is zero is
    never a copy of anything. A re-import copies one payment, so both copies carry the
    same signed amount and still pair; transfer legs carry opposite signs and no longer
    do. The key is deliberately NOT split by account: the Jul 2026 incident was a
    re-link that landed the copies under a NEW account id, and tests/reimport-duplicate-key.js
    pins that shape.

    Returns (violations, control_population).
    """
    records = scan_all(pat, TX, ["**Raw", "**Plaid TX ID",
                                 "Account Alias (from **Account)", "**Account",
                                 "**GBP", "**Date"])
    by_key = {}
    control = 0
    for r in records:
        bank_id = _bank_tx_id(r)
        if not bank_id:
            continue
        control += 1
        amount_key, is_zero = _signed_amount_key(r)
        if is_zero:
            continue
        by_key.setdefault((bank_id, amount_key), []).append(r)

    violations = []
    for (bank_id, _amount_key), copies in by_key.items():
        if len(copies) < 2:
            continue
        alias = _first_alias(copies)
        account_ids = []
        for copy in copies:
            linked = copy["fields"].get("**Account") or []
            if isinstance(linked, str):
                linked = [linked]
            for rec in linked:
                if rec and rec not in account_ids:
                    account_ids.append(rec)
        violations.append({
            "account": alias,
            # The account RECORD ids, not only the display alias: the false pairs this
            # check used to report read identically to a real one without them.
            "account_ids": account_ids,
            "date": copies[0]["fields"].get("**Date"),
            "amount": copies[0]["fields"].get("**GBP"),
            "copies": len(copies),
            "bank_transaction_id": bank_id,
            "feed_ids": sorted({str(c["fields"].get("**Plaid TX ID") or "(none)") for c in copies}),
            "ids": [r["id"] for r in copies],
        })
    return violations, control


def check_bms_duplicates(pat):
    """Two Business Monthly Summary rows for the same business and month.

    Found 2026-08-18: 11 duplicate Real Estate months. The per-transaction
    "Transaction to BMS Table Linking" automation was a find-or-create — it fired
    once per transaction, so a bulk import ran hundreds of concurrent copies, none
    of which found a record for the month because none existed yet, and each made
    its own. Nine of the eleven pairs were created in the SAME SECOND.

    The reason this matters is not tidiness. Each month's transactions were split
    across the two rows, so every Real Estate monthly figure from April 2025 was
    computed on a fraction of the month. October 2025 reported revenue of
    36,682.65 against a true 37,180.65, and a gross profit understated by
    1,423.23. Nothing errored and every number looked plausible, which is why it
    ran for fifteen months.

    A filterByFormula cannot see this: "another row shares my key" is a group-by,
    not a row predicate. Hence a scan.

    Returns (violations, control_population).
    """
    records = scan_all(pat, BMS, ["BMS Key"])
    by_key = {}
    control = 0
    for r in records:
        key = str(r["fields"].get("BMS Key") or "").strip()
        if not key:
            continue
        control += 1
        by_key.setdefault(key, []).append(r["id"])

    violations = [
        {"bms_key": key, "copies": len(ids), "ids": sorted(ids)}
        for key, ids in sorted(by_key.items())
        if len(ids) > 1
    ]
    return violations, control


KPI_LIBRARY_JS = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "js", "kpi-library.js")


def _kpi_stems(text):
    """Significant-word stems (5-char prefixes) — mirrors the matcher in js/kpi-library.js."""
    return {w[:5] for w in re.split(r"[^a-z]+", str(text).lower()) if len(w) >= 5}


def _load_kpi_library_entries():
    """Parse the KPI_LIBRARY entries out of js/kpi-library.js.

    The page's data array is the CANONICAL library (docs/kpi-library-spec.md
    holds the rationale). A parse yielding suspiciously few entries means the
    file moved or the format changed — that is a broken check, so it raises
    rather than quietly asserting against an empty library.
    """
    try:
        with open(KPI_LIBRARY_JS, encoding="utf-8") as fh:
            src = fh.read()
        start = src.index("const KPI_LIBRARY = [")
        end = src.index("];", start)
    except (OSError, ValueError) as e:
        # Raise RuntimeError so the runner marks THIS check ERROR instead of
        # the whole sweep crashing (bit on 1 Aug 2026: a stale checkout without
        # js/kpi-library.js took down every other invariant with it).
        raise RuntimeError(f"cannot read the KPI library from {KPI_LIBRARY_JS}: {e}")
    block = src[start:end]
    entries = []
    for m in re.finditer(r"name: '((?:[^'\\]|\\.)*)'[\s\S]*?how: '((?:[^'\\]|\\.)*)'", block):
        entries.append((m.group(1).replace("\\'", "'"), m.group(2).replace("\\'", "'")))
    if len(entries) < 10:
        raise RuntimeError(
            f"parsed only {len(entries)} entries from {KPI_LIBRARY_JS} — the library data moved or "
            "changed format; fix this parser before trusting the check again"
        )
    return entries


def check_kpi_library_coverage(pat, library_entries=None):
    """Every live automated project KPI has a KPI Library counterpart.

    Added 2026-08-01, the day the library shipped. The library seeds client
    dashboards; a KPI that goes live on a project without a library template
    means the library has silently fallen behind Kevin's own build — exactly
    the drift the standing "write every KPI generically" rule exists to
    prevent. The page's health bar runs this same test, but only when the tab
    is opened; this is the scheduled version that fires without a browser.

    Matching is stem overlap on significant words (5-char prefixes), the same
    matcher the page uses, so word order and -ed/-ing endings don't false-flag.

    Returns (violations, control_population). Control = open projects carrying
    KPI compute code; Kevin always has at least one, so zero means the query
    or field names broke, not that measurement stopped.
    """
    entries = library_entries if library_entries is not None else _load_kpi_library_entries()
    entry_stems = [(name, _kpi_stems(name + " " + how)) for name, how in entries]
    formula = (
        'AND(LEN({KPI Name} & "") > 0, {Closed On} = BLANK(), '
        'LEN({KPI Compute Code} & "") > 0)'
    )
    live = query(pat, PROJECTS, formula, ["Project Name", "KPI Name"])
    violations = []
    for r in live:
        kpi = str(r["fields"].get("KPI Name") or "")
        ks = _kpi_stems(kpi)
        if not any(ks & stems for _, stems in entry_stems):
            violations.append({
                "project": r["fields"].get("Project Name"),
                "kpi": kpi,
                "fix": "add the template to KPI_LIBRARY in js/kpi-library.js (and the rationale to docs/kpi-library-spec.md) in the same change that added the KPI",
                "id": r["id"],
            })
    return violations, len(live)


# ─── A BRIEF DAY THAT CANNOT BE REBUILT ──────────────────────────────
#
# Finding 20261013-worker-auditor-855. 5 Oct 2026's row holds the fallback stub
# ("Slack post failed: invalid_blocks") and the written brief was never stored,
# so the row cannot be rebuilt. The check is right; the day is gone. Left alone
# it failed every morning until 26 Oct, when the 21-day window drops the date,
# and every agent slot re-read and re-annotated the same closed day.
#
# An entry here is NOT a silence. The violation stops being counted and is
# printed as an ACKNOWLEDGED line instead, so it stays visible every run.
# Keyed on date AND record id together, so a NEW row on that same date (the
# duplicate-row bug) still fails. Never add a start date instead: that would
# blind the check to everything before it, and it keeps mattering after the
# window has rolled past.
ACKNOWLEDGED_BRIEF_GAPS = {
    "2026-10-05": {
        "record": "recwxCjRvfEaluUtX",
        "reason": "fallback stub only (Slack post failed: invalid_blocks); the written brief "
                  "was never stored, so the row cannot be rebuilt. Rewriting it to pass would "
                  "hide the evidence. Task rec4ccYAcaf0AIfxG.",
        "acknowledged": "2026-10-22",
    },
    "2026-10-27": {
        "record": "recsf1UPbPlgHyPl3",
        "reason": "fallback stub only (Slack post failed: invalid_blocks); the written brief "
                  "was never stored, so the row cannot be rebuilt. Precedent 5 Oct, task "
                  "recGgA3Y5vYrHEBaT. Task rec9iW3NF1mCwJsZb.",
        "acknowledged": "2026-10-30",
    },
    "2026-11-17": {
        "record": "recw6bgggAZatdMD1",
        "reason": "fallback stub only, 345 characters ('The CEO brief could not be written today. "
                  "The money message was sent instead.'); the written brief was never stored, so "
                  "the row cannot be rebuilt. Precedents 5 Oct and 27 Oct. Kevin acknowledged the "
                  "day as lost: task recOglPE98O2FGffV completed 2026-11-18T15:32:58Z.",
        "acknowledged": "2026-12-03",
    },
}


def _brief_gap_acknowledged(date, ids):
    """The acknowledgement for this violation, or None. Matches on date AND the
    single record id, so a second row on that date is never covered."""
    entry = ACKNOWLEDGED_BRIEF_GAPS.get(date)
    if not entry:
        return None
    if list(ids) != [entry["record"]]:
        return None
    return entry


def check_ceo_brief_complete(pat):
    """Every past weekday CEO brief is finished, and each date appears exactly once.

    Found 2026-07-31. Two bugs hid behind the same shape. `gatherHuddle` in the worker read
    an Airtable response by field ID without asking for field IDs, so it silently returned
    "no huddle today" on EVERY run: the 07:30 department huddle's conclusion was binned, and
    the missing record id sent storeBrief down its POST branch, writing a duplicate row for
    the day instead of filling in the 07:30 stub. Separately the brief blew past max_tokens
    and the JSON never closed, so `Full Brief` stayed empty and Kevin got a money-only DM.

    Neither bug raised anything. "No huddle ran" is also what a genuinely quiet day looks
    like, and an empty `Full Brief` on today's row is normal until 09:00. A failure shaped
    exactly like a normal morning is why this needs a live check rather than a fixture.

    Only dates STRICTLY BEFORE today are asserted on, so a run before 09:00 is not a false
    red. Weekends are skipped: the cron is Mon-Fri.

    Returns (violations, control_population).
    """
    import datetime

    rows = query(pat, BRIEFS, "IS_AFTER({Date}, DATEADD(TODAY(), -21, 'days'))",
                 fields=["Date", "One Thing", "Full Brief"], page_size=100)
    today = datetime.datetime.now(datetime.timezone.utc).date().isoformat()

    # Second control (finding 20261006-phase-2-758). The fallback test below reads keys out of the
    # Full Brief JSON. If the worker ever stops writing that shape, every row parses to nothing and
    # the test reads as a clean pass for ever. So prove the shape is still there: at least one row in
    # the window must parse as JSON carrying 'headline' or 'fallback'. None does => control 0 =>
    # CONTROL_FAILED, which is loud, rather than a silent green.
    shape_seen = 0
    for r in rows:
        body = r["fields"].get("Full Brief") or ""
        try:
            parsed = json.loads(body)
        except (ValueError, TypeError):
            continue
        if isinstance(parsed, dict) and ("headline" in parsed or "fallback" in parsed):
            shape_seen += 1

    by_date = {}
    control = 0
    for r in rows:
        date = str(r["fields"].get("Date") or "")
        if not date:
            continue
        # A weekday in the past is the only population either bug could corrupt.
        if date >= today or datetime.date.fromisoformat(date).weekday() >= 5:
            continue
        control += 1
        by_date.setdefault(date, []).append(r)

    violations = []
    for date, recs in sorted(by_date.items()):
        if len(recs) > 1:
            violations.append({
                "date": date,
                "problem": f"{len(recs)} rows for one date — the 09:00 store POSTed instead of PATCHing the 07:30 stub",
                "ids": [r["id"] for r in recs],
            })
        for r in recs:
            body = r["fields"].get("Full Brief") or ""
            if not body:
                violations.append({
                    "date": date,
                    "problem": "Full Brief empty on a past weekday — the 09:00 brief never landed",
                    "ids": [r["id"]],
                })
                continue
            # Non-empty is not populated (finding 20261006-phase-2-758). On 21 Sep and 5 Oct 2026 the
            # row held a 345-byte fallback stub saying "Brief failed today" and this invariant passed
            # it, so the morning went unseen. A real brief runs 2,500 to 7,000 chars.
            problem = _brief_not_written(body)
            if problem:
                violations.append({"date": date, "problem": problem, "ids": [r["id"]]})
    # Acknowledged days are printed, never counted (finding 20261013-worker-auditor-855).
    kept = []
    for v in violations:
        entry = _brief_gap_acknowledged(v.get("date"), v.get("ids") or [])
        if entry:
            print(f"    ACKNOWLEDGED {v['date']} {entry['record']}: {v['problem']}"
                  f" — acknowledged {entry['acknowledged']}: {entry['reason']}")
            continue
        kept.append(v)
    violations = kept

    if not shape_seen:
        # The Full Brief JSON shape has gone. Report nothing as clean.
        return violations, 0
    return violations, control


FALLBACK_MIN_CHARS = 1000   # the two known fallbacks were 345 and 470; the thinnest real brief 2,504


def _brief_not_written(body):
    """Why this Full Brief is not a brief Kevin can read, or None when it is one."""
    try:
        parsed = json.loads(body)
    except (ValueError, TypeError):
        # Jul 2026: the brief blew past max_tokens and the JSON never closed.
        if len(body) < FALLBACK_MIN_CHARS:
            return (f"Full Brief is {len(body)} chars and does not parse as JSON — the brief was cut off "
                    f"(under {FALLBACK_MIN_CHARS})")
        return None
    if not isinstance(parsed, dict):
        return "Full Brief JSON is not an object — nothing can read it"
    if parsed.get("fallback"):
        return ("Full Brief is the FALLBACK stub, not a brief: "
                + str(parsed.get("fallback_reason") or "no fallback_reason recorded"))
    if str(parsed.get("headline") or "").strip().lower() == "brief failed today":
        return "Full Brief headline is 'Brief failed today' — the 09:00 brief did not get written"
    if len(body) < FALLBACK_MIN_CHARS:
        return f"Full Brief is only {len(body)} chars (under {FALLBACK_MIN_CHARS}) — a stub, not a brief"
    return None



INVOICES = "tblkOTKIG2Tyiy9aM"  # Dashboard Invoices (the Payment Run list)


def _payment_run():
    """scripts/payment-run.py as a module. Its file name has a hyphen, so it is
    loaded by path; importing it runs nothing (its work sits under main())."""
    import importlib.util
    spec = importlib.util.spec_from_file_location(
        "payment_run", os.path.join(os.path.dirname(os.path.abspath(__file__)), "payment-run.py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def check_payments_came_through_the_list(pat):
    """Money left the business account for a bill that was never on the list.

    One rule and one classifier, both in scripts/payment-run.py, so the Friday
    report, the daily job and this check can never disagree about what counts
    as a hand-made payment. The window stops short of today because the bank
    feed lands late. This job is not queued behind the 06:30 payment-run-daily
    job, so it does not rely on that job having run: a payment the settle would
    claim counts as listed, worked out here in memory.

    Samples carry the transaction id and date only, never the payee or amount:
    this output can travel, and the repo is public."""
    import datetime
    pr = _payment_run()
    start, end = pr.unlisted_window(datetime.date.today(), 7)
    window = query(pat, TX,
                   "AND(NOT(IS_BEFORE({**Date}, '%s')), IS_BEFORE({**Date}, '%s'), {**GBP} < 0)"
                   % (start, end),
                   pr.OUTFLOW_FIELDS)
    business = [t for t in window
                if any(a in pr.BUSINESS_PAYMENT_ACCOUNTS
                       for a in t["fields"].get("Account Alias (from **Account)") or [])]
    rows = query(pat, INVOICES, "TRUE()")
    missing = pr.unlisted_transfers(window, rows)
    return [{
        "id": t["id"],
        "date": (t["fields"].get("**Date") or "")[:10],
        "problem": "paid from the business account and no Payment Run row claims it. Not a code bug. "
                   "Either the request reached Kevin some other way than an email to "
                   "info@agilelets.co.uk (his rule, 25 Sep 2026): find who asked and have them "
                   "email it. Or its row is on the list but the bank line does not name the payee: "
                   "link the row to this transaction.",
    } for t in missing], len(business)


def check_missed_compliance_has_task(pat):
    """Every required certificate with nothing in date on file has an open task.

    The rules are scripts/certificate_watch.py's (judge_missed), and the book is
    agent-dispatch.py's, read through the watch's own read_book: the same reads and
    the same controls as the 06:05 compliance-watch job that raises the tasks, so
    this fails only on what that job left behind. A broken read raises, so it
    reports ERROR, never a pass. `pat` is unused: agent-dispatch reads its own
    copy of the same PAT file.

    Samples carry the property's record id and the certificate type, never the
    address: this output can travel, and the repo is public."""
    import datetime
    from zoneinfo import ZoneInfo
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    import certificate_watch as cw
    try:
        book = cw.read_book(cw._dispatch())
    except RuntimeError:
        raise
    except Exception as e:                      # a network error must read ERROR, not kill the run
        raise RuntimeError(f"the compliance book read failed: {e}") from None
    today = datetime.datetime.now(ZoneInfo("Europe/London")).date().isoformat()
    items, _inactive = cw.missed_items(book["pages"])
    _covered, _held, found = cw.judge_missed(items, book["open"], book["keyed"], book["patterns"], today)
    judged = sum(1 for p in book["pages"] if p.get("active") and p.get("required"))
    return [{"id": it["propertyId"], "type": it["type"], "state": it["label"],
             "problem": "no in-date certificate on file and no open task; the 06:05 compliance-watch "
                        "job raises one, so it did not run or its create failed"} for it in found], judged


SCANS = [
    {
        "name": "missed-compliance-item-has-a-task",
        "asserts": "a required certificate with nothing in date on file (expired, undated or missing) => an open task carries it",
        "incident": "Oct 2026 — 20 lapsed certificates and 40 required items with no record, many with no task anywhere; nothing was going to happen to them",
        "control_means": "active properties carrying a list of required certificates (the population the book judges)",
        "run": check_missed_compliance_has_task,
    },
    {
        "name": "ceo-brief-complete",
        "asserts": "past weekday => exactly one CEO Briefs row, and its Full Brief is a written brief (not the fallback stub)",
        "incident": "Jul 2026 — huddle silently binned for 2 days + duplicate rows + a truncated brief; Kevin got a money-only DM. Oct 2026 — 21 Sep and 5 Oct held a 345-char 'Brief failed today' fallback stub and this check passed it, so the morning went unseen",
        "control_means": "CEO Briefs rows on past weekdays (the population both bugs corrupt)",
        "run": check_ceo_brief_complete,
    },
    {
        "name": "kpi-library-coverage",
        "asserts": "live automated project KPI => a KPI Library template exists for it",
        "incident": "Aug 2026 — the library seeds client dashboards; a live KPI with no template means the library fell behind the build",
        "control_means": "open projects carrying KPI compute code (the population the library must cover)",
        "run": check_kpi_library_coverage,
    },
    {
        "name": "one-monthly-summary-per-business-month",
        "asserts": "one business + one month => exactly one Business Monthly Summary row",
        "incident": "Aug 2026 — 11 duplicate Real Estate months split every monthly figure since Apr 2025; Oct 2025 revenue read 36,682.65 against a true 37,180.65",
        "control_means": "Business Monthly Summary rows carrying a key (the population a duplicate splits)",
        "run": check_bms_duplicates,
    },
    {
        "name": "no-reimport-duplicates",
        "asserts": "one bank transaction => one record (matched on the BANK's transaction id, not the feed provider's)",
        "incident": "Jul 2026 — Santander re-linked; 64 duplicates, £2,316 double-counted across Wealth and P&L. Aug 2026 — Fintable moved Santander onto gocardless_v3 ids; 201 duplicates, and the Jul guard reported 0 because it keyed on the provider id the migration changed",
        "control_means": "transactions carrying a bank transaction id in their raw feed payload (the population a re-import duplicates)",
        "run": check_reimport_duplicates,
    },
    {
        "name": "payments-came-through-the-list",
        "asserts": "a hand-made payment from the business account => a Payment Run row claims it (Matched Transaction)",
        "incident": "Sep 2026 — 30+ contractor payments (1 Aug to 24 Sep) left the business account with no row on the Payment Run, because the requests never came by email; and a paid 90 pound gas certificate stayed listed as owed for four days",
        "control_means": "business-account outflows in the window (proves the bank feed and the query both work)",
        "run": check_payments_came_through_the_list,
    },
]


def load_pat():
    path = os.path.expanduser("~/.config/od/airtable_pat")
    try:
        with open(path) as fh:
            pat = fh.read().strip()
    except OSError:
        sys.stderr.write(f"FATAL: cannot read Airtable PAT at {path}\n")
        sys.exit(2)
    if not pat:
        sys.stderr.write(f"FATAL: Airtable PAT at {path} is empty\n")
        sys.exit(2)
    return pat


def query(pat, table, formula, fields=None, page_size=100, limit=None):
    """Return ALL records matching formula, following Airtable's offset token.

    Raises on API error rather than reporting a false pass — an auth failure must
    never look like 'zero violations'.

    The pagination is the point. Until 9 Aug 2026 this function read one page and
    stopped, so any violation population larger than a page was reported at exactly
    the page size. On 9 Aug the open-tasks-carry-no-completion-date invariant printed
    "100 VIOLATION(S)" when the truth was 143 — a round number that reads as a real
    count and never errors. This is the same anti-pattern that made the AI
    Reconciliation Accuracy card report 66/100 against a 259-row window, and it was
    living inside the script written to catch that class of bug.

    `limit` stops early for existence-only reads (the field probe wants one row, not
    the whole table). It caps the result; it never causes a silent under-count,
    because every caller that reports a NUMBER leaves it unset.
    """
    records = []
    offset = None
    while True:
        params = {"filterByFormula": formula, "pageSize": str(page_size)}
        qs = urllib.parse.urlencode(params)
        for f in fields or []:
            qs += "&" + urllib.parse.urlencode({"fields[]": f})
        if offset:
            qs += "&" + urllib.parse.urlencode({"offset": offset})
        url = f"{API_BASE}/v0/{BASE_ID}/{table}?{qs}"
        req = urllib.request.Request(url, headers={"Authorization": f"Bearer {pat}"})
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:
                body = json.load(resp)
        except urllib.error.HTTPError as e:
            detail = e.read().decode("utf-8", "replace")[:200]
            raise RuntimeError(f"HTTP {e.code}: {detail}") from None
        except Exception as e:
            raise RuntimeError(f"request failed: {e}") from None
        if "error" in body:
            raise RuntimeError(f"Airtable error: {body['error']}")
        records += body.get("records", [])
        offset = body.get("offset")
        if not offset or (limit is not None and len(records) >= limit):
            return records[:limit] if limit is not None else records


REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def write_full_violations(results, repo=None, today=None):
    """Write every violation of every failed invariant to a dated JSON file.

    The printed report caps each failure at 5 samples to stay readable, which on
    18 Oct 2026 meant a run that found 30 duplicate transaction ids named 5 of
    them and said nothing about the other 25 (finding 20261018-phase-2-974). The
    routine that works the failure reads the report, so the full list needs a
    home it can open. Same shape and naming as drift-scan's
    monitoring/drift-exceptions-{date}.json. Returns the repo-relative path, or
    None when nothing failed.
    """
    fails = [r for r in results if r.get("status") == "FAIL"]
    if not fails:
        return None
    repo = repo or REPO
    today = today or datetime.date.today().isoformat()
    out_dir = os.path.join(repo, "monitoring")
    os.makedirs(out_dir, exist_ok=True)
    path = os.path.join(out_dir, "data-invariants-%s.json" % today)
    payload = {
        "date": today,
        "failed_invariants": [
            {
                "name": r["name"],
                "count": r["count"],
                "incident": r.get("incident"),
                "violations": r.get("all_violations", r.get("samples", [])),
            }
            for r in fails
        ],
    }
    with open(path, "w") as f:
        json.dump(payload, f, indent=2)
    return os.path.relpath(path, repo)


def render_report(results, full_path, failed):
    """The printed report, as lines.

    A function rather than inline prints so a test can drive the real thing: the
    18 Oct 2026 report said "30 VIOLATION(S)" and then listed 5 with nothing
    saying the list was cut (finding 20261018-phase-2-974).
    """
    out = ["Live Airtable data invariants", "=" * 60]
    for r in results:
        mark = {"PASS": "PASS  ", "FAIL": "FAIL  ", "ERROR": "ERROR ",
                "CONTROL_FAILED": "BROKEN", "SKIP": "WAITING"}[r["status"]]
        out.append(f"{mark} {r['name']}")
        out.append(f"       asserts: {r['asserts']}")
        if r["status"] == "PASS":
            out.append(f"       checked against {r['control_population']}+ live records — no violations")
        elif r["status"] == "FAIL":
            shown = len(r["samples"])
            if shown < r["count"]:
                out.append(f"       {r['count']} VIOLATION(S) — showing {shown} of {r['count']}")
            else:
                out.append(f"       {r['count']} VIOLATION(S)")
            out.append(f"       regression of: {r['incident']}")
            for sample in r["samples"]:
                out.append(f"         {sample}")
            if shown < r["count"]:
                where = full_path or "(not written: see --json output)"
                out.append(f"       full list of all {r['count']}: {where}")
        else:
            out.append(f"       {r['detail']}")
        out.append("")
    out.append("=" * 60)
    waiting = sum(1 for r in results if r["status"] == "SKIP")
    summary = "all invariants hold" if not failed else "INVARIANT BROKEN — do not deploy"
    if waiting and not failed:
        summary += f" ({waiting} waiting for their first live record)"
    out.append("RESULT: " + summary)
    return out


def main():
    as_json = "--json" in sys.argv
    pat = load_pat()
    results = []
    failed = False

    for inv in INVARIANTS:
        entry = {"name": inv["name"], "asserts": inv["asserts"]}
        try:
            # Control first: prove the filter can actually fire. Without this, a typo'd
            # field name returns zero rows and reads as a pass forever.
            # Existence check, not a count — `limit` keeps it to one page. The
            # report says "N+ live records" for exactly this reason.
            control = query(pat, inv["table"], inv["control"], page_size=100, limit=100)
            if not control:
                # An empty control is normally a typo'd field name, which would
                # read as a pass forever — so it fails hard. But a brand-new
                # feature legitimately has no traffic yet, and a check that goes
                # red every day for that is a check nobody reads.
                #
                # `field_probe` tells the two apart. It is a formula that is TRUE
                # for every record AND references the same fields. If the field
                # names are wrong Airtable rejects the formula outright; if they
                # are right it returns rows even when the real population is
                # zero. Probe passes + control empty = SKIP, not BROKEN.
                probe_ok = False
                probe_err = ""
                if inv.get("field_probe"):
                    try:
                        probe_ok = bool(query(pat, inv["table"], inv["field_probe"],
                                              page_size=1, limit=1))
                    except RuntimeError as e:
                        probe_err = str(e)
                if probe_ok:
                    entry.update(
                        status="SKIP",
                        detail=f"no records yet in the population this guards ({inv['control_means']}); "
                               f"field names verified live, so this starts asserting the moment there are",
                    )
                else:
                    entry.update(
                        status="CONTROL_FAILED",
                        detail=f"control matched 0 records ({inv['control_means']}) — this check is asserting nothing"
                               + (f"; field probe also failed: {probe_err}" if probe_err else ""),
                    )
                    failed = True
                results.append(entry)
                continue

            expected = inv.get("control_expected")
            if expected is not None and len(control) != expected:
                entry.update(
                    status="CONTROL_FAILED",
                    detail=f"control matched {len(control)} records, expected exactly {expected} "
                           f"({inv['control_means']}) — a record is missing, so this check is asserting on less than it claims",
                )
                failed = True
                results.append(entry)
                continue

            violations = query(pat, inv["table"], inv["violation"], inv["fields"])
            if violations:
                entry.update(
                    status="FAIL",
                    count=len(violations),
                    incident=inv["incident"],
                    samples=[{"id": r["id"], **r["fields"]} for r in violations[:5]],
                    # The printed report keeps 5 samples so the log stays readable.
                    # The FULL list goes to the dated JSON below: on 18 Oct 2026 a
                    # report showed 5 of 30 duplicate transaction ids with nothing
                    # saying it was cut, so the routine that works the failure could
                    # only ever name 5 (finding 20261018-phase-2-974).
                    all_violations=[{"id": r["id"], **r["fields"]} for r in violations],
                )
                failed = True
            else:
                entry.update(status="PASS", control_population=len(control))
        except RuntimeError as e:
            entry.update(status="ERROR", detail=str(e))
            failed = True
        results.append(entry)

    # Cross-record invariants. Same control discipline as the formula ones: if the
    # scan sees no eligible population, that is a BROKEN check, not a pass.
    for scan in SCANS:
        entry = {"name": scan["name"], "asserts": scan["asserts"]}
        try:
            violations, control = scan["run"](pat)
            if not control:
                entry.update(
                    status="CONTROL_FAILED",
                    detail=f"control matched 0 records ({scan['control_means']}) — this check is asserting nothing",
                )
                failed = True
            elif violations:
                entry.update(
                    status="FAIL",
                    count=len(violations),
                    incident=scan["incident"],
                    samples=violations[:5],
                    all_violations=list(violations),
                )
                failed = True
            else:
                entry.update(status="PASS", control_population=control)
        except RuntimeError as e:
            entry.update(status="ERROR", detail=str(e))
            failed = True
        results.append(entry)

    full_path = write_full_violations(results)

    if as_json:
        payload = {"ok": not failed, "invariants": results}
        if full_path:
            payload["violations_file"] = full_path
        print(json.dumps(payload, indent=2))
    else:
        print("\n".join(render_report(results, full_path, failed)))

    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
