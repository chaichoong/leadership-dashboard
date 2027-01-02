// ══════════════════════════════════════════
// AGENT ACCURACY — the single source for how agent work is scored
// ══════════════════════════════════════════
//
// Loaded as a plain <script> by the Task OS and the Leadership Dashboard, and
// imported directly by tests/agent-accuracy.test.js. One copy, because two
// copies of a threshold drift and the two surfaces then disagree about whether
// an agent has earned autonomy.
//
// THE RULES (Kevin, 31 Jul 2026)
//   - Score per agent PER TASK TYPE, never blended. An agent can be excellent
//     at drafting and poor at analysis; a single number hides exactly that.
//   - Accurate = approved as-is + approved with minor edits.
//   - The bar needs BOTH: at least 20 decisions of that task type by that
//     agent, AND 90%+, AND no rejections in the last 10.
//   - Crossing the bar produces a RECOMMENDATION. Nothing ever auto-promotes.
//     The owner moves the gears; accuracy only advises.
//
// KNOWN LIMIT, stated rather than hidden: the outcome lives in one field on the
// task, so a task that went round twice keeps only its FINAL verdict. A round
// that ended in "changes requested" and was later approved counts once, as the
// approval.
(function (root) {
    'use strict';

    var APPROVAL_OUTCOMES = ['Approved as-is', 'Approved with minor edits', 'Changes requested', 'Rejected'];
    var APPROVAL_ACCURATE = ['Approved as-is', 'Approved with minor edits'];

    // ─── A REJECTION IS NOT ALWAYS A MARK AGAINST THE WRITER ──────────
    //
    // Measured 27 Aug 2026 across all 175 decisions Kevin had made. Of his 58
    // rejections, NOT ONE said the draft was wrong. Every one said the task
    // should not have existed: already handled, Roy's, too trivial, duplicate,
    // stale. Blended accuracy read 66.9%; on the drafts that were actually
    // judged AS drafts it was 96.7%.
    //
    // That gap was not cosmetic. Guardrail bands tighten automatically on this
    // number, so agents were being restricted for a failure upstream of them —
    // the Inbound Comms Response agent read 57% on correspondence while scoring
    // 100% on the eight drafts anyone had actually judged.
    //
    // So a rejection carrying one of these reasons leaves the draft-quality
    // bucket ENTIRELY. Not counted as accurate, not counted in the total: it is
    // evidence about whatever created the task, not about the agent that wrote
    // it. `Verdict Reason` on the task is where Kevin records which it was, in
    // one tap, at the moment he decides. He classifies; no model guesses.
    var RELEVANCE_REASONS = [
        'Already done elsewhere',
        'Roy owns it',
        'Not worth my attention',
        'Duplicate',
        'Parked for now',
        'No longer relevant',
    ];
    // The one reason that IS a judgement on the writing.
    var QUALITY_REASON = 'The work is wrong';
    // ── NONE OF THE SEVEN (4 Sep 2026) ───────────────────────────────
    // Kevin can always reject in his own words (his ruling, 28 Aug), and until
    // now those rejections stored NOTHING in Verdict Reason — indistinguishable
    // from a write that never happened, which is how five of them went unseen
    // between 1 and 3 Sep. They now store this instead: an explicit "he did not
    // say which kind", which counts exactly as a blank always did (an unknown,
    // never a pass) while being visible as a choice rather than a gap.
    var UNCLASSIFIED_REASON = 'Something else';
    // The label on the 63 rejections decided with no reason at all (Kevin,
    // 17 Sep 2026: label them, invent nothing). An unknown exactly as a blank
    // was. Kept identical to NO_REASON_LABEL in scripts/agent-accuracy-report.py
    // (tests/agent-trust-review.test.js).
    var NO_REASON_LABEL = 'No reason recorded';

    function isUnclassifiedRejection(item) {
        return item.outcome === 'Rejected'
            && (!item.reason || item.reason === UNCLASSIFIED_REASON
                || item.reason === NO_REASON_LABEL);
    }

    function isRelevanceFailure(item) {
        return item.outcome === 'Rejected'
            && RELEVANCE_REASONS.indexOf(item.reason || '') !== -1;
    }

    // ─── THE BAR (Kevin, 31 Jul 2026; MIN DAYS added 28 Aug 2026) ─────
    //
    // The day the first agent ever cleared this bar, the sample was checked and
    // all 26 of its decisions had happened in THREE DAYS — 3 on the 26th, 14 on
    // the 27th, 9 on the 28th. A burst, not a track record, and the report was
    // about to recommend autonomy on it.
    //
    // Kevin's ruling: an agent must hold the standard over a rolling 30 days
    // before it passes. Volume is not the same as consistency, and a busy
    // Tuesday can manufacture a sample in an afternoon. Elapsed time is the one
    // thing that cannot be manufactured.
    // ─── 90 DAYS IN A ROW (Kevin, 16 Nov 2026, decision card recinoFWz6fQ6JVVB) ───
    // Before any robot or category moves up a level, the bar must have held at
    // the end of EVERY one of the last 90 days, for every robot. Computed from
    // the same history, read as it stood at each day's end: no stored state.
    // Kept identical to HOLD_DAYS in scripts/agent-accuracy-report.py.
    var THRESHOLD = {
        minSample: 20,  // decisions of that task type by that agent
        minRate: 0.9,   // 90% accurate
        recentN: 10,    // and zero rejections in the last this-many
        minDays: 30,    // spanning at least this many days, first to last
        holdDays: 90,   // and all of it held at the end of every one of the last this-many days
    };

    /** Calendar days (UTC) between the oldest and newest dated decision in a
     *  bucket, the same count as span_days in scripts/agent-accuracy-report.py
     *  (its dates are the stamps' UTC date parts). Counting whole 24-hour
     *  periods instead made the page and the huddle differ by a day at the
     *  edge, which the 90-day rule (16 Nov 2026) turns into opposite answers.
     *  Undated entries are ignored rather than counted as today: treating a
     *  blank date as now would let a single dated decision look like a span. */
    function spanDays(items) {
        var days = (items || [])
            .map(function (i) { return Date.parse(i.at || ''); })
            .filter(function (t) { return !isNaN(t); })
            .map(function (t) { return Math.floor(t / 86400000); });
        if (days.length < 2) return 0;
        return Math.max.apply(null, days) - Math.min.apply(null, days);
    }

    /** The moments the bar is read at, newest first: now itself, then the end
     *  of each of the holdDays-1 days before it (UTC). Mirrors hold_points in
     *  scripts/agent-accuracy-report.py. */
    function holdPoints(now) {
        var d = new Date(now);
        var startOfToday = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
        var points = [now];
        for (var k = 1; k < THRESHOLD.holdDays; k++) points.push(startOfToday - (k - 1) * 86400000 - 1);
        return points;
    }

    /** The decisions as they stood at `point`: all of them at now itself (an
     *  undated one included, as the snapshot always counted it), and only the
     *  dated ones up to `point` before that. */
    function knownAt(items, point, now) {
        if (point === now) return items;
        return items.filter(function (i) {
            var t = Date.parse(i.at || '');
            return !isNaN(t) && t <= point;
        });
    }

    /** How many days in a row, back from now, barAt(items as they stood) held. */
    function daysHeld(items, now, barAt) {
        var held = 0;
        var points = holdPoints(now);
        for (var p = 0; p < points.length; p++) {
            if (!barAt(knownAt(items, points[p], now))) break;
            held++;
        }
        return held;
    }

    /** The bar over a set of decisions: 20+ judged, 90%+, clean last 10, 30+ days. */
    function barHolds(items) {
        var judged = items.filter(function (i) { return !isRelevanceFailure(i); }).sort(function (a, c) {
            return String(c.at || '').localeCompare(String(a.at || ''));
        });
        var total = judged.length;
        if (total < THRESHOLD.minSample) return false;
        var accurate = judged.filter(function (i) { return APPROVAL_ACCURATE.indexOf(i.outcome) !== -1; }).length;
        var recentRejections = judged.slice(0, THRESHOLD.recentN)
            .filter(function (i) { return i.outcome === 'Rejected'; }).length;
        return accurate / total >= THRESHOLD.minRate && recentRejections === 0
            && spanDays(judged) >= THRESHOLD.minDays;
    }

    // history: [{ agentId, taskType, outcome, at }]  (at = ISO string, may be blank)
    // names:   optional { agentId: 'Display name' }
    // now:     optional time in ms (default Date.now()): the end of the 90 days
    // → one row per agent × task type, newest decisions weighted into `recent`.
    function computeAgentAccuracy(history, names, now) {
        var lookup = names || {};
        var at = typeof now === 'number' ? now : Date.now();
        var buckets = {};
        (history || []).forEach(function (h) {
            if (!h || !h.agentId || !h.outcome) return;
            var type = h.taskType || 'Unclassified';
            var key = h.agentId + '||' + type;
            if (!buckets[key]) buckets[key] = { agentId: h.agentId, taskType: type, items: [] };
            buckets[key].items.push(h);
        });

        return Object.keys(buckets).map(function (key) {
            var b = buckets[key];
            // Newest first. Undated entries sort last so they can never
            // masquerade as recent and mask a fresh run of rejections.
            var items = b.items.slice().sort(function (a, c) {
                return String(c.at || '').localeCompare(String(a.at || ''));
            });
            // Split before counting anything. Relevance failures are not this
            // agent's work being judged, so they never touch its rate, its
            // sample, or its recent run — including the "no rejections in the
            // last 10" clause, which a single relevance failure could
            // otherwise use to block an agent from the bar indefinitely. That
            // is exactly what was blocking Writer/Correspondence at 95%.
            var relevance = items.filter(isRelevanceFailure);
            var judged = items.filter(function (i) { return !isRelevanceFailure(i); });

            var total = judged.length;
            var accurate = judged.filter(function (i) { return APPROVAL_ACCURATE.indexOf(i.outcome) !== -1; }).length;
            var rejected = judged.filter(function (i) { return i.outcome === 'Rejected'; }).length;
            var recent = judged.slice(0, THRESHOLD.recentN);
            var recentRejections = recent.filter(function (i) { return i.outcome === 'Rejected'; }).length;
            var rate = total ? accurate / total : 0;
            // Honesty about the past. Every decision made before 27 Aug 2026
            // carries no reason, and nothing may guess one on Kevin's behalf —
            // he is the only one who can tell "Roy owns this" (a rule) from
            // "wrong invoice number" (a one-off). They stay in the total, and
            // this count says how much of the score is therefore unexplained.
            var unclassified = judged.filter(isUnclassifiedRejection).length;
            // Measured across the JUDGED decisions, not the relevance failures:
            // the question is how long this agent has been doing THIS WORK to
            // this standard, and a rejected-as-irrelevant task is not evidence
            // either way.
            var days = spanDays(judged);
            var barToday = total >= THRESHOLD.minSample && rate >= THRESHOLD.minRate
                       && recentRejections === 0 && days >= THRESHOLD.minDays;
            var held = barToday ? daysHeld(items, at, barHolds) : 0;
            return {
                agentId: b.agentId,
                agentName: lookup[b.agentId] || b.agentId,
                taskType: b.taskType,
                spanDays: days,
                daysToGo: Math.max(0, THRESHOLD.minDays - days),
                total: total,
                accurate: accurate,
                rejected: rejected,
                rate: rate,
                recentRejections: recentRejections,
                // Not this agent's failure. Counted so it is never silently
                // dropped: these are the tasks that should not have reached
                // Kevin at all, and somebody has to own that number.
                relevanceFailures: relevance.length,
                unclassifiedRejections: unclassified,
                // On the bar today, and how many days in a row it has held.
                barToday: barToday,
                heldDays: held,
                ready: barToday && held >= THRESHOLD.holdDays,
            };
        }).sort(function (a, c) {
            return String(a.agentName).localeCompare(String(c.agentName))
                || String(a.taskType).localeCompare(String(c.taskType));
        });
    }

    // What the CEO huddle reads out. Wording matters: it is a recommendation to
    // Kevin, and it says so, because the moment this reads like a notification
    // of a change already made, the trust ramp is broken.
    function agentAutonomyRecommendations(rows) {
        return (rows || []).filter(function (r) { return r.ready; }).map(function (r) {
            return r.agentName + ' has cleared the bar on ' + r.taskType + ': '
                + Math.round(r.rate * 100) + '% over ' + r.total + ' approvals across '
                + r.spanDays + ' days, no rejections in the last '
                + Math.min(r.total, THRESHOLD.recentN)
                + ', and the bar has held on every one of the last ' + THRESHOLD.holdDays
                + ' days. Your call whether it runs that task type without the gate.';
        });
    }

    // The ONE way to count live agents across two populations that overlap:
    // legacy workflow agents (SOP JSON, sop.agent.state) and register role
    // agents (AI Agents table, Status). A register row may LINK a workflow
    // (its `Workflow` field) — that pair is one agent, not two. The dashboard
    // card once summed the populations raw while the Systemisation tab badge
    // subtracted the overlap, so the front page could exceed the tab it links
    // to. Same subtraction here, tested, shared.
    //   wfAgents:     [{ id, state }]                (state: 'live'|'testing'|…)
    //   registerRows: [{ status, workflowIds: [] }]  (status: 'Live'|'Built'|…)
    function countAgents(wfAgents, registerRows) {
        var linked = {};
        (registerRows || []).forEach(function (r) {
            (r.workflowIds || []).forEach(function (id) { linked[id] = true; });
        });
        var wfOnly = (wfAgents || []).filter(function (a) { return !linked[a.id]; });
        return {
            live: wfOnly.filter(function (a) { return a.state === 'live'; }).length
                + (registerRows || []).filter(function (r) { return r.status === 'Live'; }).length,
            testing: wfOnly.filter(function (a) { return a.state === 'testing'; }).length,
            wfOverlap: (wfAgents || []).length - wfOnly.length,
        };
    }

    // The second number: how much of what reached Kevin should never have.
    // Draft quality belongs to the agent that wrote it; relevance belongs to
    // whatever created the task. One number could never carry both.
    function relevanceScore(history) {
        var all = (history || []).filter(function (h) { return h && h.outcome; });
        var bad = all.filter(isRelevanceFailure).length;
        var classified = all.filter(function (h) {
            return !isUnclassifiedRejection(h);
        }).length;
        return {
            decisions: all.length,
            classified: classified,
            relevanceFailures: bad,
            // Share of CLASSIFIED decisions that were worth his time. Measured
            // against classified only, because an unclassified rejection is an
            // unknown, not a pass.
            rate: classified ? (classified - bad) / classified : 0,
        };
    }

    // ─── AUTONOMY LEVELS (Kevin's ruling, 7 Sep 2026; Chen Book 4 ch 5) ──
    //
    // Every decision an agent makes sits at one of three levels, decided per
    // CATEGORY of decision, never per agent. A = the agent acts (Kevin sees it
    // on "Handled without you"), B = drafted and Kevin approves, C = Kevin
    // only. The word "tier" is avoided: tier 1 already means the private legal
    // matter. scripts/agent-dispatch.py decides the level at submit and
    // VERIFIES the evidence; this table is the page's read-only copy for the
    // 15-Minute Dashboard, and tests/constant-drift.test.js keeps the two in
    // step.
    var AUTONOMY_LEVELS = {
        'close: duplicate':        { level: 'A', since: '2026-09-07' },
        'close: already handled':  { level: 'A', since: '2026-09-07' },
        'information only':        { level: 'A', since: '2026-09-04' },
        // A diary entry is a card again (Kevin, 18 Oct 2026): it goes in on his yes.
        'calendar entry':          { level: 'B', since: '2026-10-18' },
        'pass to Roy':             { level: 'A', since: '2026-09-07' },
        // Roy's assistant (24 Sep 2026): an answer to Roy's own request, or a
        // record of work logged for it, goes to info@ only, so nobody outside sees it.
        'roy answer':              { level: 'A', since: '2026-09-24' },
        'roy work logged':         { level: 'A', since: '2026-09-24' },
        // A STATUS ONLY update (Kevin, 14 Nov 2026, "Handled list, no card"): nothing to carry out
        // and nothing in its own words that asks anything of him, verified in code, on a tier-1 or
        // creditor task too. Listed under Handled without you; the task stays as it was.
        'status update':           { level: 'A', since: '2026-11-14' },
        'close: judgement':        { level: 'B' },
        'email: reply':            { level: 'B' },
        'email: quote request':    { level: 'B' },
        'email: OD outbound':      { level: 'B' },
        'content card':            { level: 'B' },
        'report':                  { level: 'B' },
        'recommendation':          { level: 'B' },
        'sign document':           { level: 'C' },
        // SIGN AS KEVIN (16 Oct 2026): his approval is the authority for one signature, so always his.
        'sign for Kevin':          { level: 'C', since: '2026-10-16' },
        'post letter':             { level: 'C' },
        'tier-1 matter':           { level: 'C' },
        'spend over the rule':     { level: 'C' },
    };
    // The money rule. Mirrors DECISION_MONEY in scripts/agent-dispatch.py.
    var DECISION_MONEY = { log: 25, inform: 100 };

    // The Notes marker agent-dispatch.py leaves on every Level A carry-out.
    var HANDLED_MARK = 'HANDLED WITHOUT YOU';

    // Shape-only classification of a decided task, for the dashboard's
    // per-category evidence. Same shapes the dispatcher's decision_level reads,
    // minus the evidence checks (a page cannot fetch the keeper). Returns one
    // of the AUTONOMY_LEVELS keys.
    function decisionCategory(output, taskType, name) {
        var raw = String(output || '');
        var nm = String(name || '');
        // Drop the tier-1 banner lines so the shape underneath is judged, but
        // remember it: a tier-1 matter is Level C whatever the shape.
        var tier1 = /(:rotating_light:|\u{1F6A8})\s*TIER\s*1\b/iu.test(raw) || /^\s*🚨?\s*TIER 1\./m.test(raw);
        var lines = raw.split('\n');
        var i = 0;
        while (i < lines.length && (!lines[i].trim() || (i < 3 && /TIER\s*1/i.test(lines[i])))) i++;
        var out = lines.slice(i).join('\n').trim();
        var up = out.toUpperCase();
        // A status update is Level A on a tier-1 task too (14 Nov 2026), so it is read before the banner wins.
        if (/^STATUS ONLY:/i.test(out)) return 'status update';
        if (tier1) return 'tier-1 matter';
        // Money before shape: a PASS TO ROY over the rule is a card whatever its shape.
        if (/^\s*SPEND:\s*£?\s*[\d,]+(?:\.\d+)?\s*(?:\/|per\s|a\s|each\s|every\s)?(?:month|week|year|quarter|annum|recurring|monthly|weekly|annually|yearly)\b/im.test(out)) return 'spend over the rule';
        var spend = /^\s*SPEND:\s*£?\s*([\d,]+(?:\.\d+)?)/im.exec(out);
        if (spend && parseFloat(spend[1].replace(/,/g, '')) > DECISION_MONEY.inform) return 'spend over the rule';
        if (/^SIGN-IN:/i.test(nm) || /^\s*SIGN-IN NEEDED:/im.test(out)) return 'information only';
        // Mirrors CLOSE_DUPLICATE_RE in scripts/agent-dispatch.py (widened 15 Sep
        // 2026: any "duplicate" line naming a record id, not only "duplicate of").
        if (/^CLOSE PROPOSAL:\s*duplicate\b[^\n]*?rec[A-Za-z0-9]{14}\b/i.test(out)) return 'close: duplicate';
        if (/^CLOSE PROPOSAL:\s*(?:already (?:handled|done|dealt with)|done already|handled)\b[^\n]*?\brec[A-Za-z0-9]{14}\b/i.test(out)) return 'close: already handled';
        if (up.indexOf('CLOSE PROPOSAL:') === 0) return 'close: judgement';
        if (up.indexOf('PASS TO ROY:') === 0) return 'pass to Roy';
        if (up.indexOf('ROY ANSWER:') === 0) return 'roy answer';
        if (up.indexOf('ROY DONE:') === 0) return 'roy work logged';
        if (/^CONTENT/i.test(nm)) return 'content card';
        if (up.indexOf('CALENDAR:') === 0) return 'calendar entry';
        if (/^SIGN\s+AS\s+KEVIN\s*:/.test(up)) return 'sign for Kevin';
        if (up.indexOf('DOCUMENT:') === 0) return 'sign document';
        if (up.indexOf('POST:') === 0) return 'post letter';
        if (/^(TO|FROM|CC|SUBJECT):/i.test(out)) {
            if (/^(COMPLIANCE|CORRESPONDENCE)/i.test(nm)) return 'email: quote request';
            if (/^(INBOUND|Chase)/i.test(nm)) return 'email: reply';
            return 'email: OD outbound';
        }
        if (/\*\*Carrying this out will involve:\*\*\s*Nothing\.?\s*(Information only\.?)?\s*$/i.test(out)) return 'information only';
        if (/RECOMMEND/i.test(out.slice(0, 1000))) return 'recommendation';
        if (taskType === 'Correspondence') return 'email: reply';
        return 'report';
    }

    // A Level B category becomes a Level A CANDIDATE on the same bar an agent
    // does (Chen's 90/100, Kevin's 20 sample + rolling 30 days + clean last
    // 10), held at the end of every one of the last 90 days (Kevin, 16 Nov
    // 2026: for category migration too). Kevin clicks; nothing promotes
    // itself. history items carry { category, outcome, at }; now is optional
    // (ms, default Date.now()).
    function categoryCandidates(history, now) {
        var at = typeof now === 'number' ? now : Date.now();
        var buckets = {};
        (history || []).forEach(function (h) {
            if (!h || !h.category || !h.outcome) return;
            (buckets[h.category] = buckets[h.category] || []).push(h);
        });
        return Object.keys(buckets).map(function (cat) {
            var items = buckets[cat].slice().sort(function (a, c) {
                return String(c.at || '').localeCompare(String(a.at || ''));
            });
            var judged = items.filter(function (i) { return !isRelevanceFailure(i); });
            var total = judged.length;
            var accurate = judged.filter(function (i) { return APPROVAL_ACCURATE.indexOf(i.outcome) !== -1; }).length;
            var recentRejections = judged.slice(0, THRESHOLD.recentN).filter(function (i) { return i.outcome === 'Rejected'; }).length;
            var days = spanDays(judged);
            var rate = total ? accurate / total : 0;
            var lvl = (AUTONOMY_LEVELS[cat] || {}).level || 'B';
            var barToday = total >= THRESHOLD.minSample && rate >= THRESHOLD.minRate
                           && recentRejections === 0 && days >= THRESHOLD.minDays;
            var held = barToday ? daysHeld(items, at, barHolds) : 0;
            return {
                category: cat, level: lvl, total: total, accurate: accurate, rate: rate,
                spanDays: days, recentRejections: recentRejections,
                relevanceFailures: items.length - total,
                barToday: barToday, heldDays: held,
                candidate: lvl === 'B' && barToday && held >= THRESHOLD.holdDays,
            };
        }).sort(function (a, c) { return c.total - a.total; });
    }

    // ─── A ROBOT FORM CARD IS NOBODY'S DRAFT (3 Oct 2026) ────────────
    //
    // The daily rent check raises the direct rent payment form card under the
    // Accounts Receivable agent's id, but no agent writes a word of it: it is rules,
    // and Kevin's verdict on it is a business call on a government form. So it
    // never counts in an agent's score, on any surface. Either mark is enough.
    // Kept identical to FORM_CARDS in scripts/agent_email_format.py
    // (tests/rent-form.test.js). FORM_CARD_CLAUSE leaves out a card known only by
    // its key line, for a query that does not fetch the Notes.
    var FORM_CARD_MARKS = { rec7aHLK1Q8fMLRXH: { prefix: 'RENT FORM: ', note: 'RENT FORM KEY: ' } };
    // Kevin's own benefit-cap claim cards (lane C, 5 Oct 2026) are nobody's draft either. Kept identical
    // to KEVIN_CARDS in scripts/agent_email_format.py (tests/rent-cap.test.js).
    var KEVIN_CARD_MARKS = { rec7aHLK1Q8fMLRXH: { prefix: 'RENT CLAIM', note: 'RENT CLAIM KEY: ' } };
    var ALL_CARD_MARKS = [FORM_CARD_MARKS, KEVIN_CARD_MARKS].reduce(function (all, set) {
        return all.concat(Object.keys(set).map(function (k) { return set[k]; }));
    }, []);
    function isFormCard(name, notes) {
        return ALL_CARD_MARKS.some(function (m) {
            return String(name || '').indexOf(m.prefix) === 0 || String(notes || '').indexOf(m.note) !== -1;
        });
    }
    var FORM_CARD_CLAUSE = ALL_CARD_MARKS.map(function (m) {
        return "NOT(FIND('" + m.note + "', {Notes}&''))";
    }).join(', ');

    // ─── THE GRADUAL WITHDRAWAL PHASE FOLLOWS KEVIN'S RULINGS ─────────
    //
    // The protocol (Chen Book 4 ch 8; started 7 Sep 2026) plans four phases by
    // week. Until 10 Dec 2026 the AI Agents page worked the phase out from the
    // start date alone, so from 5 Oct it read "Every other day" while Kevin had
    // ruled to stay in Route away (approved build recmWkW7gAbJVQuQu, finding
    // 20261014-agent-dispatch-872). From the first ruling on, the phase is the
    // newest ruling on or before today. The calendar never moves him on again.
    // Past a ruling's next check with no newer ruling, the ruled phase stands
    // and the box says the check is overdue; it never guesses the next phase.
    //
    // ONE LINE PER CHECKPOINT RULING, added at the checkpoint carry-out. The
    // daily estate-drift check (scripts/agent-estate-drift.py) goes red when the
    // newest brain Decisions file about the Gradual Withdrawal has no line here.
    var WITHDRAWAL_START = '2026-09-07';
    var WITHDRAWAL_PHASES = [
        { from: 1, to: 2,  name: 'Measure',         cards: 10, seconds: 90, cadence: 'daily',           note: 'Nothing changes. Measure which cards needed you specifically.' },
        { from: 3, to: 4,  name: 'Route away',      cards: 8,  seconds: 90, cadence: 'daily',           note: 'Promote the first candidates. Attention-only items stop reaching you.' },
        { from: 5, to: 8,  name: 'Every other day', cards: 5,  seconds: 90, cadence: 'every other day', note: 'Open the queue every other day. Non-critical items are delegated.' },
        { from: 9, to: 99, name: 'Weekly review',   cards: 5,  seconds: 90, cadence: 'weekly',          note: 'Strategic focus. One weekly review of the dashboard.' },
    ];
    var WITHDRAWAL_RULINGS = [
        { date: '2026-10-01', phase: 'Route away', said: 'move from Measure to Route away', task: 'recDLeX5qiP6CmYGs', nextCheck: '2026-10-05', nextTask: 'recZEXbukmTQI22y6' },
        { date: '2026-10-05', phase: 'Route away', said: 'stay in Route away', task: 'recZEXbukmTQI22y6', nextCheck: '2026-10-15', nextTask: 'rec9K8RvMWmKQWuSw' },
        { date: '2026-10-15', phase: 'Route away', said: 'stay in Route away', task: 'rec9K8RvMWmKQWuSw', nextCheck: '2026-10-29', nextTask: 'rec8YaxPG7d202bkW' },
        { date: '2026-10-29', phase: 'Route away', said: 'stay in Route away', task: 'rec8YaxPG7d202bkW', nextCheck: '2026-11-16', nextTask: 'recWaLzLuxyqWUmCk' },
        { date: '2026-11-17', phase: 'Route away', said: 'stay in Route away', task: 'recWaLzLuxyqWUmCk', nextCheck: '2026-11-30', nextTask: 'recPxnv1JDFH7hn3P' },
        { date: '2026-11-30', phase: 'Every other day', said: 'step back to every other day', task: 'recPxnv1JDFH7hn3P', nextCheck: '2026-12-28', nextTask: 'rec7t7dRZBToHBsBQ' },
    ];
    var ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
    function isoDay(d) {
        if (typeof d === 'string') return d.slice(0, 10);
        // London calendar day, so a check at 00:30 BST is already the new day.
        try {
            return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
        } catch (e) {
            return new Date(d).toISOString().slice(0, 10);
        }
    }
    function withdrawalPhase(today, rulings) {
        var day = isoDay(today === undefined ? new Date() : today);
        var days = Math.floor((Date.parse(day + 'T00:00:00Z') - Date.parse(WITHDRAWAL_START + 'T00:00:00Z')) / 86400000);
        var week = Math.max(1, Math.floor(days / 7) + 1);
        var byName = {};
        WITHDRAWAL_PHASES.forEach(function (p) { byName[p.name] = p; });
        var list = Array.isArray(rulings) ? rulings : [];
        // A ruling counts only when it is whole: a real day, a phase the plan knows.
        var valid = list.filter(function (r) {
            return r && ISO_DAY.test(String(r.date || '')) && byName[r.phase];
        }).sort(function (a, b) { return a.date < b.date ? -1 : a.date > b.date ? 1 : 0; });
        var calendar = WITHDRAWAL_PHASES.filter(function (p) { return week >= p.from && week <= p.to; })[0]
            || WITHDRAWAL_PHASES[WITHDRAWAL_PHASES.length - 1];
        var ruling = valid.filter(function (r) { return r.date <= day; }).pop() || null;
        if (!ruling) {
            return { week: week, phase: calendar, source: 'calendar', ruling: null, overdue: false,
                     noRuling: valid.length === 0, today: day };
        }
        var next = ISO_DAY.test(String(ruling.nextCheck || '')) ? ruling.nextCheck : null;
        return { week: week, phase: byName[ruling.phase], source: 'ruling', ruling: ruling,
                 overdue: !!(next && day > next), noRuling: false, today: day };
    }

    var api = {
        WITHDRAWAL_START: WITHDRAWAL_START,
        WITHDRAWAL_PHASES: WITHDRAWAL_PHASES,
        WITHDRAWAL_RULINGS: WITHDRAWAL_RULINGS,
        withdrawalPhase: withdrawalPhase,
        FORM_CARD_MARKS: FORM_CARD_MARKS,
        KEVIN_CARD_MARKS: KEVIN_CARD_MARKS,
        FORM_CARD_CLAUSE: FORM_CARD_CLAUSE,
        isFormCard: isFormCard,
        AUTONOMY_LEVELS: AUTONOMY_LEVELS,
        DECISION_MONEY: DECISION_MONEY,
        HANDLED_MARK: HANDLED_MARK,
        decisionCategory: decisionCategory,
        categoryCandidates: categoryCandidates,
        APPROVAL_OUTCOMES: APPROVAL_OUTCOMES,
        APPROVAL_ACCURATE: APPROVAL_ACCURATE,
        RELEVANCE_REASONS: RELEVANCE_REASONS,
        QUALITY_REASON: QUALITY_REASON,
        UNCLASSIFIED_REASON: UNCLASSIFIED_REASON,
        NO_REASON_LABEL: NO_REASON_LABEL,
        isRelevanceFailure: isRelevanceFailure,
        isUnclassifiedRejection: isUnclassifiedRejection,
        relevanceScore: relevanceScore,
        THRESHOLD: THRESHOLD,
        computeAgentAccuracy: computeAgentAccuracy,
        agentAutonomyRecommendations: agentAutonomyRecommendations,
        countAgents: countAgents,
        spanDays: spanDays,
        holdPoints: holdPoints,
    };

    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    root.AgentAccuracy = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
