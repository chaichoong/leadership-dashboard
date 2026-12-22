// ══════════════════════════════════════════
// RENT STATEMENTS — Real-time rent balance for every tenancy
// ══════════════════════════════════════════
//
// Replaces the 7-stage arrears pipeline. Calculates a daily running
// balance per tenancy: total rent owed from start date minus total
// reconciled payments. Flags tenancies at >= 62 days arrears (2 months
// at 31 days/month) as Section 8 ready.
//
// Dependencies on globals from other files:
//   allTenancies, allTenants, allTransactions (loaded by dashboard.js)
//   F, TABLES, BASE_ID (config.js)
//   getField, getNumVal, extractLinkedId, escHtml, isTenantStatusActive (shared.js)

    // ── Tenant-type accessor ──
    function getTenantTypeForTenancy(tenancy, tenantLookup) {
        const tenant = getTenantForTenancy(tenancy, tenantLookup);
        if (!tenant) return null;
        const raw = getField(tenant, F.tenantPayType);
        const name = typeof raw === 'string' ? raw : (raw && raw.name ? raw.name : '');
        if (!name) return null;
        const lower = name.toLowerCase();
        if (lower.includes('universal credit')) return 'Universal Credit';
        if (lower.includes('agent')) return 'Agent-Managed';
        if (lower.includes('working')) return 'Working';
        return null;
    }

    // ── Tenant lookup helper (shared with cfv.js) ──
    function buildTenantLookup() {
        const lookup = {};
        allTenants.forEach(t => { lookup[t.id] = t; });
        return lookup;
    }

    function getTenantForTenancy(tenancy, tenantLookup) {
        const linked = getField(tenancy, F.tenLinkedTenant);
        if (!linked) return null;
        const tenantId = Array.isArray(linked) ? (typeof linked[0] === 'string' ? linked[0] : linked[0]?.id) : null;
        return tenantId ? tenantLookup[tenantId] : null;
    }

    // ── Transaction-to-tenancy link check ──
    function txLinkedToTenancy(tx, tenancyId) {
        const linked = getField(tx, F.txTenancy);
        if (!linked) return false;
        if (Array.isArray(linked)) {
            return linked.some(item => {
                const id = (typeof item === 'object' && item) ? item.id : item;
                return id === tenancyId;
            });
        }
        return (typeof linked === 'object' ? linked.id : linked) === tenancyId;
    }

    // ── Transaction index (performance) ──
    // The arrears + CFV sweeps used to scan the ENTIRE transactions array once
    // per tenancy (computeRentStatement, isCurrentlyInArrears, the CFV helpers),
    // which is O(tenancies × transactions). With thousands of transactions that
    // froze the main thread for seconds — the tab "loading" lock-up, the blanked
    // sub-tab button, and records that wouldn't open.
    //
    // Build a Map of reconciled transactions keyed by linked tenancy id ONCE per
    // render pass and pass it down, so each tenancy reads only its own payments.
    // The sweep drops from O(tenancies × transactions) to O(transactions).
    function buildTxByTenancyIndex() {
        const map = new Map();
        const list = allTransactions || [];
        for (let i = 0; i < list.length; i++) {
            const tx = list[i];
            if (!getField(tx, F.txReconciled)) continue;
            const linked = getField(tx, F.txTenancy);
            if (!linked) continue;
            const arr = Array.isArray(linked) ? linked : [linked];
            for (const item of arr) {
                const id = (typeof item === 'object' && item) ? item.id : item;
                if (!id) continue;
                let bucket = map.get(id);
                if (!bucket) { bucket = []; map.set(id, bucket); }
                bucket.push(tx);
            }
        }
        return map;
    }
    window.buildTxByTenancyIndex = buildTxByTenancyIndex;

    // ── Tenancy start date ──
    // Read as LOCAL midnight, the same as `today` (finding 20261017-agent-dispatch-971, item 4): new Date('YYYY-MM-DD')
    // is UTC midnight, which in British Summer Time is 01:00, so the day count came out one short.
    function getTenancyStartDate(tenancy) {
        const raw = String(getField(tenancy, F.tenStartDate) || '');
        if (!raw) return null;
        const d = new Date(raw.slice(0, 10) + 'T00:00:00');
        return isNaN(d.getTime()) ? null : d;
    }

    // A local Date as its calendar day number, and a 'YYYY-MM-DD' string as the same, so two dates are compared and
    // counted by calendar day: a clock change never adds or loses one.
    function rsDayNo(d) {
        return Math.round(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 86400000);
    }
    function rsIsoDayNo(s) {
        const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(s || ''));
        return m ? Math.round(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) / 86400000) : null;
    }
    // A local date as 'YYYY-MM-DD' (toISOString names the UTC day, the day before in summer time).
    function rsLocalIso(d) {
        return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    }

    // Rent paid by set-off for a window, less the real rent paid for the window itself, never below zero
    // (finding 20261017-agent-dispatch-971, item 1): a window is never credited for more than the rent charged for it.
    // Payments stay on the ledger as money received. Rent is paid oldest first, as the rent check pays it (review of
    // PR #980): a payment inside the window first clears `olderOwed` (rent charged before the window) not yet paid by
    // the payments before it, and one dated in the window's last EARLY_PAY_DAYS days is the rent after the window
    // paid early. Only what is left cuts the set-off. Signed: a refund never raises the credit above the full window.
    // Returns the credit, the total that cut it (`paidInside`) and each cutting part with its date (`cuts`).
    function rsSetOffAfterPayments(fullCredit, payments, win, olderOwed) {
        const EARLY_PAY_DAYS = 5;   // a payment covers rent due up to 5 days after it (scripts/rent-check.py)
        const from = rsDayNo(win.from), until = rsDayNo(win.until);
        const dated = payments.map(p => ({ p, n: rsIsoDayNo(p.dateStr) })).filter(x => x.n !== null).sort((a, b) => a.n - b.n);
        let unpaid = Number(olderOwed) || 0;
        for (const x of dated) if (x.n < from) unpaid -= Number(x.p.amount) || 0;
        unpaid = Math.max(0, unpaid);
        let paidInside = 0;
        const cuts = [];
        for (const x of dated) {
            if (x.n < from || x.n > until) continue;
            const amount = Number(x.p.amount) || 0;
            const older = amount > 0 ? Math.min(amount, unpaid) : 0;
            unpaid -= older;
            const rest = amount - older;
            if (x.n > until - EARLY_PAY_DAYS) continue;          // the rent after the window, paid early
            paidInside += rest;
            if (rest > 0) cuts.push({ date: x.p.date, dateStr: x.p.dateStr, amount: rest });
        }
        paidInside = Math.max(0, paidInside);
        return { amount: Math.max(0, fullCredit - paidInside), paidInside, cuts };
    }

    // ══════════════════════════════════════════
    // A LETTING AGENT'S NIL STATEMENT (task rec0UMFVeEMxOAcXx, follow-up to finding 1354)
    // ══════════════════════════════════════════
    // Kevin, 19 Nov 2026: a month the letting agent's statement shows as a nil payout is not owed. The month lives ONLY
    // as a dated comment on the tenancy, written by `scripts/tenancy-record.py nil-statement`. This is a line-for-line
    // port of nil_statement_dates() in scripts/agent_email_format.py (tests/nil-statement-pages.test.js runs both on the
    // same comments): only a comment that BEGINS with the door's stamp and exact sentence counts, a withdrawal takes the
    // date back out, and the newest of the two wins. Returns a Set of 'YYYY-MM-DD'.
    const NIL_STATEMENT_SENTENCE = "the letting agent's statement shows no payout for the rent due that day";
    const NIL_WITHDRAWN_SENTENCE = 'the nil statement recorded for that rent is withdrawn';
    function nilStatementDates(comments) {
        const esc = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const stamp = '^\\d{2} [A-Z][a-z]{2} \\d{4} \\d{2}:\\d{2}: ';
        const made = new RegExp(stamp + 'NIL STATEMENT (\\d{4}-\\d{2}-\\d{2}): ' + esc(NIL_STATEMENT_SENTENCE));
        const taken = new RegExp(stamp + 'NIL STATEMENT WITHDRAWN (\\d{4}-\\d{2}-\\d{2}): ' + esc(NIL_WITHDRAWN_SENTENCE));
        const events = [];
        for (const c of comments || []) {
            const text = String((c && c.text) || '');
            const m = made.exec(text), t = taken.exec(text);
            if (m || t) events.push({ at: String((c && c.createdTime) || ''), made: !!m, day: (m || t)[1] });
        }
        // Python sorts the (createdTime, made, day) tuples: same order here, False before True on a tie.
        events.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : (a.made - b.made) || (a.day < b.day ? -1 : a.day > b.day ? 1 : 0)));
        const out = new Set();
        for (const e of events) {
            const d = new Date(e.day + 'T00:00:00');
            if (isNaN(d.getTime()) || rsLocalIso(d) !== e.day) continue;   // strptime refuses a day the month lacks
            if (e.made) out.add(e.day); else out.delete(e.day);
        }
        return out;
    }

    // The nil months of one tenancy, or null when none is known. Only agent-managed tenancies carry them. A tenancy
    // whose comments could not be read is in window.nilStatementsUnchecked and is counted exactly as before.
    // A caller that passes no tenant type (the Leadership Dashboard's potential count) has it looked up, so every count
    // agrees with the CFV tab (review of PR #1136).
    function rsNilDates(tenancy, tenantType) {
        const map = (typeof window !== 'undefined') ? window.nilStatementsByTenancy : null;
        const set = map && typeof map.get === 'function' ? map.get(tenancy.id) : null;
        if (!set || !set.size) return null;
        const type = tenantType || (typeof getTenantTypeForTenancy === 'function' && typeof buildTenantLookup === 'function'
            ? getTenantTypeForTenancy(tenancy, buildTenantLookup()) : null);
        return type === 'Agent-Managed' ? set : null;
    }

    // The due date of month m of year y as the nil-statement tool stores it: a due day the month lacks moves to the
    // month's last day (tenancy-record.py via rc.due_on), so due day 31 in November is 2026-11-30, never 1 December
    // (review of PR #1136, round 3). m may run past either end of the year; the Date constructor rolls it.
    function rsNilDueIso(y, m, dueDay) {
        const first = new Date(y, m, 1);
        const last = new Date(first.getFullYear(), first.getMonth() + 1, 0).getDate();
        return rsLocalIso(new Date(first.getFullYear(), first.getMonth(), Math.min(dueDay, last)));
    }

    // Is the cycle isCurrentlyInArrears judges today a nil-statement month? The CFV tab skips such a tenancy before
    // its auto-return (review of PR #1136): a nil month is not a payment, so it must never write In Payment or a
    // "reconciled transaction detected" comment. The same due date isCurrentlyInArrears picks.
    function nilCoversCurrentCycle(tenancy, tenantType, today) {
        const nil = rsNilDates(tenancy, tenantType);
        if (!nil) return false;
        const dueDay = getNumVal(tenancy, F.tenDueDay, 1);
        const dueThisMonth = new Date(today.getFullYear(), today.getMonth(), dueDay);
        const daysSinceDue = Math.floor((today - dueThisMonth) / 86400000);
        const m = daysSinceDue >= 2 ? today.getMonth() : today.getMonth() - 1;
        return nil.has(rsNilDueIso(today.getFullYear(), m, dueDay));
    }

    // Read the comments of every live agent-managed tenancy, once per page load (in memory only, so a withdrawal is
    // followed on the next load). A failed read, or no token, puts the tenancy in nilStatementsUnchecked: it is never
    // read as "no nil statement". Resolves true the first time it finishes, so callers re-render once.
    let _nilLoad = null;
    function loadNilStatements() {
        if (_nilLoad) return _nilLoad.then(() => false);
        if (typeof allTenancies === 'undefined' || !allTenancies.length) return Promise.resolve(false);
        const lookup = buildTenantLookup();
        const live = allTenancies.filter(t => isTenantStatusActive(t) && getTenantTypeForTenancy(t, lookup) === 'Agent-Managed');
        const byTenancy = new Map(), unchecked = new Set();
        const readOne = async (t) => {
            if (!PAT) { unchecked.add(t.id); return; }
            const all = [];
            let offset = null;
            do {
                let url = `https://api.airtable.com/v0/${BASE_ID}/${TABLES.tenancies}/${t.id}/comments`;
                if (offset) url += '?offset=' + encodeURIComponent(offset);
                const resp = await limitedApiFetch(() => fetch(url, { headers: { 'Authorization': 'Bearer ' + PAT } }));
                if (!resp.ok) throw new Error('comments read refused, status ' + resp.status);
                const data = await resp.json();
                if (!data || !Array.isArray(data.comments)) throw new Error('comments reply had no comments list');
                all.push(...data.comments);
                offset = data.offset || null;
            } while (offset);
            const dates = nilStatementDates(all);
            if (dates.size) byTenancy.set(t.id, dates);
        };
        _nilLoad = Promise.all(live.map(t => readOne(t).catch(e => {
            unchecked.add(t.id);
            console.warn('Nil statements NOT CHECKED for tenancy', t.id, e && e.message);
        }))).then(() => {
            window.nilStatementsByTenancy = byTenancy;
            window.nilStatementsUnchecked = unchecked;
            window.nilStatementsCheckedCount = live.length;
        });
        return _nilLoad.then(() => true);
    }

    // One line, never silent, when any letting-agent tenancy's nil statements could not be read.
    function nilStatementsNotCheckedHtml() {
        const u = (typeof window !== 'undefined') ? window.nilStatementsUnchecked : null;
        if (!u || !u.size) return '';
        return `<div class="od-text-muted-sm" style="padding:6px 10px;margin:6px 0;border:1px solid var(--warning);border-radius:var(--radius-md);background:var(--warning-bg);color:var(--warning)">Nil statements NOT CHECKED for ${u.size} letting-agent ${u.size === 1 ? 'tenancy' : 'tenancies'} (comments could not be read).</div>`;
    }

    // The nil months inside the days the statement charges rent for, each credited at the daily rate for its rent
    // period (the due date to the day before the next due date, clipped to effectiveStart .. today-1), counted in
    // calendar days. A nil month inside a set-off window is already credited there and is skipped.
    function rsNilCredits(tenancy, tenantType, effectiveStart, today, dailyRent, win) {
        const nil = rsNilDates(tenancy, tenantType);
        if (!nil) return [];
        const dueDay = getNumVal(tenancy, F.tenDueDay, 1);
        const dueIn = (y, m) => new Date(y, m, Math.min(dueDay, new Date(y, m + 1, 0).getDate()));
        const first = rsDayNo(effectiveStart), last = rsDayNo(today) - 1;
        const out = [];
        for (const day of [...nil].sort()) {
            const due = new Date(day + 'T00:00:00');
            if (isNaN(due.getTime())) continue;
            if (win && win.from && due >= win.from && due <= win.until) continue;
            const next = dueIn(due.getFullYear(), due.getMonth() + 1);
            const a = Math.max(rsDayNo(due), first), b = Math.min(rsDayNo(next) - 1, last);
            const days = b - a + 1;
            if (days <= 0) continue;
            out.push({ due, days, amount: dailyRent * days });
        }
        return out;
    }

    // ══════════════════════════════════════════
    // RENT STATEMENT CALCULATION
    // ══════════════════════════════════════════

    const S8_THRESHOLD_DAYS = 62;

    // Reconciled transactions before this date aren't trustworthy.
    // Both rent owed and payments are calculated from this cutoff
    // (or tenancy start, whichever is later).
    const DATA_START = new Date(2025, 3, 1);   // 1 Apr 2025, local midnight (item 4)

    // Compute the rent statement for a single tenancy.
    // Returns a structured object with every component of the maths.
    function computeRentStatement(tenancy, tenantType, today, txIndex) {
        const tenStart = getTenancyStartDate(tenancy);
        if (!tenStart) {
            return { applicable: false, reason: 'No tenancy start date' };
        }
        if (tenStart > today) {
            return { applicable: false, reason: 'Tenancy has not started yet' };
        }

        const monthlyRent = Number(getField(tenancy, F.tenRent)) || 0;
        if (monthlyRent <= 0) {
            return { applicable: false, reason: 'No rent amount set' };
        }

        const effectiveStart = tenStart > DATA_START ? tenStart : DATA_START;
        const dailyRent = monthlyRent / 31;
        // Counted by calendar day, as the set-off below is (item 4): never one short in summer time.
        const daysSinceStart = rsDayNo(today) - rsDayNo(effectiveStart);
        const totalRentOwed = dailyRent * daysSinceStart;

        // Reconciled transactions linked to this tenancy since the effective start.
        // Read from the prebuilt index when provided (already filtered to reconciled
        // + linked) so we only touch THIS tenancy's payments. Fall back to a full
        // scan for standalone callers that don't pass an index.
        const payments = [];
        let totalRentPaid = 0;
        const txnSource = txIndex
            ? (txIndex.get(tenancy.id) || [])
            : allTransactions.filter(tx => getField(tx, F.txReconciled) && txLinkedToTenancy(tx, tenancy.id));
        for (const tx of txnSource) {
            const dateStr = String(getField(tx, F.txDate) || '');
            const txDate = dateStr ? new Date(dateStr) : null;
            if (txDate && txDate < effectiveStart) continue;
            const amount = txDisplayAmount(tx);
            const description = String(getField(tx, F.txDescription) || '').trim();
            const accountAlias = String(getField(tx, F.txAccountAlias) || '').trim();
            const vendor = String(getField(tx, F.txVendor) || '').trim();
            const categoryRaw = getField(tx, F.txCategory);
            const categoryId = Array.isArray(categoryRaw) ? (categoryRaw[0]?.id || categoryRaw[0] || '') : '';
            const subCatRaw = getField(tx, F.txSubCategory);
            const subCatId = Array.isArray(subCatRaw) ? (subCatRaw[0]?.id || subCatRaw[0] || '') : '';
            const unitRaw = getField(tx, F.txUnit);
            const unitId = Array.isArray(unitRaw) ? (unitRaw[0]?.id || unitRaw[0] || '') : '';
            const propertyRaw = getField(tx, F.txProperty);
            const propertyId = Array.isArray(propertyRaw) ? (propertyRaw[0]?.id || propertyRaw[0] || '') : '';
            const accountLinkRaw = getField(tx, F.txAccountLink);
            const accountLinkId = Array.isArray(accountLinkRaw) ? (accountLinkRaw[0]?.id || accountLinkRaw[0] || '') : '';
            payments.push({
                txId: tx.id,
                date: txDate,
                dateStr: dateStr.slice(0, 10),
                amount,
                description,
                vendor,
                accountAlias,
                categoryId,
                subCatId,
                unitId,
                propertyId,
                accountLinkId,
            });
            totalRentPaid += amount;
        }
        payments.sort((a, b) => (a.date || 0) - (b.date || 0));

        // Rent paid by set-off (Kevin, 6 Oct 2026): the days a letting agent kept the rent against our bill
        // count as paid, at the same daily rate the rent is charged. Not a payment row: no money moved.
        // Counted in calendar days (summer time never loses one), over the days the rent above is charged for:
        // from the effective start up to, not including, today.
        let setOff = null;
        const win = (typeof rentSetOffWindow === 'function') ? rentSetOffWindow(tenancy) : null;
        if (win && win.from) {
            const first = Math.max(rsDayNo(win.from), rsDayNo(effectiveStart));
            const last = Math.min(rsDayNo(win.until), rsDayNo(today) - 1);
            const days = last - first + 1;
            if (days > 0) {
                const olderOwed = dailyRent * Math.max(0, rsDayNo(win.from) - rsDayNo(effectiveStart));
                const net = rsSetOffAfterPayments(dailyRent * days, payments, win, olderOwed);
                setOff = { from: win.from > effectiveStart ? win.from : effectiveStart, until: win.until, days,
                    amount: net.amount, paidInside: net.paidInside };
                totalRentPaid += setOff.amount;
            }
        }

        // A letting agent's nil statement month is not owed (Kevin, 19 Nov 2026): credited like the set-off, no money moved.
        const nilCredits = (typeof rsNilCredits === 'function') ? rsNilCredits(tenancy, tenantType, effectiveStart, today, dailyRent, win) : [];
        for (const c of nilCredits) totalRentPaid += c.amount;

        const balance = totalRentOwed - totalRentPaid;
        const daysInArrears = Math.round(balance / dailyRent);
        const s8Ready = daysInArrears >= S8_THRESHOLD_DAYS;

        return {
            applicable: true,
            tenantType: tenantType || 'Unknown',
            tenStart,
            effectiveStart,
            monthlyRent,
            dailyRent,
            daysSinceStart,
            totalRentOwed,
            totalRentPaid,
            payments,
            setOff,
            nilCredits,
            balance,
            daysInArrears,
            s8Ready,
        };
    }

    // Compute statements for all active tenancies. Returns sorted array.
    function computeAllRentStatements(today) {
        const tenantLookup = buildTenantLookup();
        const txIndex = buildTxByTenancyIndex();
        const statements = [];

        for (const tenancy of allTenancies) {
            if (!isTenantStatusActive(tenancy)) continue;
            const tenantType = getTenantTypeForTenancy(tenancy, tenantLookup);
            const tenant = getTenantForTenancy(tenancy, tenantLookup);
            const tenantName = tenant
                ? String(getField(tenant, F.tenantName) || '')
                : String(getField(tenancy, F.tenSurname) || '—');
            const unitVal = getField(tenancy, F.tenUnitRef);
            const unit = Array.isArray(unitVal) ? unitVal[0] : (unitVal || '');
            const propertyVal = getField(tenancy, F.tenProperty);
            const property = Array.isArray(propertyVal) ? propertyVal[0] : (propertyVal || '');

            const stmt = computeRentStatement(tenancy, tenantType, today, txIndex);
            if (!stmt.applicable) continue;

            statements.push({
                tenancyId: tenancy.id,
                tenancy,
                tenantName,
                unit,
                property,
                stmt,
            });
        }

        statements.sort((a, b) => b.stmt.daysInArrears - a.stmt.daysInArrears);
        return statements;
    }

    // ══════════════════════════════════════════
    // CFV INTEGRATION — kept for cfv.js compatibility
    // ══════════════════════════════════════════

    // Used by hasLinkedPaymentThisMonth in cfv.js to determine if a
    // tenancy is currently in arrears. Calendar-month based check.
    function isCurrentlyInArrears(tenancy, tenantType, today, txIndex) {
        if (!getTenancyStartDate(tenancy)) return false;
        const tenStart = getTenancyStartDate(tenancy);
        if (tenStart && tenStart > today) return false;

        const dueDay = getNumVal(tenancy, F.tenDueDay, 1);
        const tolerance = 2;
        // Credit a payment made up to this many days BEFORE the due date to that
        // cycle. Rent due on the 1st is routinely paid on the 30th/31st of the
        // previous month (standing orders, weekends, bank holidays). A strict
        // calendar-month check treated that as the previous month's payment and
        // wrongly flagged fully-paid tenancies as cash flow voids.
        const EARLY_PAY_DAYS = 5;

        // Read this tenancy's reconciled payments from the index when supplied,
        // else fall back to a full scan (keeps standalone callers correct).
        const txnSource = txIndex
            ? (txIndex.get(tenancy.id) || [])
            : allTransactions.filter(tx => getField(tx, F.txReconciled) && txLinkedToTenancy(tx, tenancy.id));

        // Most recent reconciled payment date for this tenancy.
        let latestPaid = null;
        for (const tx of txnSource) {
            const txDateStr = getField(tx, F.txDate);
            if (!txDateStr) continue;
            const d = new Date(txDateStr);
            if (isNaN(d.getTime())) continue;
            if (!latestPaid || d > latestPaid) latestPaid = d;
        }

        // Has the cycle whose due date is `due` been paid? True when the latest
        // reconciled payment is dated on/after (due − EARLY_PAY_DAYS), i.e. it
        // covers this cycle or a later one. Using the latest payment is equivalent
        // to "any payment in the window" because a newer payment only strengthens it.
        // A due date the letting agent's statement shows as nil is covered, as a payment would cover it.
        const nilDates = (typeof rsNilDates === 'function') ? rsNilDates(tenancy, tenantType) : null;
        // `cycleMonth` names the cycle's own month, so the nil date is matched as the tool stores it (rsNilDueIso),
        // never through the unclamped `due`, which rolls due day 31 in November into 1 December.
        const paidForCycle = (due, cycleMonth) => {
            if (nilDates && nilDates.has(rsNilDueIso(today.getFullYear(), cycleMonth, dueDay))) return true;
            if (!latestPaid) return false;
            const windowStart = new Date(due);
            windowStart.setDate(windowStart.getDate() - EARLY_PAY_DAYS);
            windowStart.setHours(0, 0, 0, 0);
            return latestPaid >= windowStart;
        };

        const dueThisMonth = new Date(today.getFullYear(), today.getMonth(), dueDay);
        dueThisMonth.setHours(0, 0, 0, 0);
        const daysSinceDue = Math.floor((today - dueThisMonth) / 86400000);

        if (daysSinceDue >= tolerance) {
            // This month's due date has passed beyond tolerance — require this cycle paid.
            return !paidForCycle(dueThisMonth, today.getMonth());
        }
        // Before/at the due date (within tolerance) — require the PREVIOUS cycle paid.
        const prevDue = new Date(dueThisMonth);
        prevDue.setMonth(prevDue.getMonth() - 1);
        return !paidForCycle(prevDue, today.getMonth() - 1);
    }

    // ══════════════════════════════════════════
    // UC RECURRING TASK AUTOMATION
    // ══════════════════════════════════════════
    //
    // On every dashboard load, scans UC tenancies that are "In Payment"
    // or "CFV Actioned" and ensures a task exists for 7 days before the
    // next rent due date. Pauses when status flips to CFV/Potential CFV.
    // Stops when tenancy has an end date in the past.

    const UC_TASK = {
        assigneeEmail:  'micaa.work@gmail.com',
        collaborators:  [
            { email: 'kevin@runpreneur.org.uk' },
            { email: 'atentaerica@gmail.com' },
        ],
        priority:       'Urgent',
        status:         'Upcoming',
        timeEstimate:   '15 min',
        hardDeadline:   true,
    };

    const ELIGIBLE_PAY_STATUSES = ['In Payment', 'CFV Actioned'];

    function ucTaskDateKey(d) {
        const y = d.getFullYear();
        const m = String(d.getMonth() + 1).padStart(2, '0');
        const day = String(d.getDate()).padStart(2, '0');
        return `${y}-${m}-${day}`;
    }

    function ucCalcNextDueDate(dueDay, today) {
        if (!dueDay || dueDay < 1 || dueDay > 31) return null;
        const y = today.getFullYear();
        const m = today.getMonth();
        const daysInMonth = new Date(y, m + 1, 0).getDate();
        const clampedDay = Math.min(dueDay, daysInMonth);
        let nextDue = new Date(y, m, clampedDay);
        if (nextDue <= today) {
            const nextM = m + 1;
            const daysInNext = new Date(y, nextM + 1, 0).getDate();
            nextDue = new Date(y, nextM, Math.min(dueDay, daysInNext));
        }
        return nextDue;
    }

    function ucCalcTaskDueDate(rentDueDate) {
        const d = new Date(rentDueDate);
        d.setDate(d.getDate() - 7);
        return d;
    }

    function ucTaskNameForTenancy(tenantName, rent, rentDueDate) {
        const dueStr = rentDueDate.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
        return `UC verification: ${tenantName}, £${rent.toFixed(2)} due ${dueStr}`;
    }

    function ucTaskDescription(tenantName, rent, rentDueDate, unitName, propertyName) {
        const dueStr = rentDueDate.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
        return [
            'UC Payment Verification (7 days before due)',
            '',
            `Tenant: ${tenantName}`,
            `Expected rent: £${rent.toFixed(2)}`,
            `Rent due date: ${dueStr}`,
            unitName ? `Unit: ${unitName}` : '',
            propertyName ? `Property: ${propertyName}` : '',
            '',
            `UC Office: ${UC_CONTACT.phone}`,
            '',
            'Confirm with UC:',
            '1. The payment is scheduled',
            '2. It is being processed',
            '3. It will be paid to the landlord',
            '',
            'If delayed, suspended, or reduced: escalate to Kevin immediately.',
        ].filter(Boolean).join('\n');
    }

    let _ucSyncRunning = false;
    const UC_SYNC_COOLDOWN_MS = 5 * 60 * 1000;
    let _ucSyncLastRun = 0;

    async function syncUCRecurringTasks() {
        // RETIRED 1 Sep 2026 (Kevin's ruling, Slack cleanup): the whole
        // Universal Credit check process stopped — no tasks, no Mica list.
        // Missing UC payments are handled when they show as arrears instead.
        // The machinery below is kept so reinstating is a one-line change.
        return;
        if (!PAT || !allTenancies?.length || !allTenants?.length) return;
        if (_ucSyncRunning) return;
        if (Date.now() - _ucSyncLastRun < UC_SYNC_COOLDOWN_MS) return;
        _ucSyncRunning = true;
        try {
            await _syncUCRecurringTasksInner();
        } finally {
            _ucSyncRunning = false;
            _ucSyncLastRun = Date.now();
        }
    }

    async function _syncUCRecurringTasksInner() {

        const tenantLookup = buildTenantLookup();
        const today = new Date();
        today.setHours(0, 0, 0, 0);

        const candidates = [];
        for (const ten of allTenancies) {
            const tenantType = getTenantTypeForTenancy(ten, tenantLookup);
            if (tenantType !== 'Universal Credit') continue;

            const statusRaw = getField(ten, F.tenPayStatus);
            const statusName = typeof statusRaw === 'object' && statusRaw ? statusRaw.name : statusRaw;
            if (!ELIGIBLE_PAY_STATUSES.includes(statusName)) continue;

            const endDateStr = getField(ten, F.tenEndDate);
            if (endDateStr) {
                const endDate = new Date(endDateStr);
                if (!isNaN(endDate.getTime()) && endDate < today) continue;
            }

            if (!isTenantStatusActive(ten)) continue;

            const dueDay = Number(getField(ten, F.tenDueDay)) || 0;
            if (!dueDay) continue;

            const nextDue = ucCalcNextDueDate(dueDay, today);
            if (!nextDue) continue;

            const taskDue = ucCalcTaskDueDate(nextDue);

            const tenant = getTenantForTenancy(ten, tenantLookup);
            const tenantName = tenant ? (getField(tenant, F.tenantName) || 'Unknown') : 'Unknown';
            const rent = Number(getField(ten, F.tenRent)) || 0;

            const unitRef = getField(ten, F.tenUnitRef);
            const unitName = Array.isArray(unitRef) ? unitRef[0] : (unitRef || '');
            const propRef = getField(ten, F.tenProperty);
            const propertyName = Array.isArray(propRef) ? propRef[0] : (propRef || '');

            const unitRaw = getField(ten, F.tenUnit);
            const unitId = Array.isArray(unitRaw) ? (unitRaw[0]?.id || unitRaw[0]) : '';
            const tenantId = tenant ? tenant.id : '';

            const linkedTenantRaw = getField(ten, F.tenLinkedTenant);
            const linkedTenantId = Array.isArray(linkedTenantRaw)
                ? (typeof linkedTenantRaw[0] === 'string' ? linkedTenantRaw[0] : linkedTenantRaw[0]?.id)
                : '';

            candidates.push({
                tenancyId: ten.id,
                tenantId: linkedTenantId,
                unitId,
                tenantName,
                rent,
                nextDue,
                taskDue,
                unitName,
                propertyName,
            });
        }

        if (!candidates.length) return;

        const existingTasks = await ucFetchExistingTasks(candidates.map(c => c.tenancyId));

        let created = 0;
        let updated = 0;
        for (const c of candidates) {
            const candidateName = ucTaskNameForTenancy(c.tenantName, c.rent, c.nextDue);

            // Exact name already present (any status): this rent period is covered,
            // including one Mica has already completed. Nothing to do.
            const already = existingTasks.some(t => {
                const name = t.fields?.['fldgFjGBw6bTKJFCD'] || '';
                return name === candidateName;
            });
            if (already) continue;

            // No exact match, but an OPEN task may already cover this tenancy for
            // this same rent month under an out-of-date name. That happens whenever
            // the tenancy's Due Day of Month or rent changes after the task was
            // created: the computed name changes, the old exact-match test misses,
            // and a second task appears for a rent date that no longer exists.
            // One tenant ended up with "due 5 August" and "due 6 August" tasks
            // this way (1 Aug 2026). Reconcile the existing one instead of adding
            // to the pile. A task for a DIFFERENT month is a genuinely different
            // period and is left alone.
            const supersedable = existingTasks.find(t => {
                if (!ucTaskIsOpen(t)) return false;
                if (!ucTaskLinksTenancy(t, c.tenancyId)) return false;
                const existingDue = ucRentDueFromTaskName(t.fields?.['fldgFjGBw6bTKJFCD'] || '');
                return !!existingDue && ucSameRentMonth(existingDue, c.nextDue);
            });

            if (supersedable) {
                try {
                    if (created + updated > 0) await new Promise(r => setTimeout(r, 500));
                    await ucUpdateTask(supersedable.id, c);
                    // Keep the in-memory copy in step so a second candidate for the
                    // same tenancy in this pass cannot claim the same record.
                    supersedable.fields['fldgFjGBw6bTKJFCD'] = candidateName;
                    updated++;
                } catch (err) {
                    console.warn('UC task update failed for', c.tenantName, err);
                }
                continue;
            }

            try {
                if (created + updated > 0) await new Promise(r => setTimeout(r, 500));

                // RE-CHECK IMMEDIATELY BEFORE THE WRITE.
                //
                // Findings 20260819-uc-notifier-231 and 20260820-uc-check-slack-notifier-260.
                // Four tenancies ended up holding two byte-identical open UC tasks
                // each, every pair created in the same second. There are TWO
                // creators — this function and scripts/uc-task-sync.py — and both
                // deduped against a list read minutes earlier. Whichever read
                // first, both then POSTed. Mica saw the same UC call listed twice.
                //
                // The list read at the top of this pass cannot see a write another
                // process made since. So re-read here, and fail CLOSED: a check
                // that cannot be trusted skips the create rather than writing the
                // duplicate it exists to prevent.
                const fresh = await ucFetchExistingTasks(candidates.map(x => x.tenancyId));

                // THE CONTROL. An empty result and a broken query are
                // indistinguishable — a wrong field name returns 200 OK and
                // {"records":[]}, which reads as "nothing exists, go ahead and
                // create". If the first read saw tasks and this one sees none,
                // the read is the thing that changed, not the data.
                if (!fresh.length && existingTasks.length) {
                    console.warn('UC task create skipped for', c.tenantName,
                        '- the pre-write duplicate check returned nothing while',
                        existingTasks.length, 'UC tasks were read moments ago.',
                        'Treating that as a broken read, not an empty table.');
                    continue;
                }

                const raced = fresh.some(t => {
                    const name = t.fields?.['fldgFjGBw6bTKJFCD'] || '';
                    if (name === candidateName) return true;
                    if (!ucTaskIsOpen(t)) return false;
                    if (!ucTaskLinksTenancy(t, c.tenancyId)) return false;
                    const existingDue = ucRentDueFromTaskName(name);
                    return !!existingDue && ucSameRentMonth(existingDue, c.nextDue);
                });
                if (raced) {
                    // The other creator got there first. Keep the in-memory list
                    // in step so later candidates see it too.
                    existingTasks.push(...fresh.filter(t =>
                        !existingTasks.some(e => e.id === t.id)));
                    continue;
                }

                // ucWriteTask returns the new record ID, not the record.
                const createdId = await ucCreateTask(c);

                // Keep the in-memory copy in step, exactly as the supersede branch
                // nine lines above already does and as uc-task-sync.py does after
                // every POST. Without this a SECOND candidate for the same tenancy
                // in the same pass cannot see what this one just created, which is
                // the in-process half of the duplicate bug.
                existingTasks.push({
                    id: createdId || `pending-${c.tenancyId}-${c.nextDue}`,
                    fields: {
                        fldgFjGBw6bTKJFCD: candidateName,
                        fld7XP8w8kbxfETV4: ucTaskDateKey(c.taskDue),
                        fldmne4RYJU22ICub: [c.tenancyId],
                        fldx4qCw17UfrKpaN: UC_TASK.status,
                    },
                });
                created++;
            } catch (err) {
                console.warn('UC task create failed for', c.tenantName, err);
            }
        }

        if (created > 0 || updated > 0) {
            const parts = [];
            if (created) parts.push(`Created ${created} UC verification ${created === 1 ? 'task' : 'tasks'}`);
            if (updated) parts.push(`updated ${updated} to a revised rent date`);
            if (typeof showToast === 'function') showToast(parts.join(', '), { type: 'info' });
        }
    }

    function ucTaskIsOpen(t) {
        const statusRaw = t.fields?.['fldx4qCw17UfrKpaN'];
        const status = typeof statusRaw === 'object' && statusRaw ? statusRaw.name : statusRaw;
        return status !== 'Completed';
    }

    function ucTaskLinksTenancy(t, tenancyId) {
        const linked = t.fields?.['fldmne4RYJU22ICub'];
        if (!Array.isArray(linked)) return false;
        return linked.some(l => (typeof l === 'string' ? l : l?.id) === tenancyId);
    }

    // "UC verification: Jane Testwood, £500.00 due 6 August 2026" → Date(2026-08-06)
    function ucRentDueFromTaskName(name) {
        const m = /\bdue\s+(\d{1,2})\s+([A-Za-z]+)\s+(\d{4})\s*$/.exec(name || '');
        if (!m) return null;
        const d = new Date(`${m[2]} ${m[1]}, ${m[3]}`);
        return isNaN(d.getTime()) ? null : d;
    }

    function ucSameRentMonth(a, b) {
        return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth();
    }

    async function ucFetchExistingTasks(tenancyIds) {
        // Only fetch UC verification tasks, not the whole Tasks table: push the
        // name-prefix match server-side so this scales as the table grows. The
        // client-side filter below stays as a belt-and-braces refinement.
        const formula = encodeURIComponent("SEARCH('UC verification:', {Task Name}) = 1");
        const url = `https://api.airtable.com/v0/${BASE_ID}/${TABLES.tasks}?returnFieldsByFieldId=true&pageSize=100`
            + `&filterByFormula=${formula}`
            + `&fields[]=fldgFjGBw6bTKJFCD&fields[]=fld7XP8w8kbxfETV4&fields[]=fldmne4RYJU22ICub&fields[]=fldx4qCw17UfrKpaN`;

        const all = [];
        let offset = '';
        do {
            const sep = url.includes('?') ? '&' : '?';
            const fetchUrl = offset ? `${url}${sep}offset=${offset}` : url;
            const resp = await fetch(fetchUrl, {
                headers: { 'Authorization': `Bearer ${PAT}` },
            });
            if (!resp.ok) break;
            const data = await resp.json();
            if (data.records) all.push(...data.records);
            offset = data.offset || '';
        } while (offset);

        return all.filter(t => {
            const name = t.fields?.['fldgFjGBw6bTKJFCD'] || '';
            return name.startsWith('UC verification:');
        });
    }

    function ucTaskFields(c) {
        const fields = {
            'fldgFjGBw6bTKJFCD': ucTaskNameForTenancy(c.tenantName, c.rent, c.nextDue),
            'fldELMncVJYPDRJNc': { email: UC_TASK.assigneeEmail },
            'fldRGhBQViKZKtkQ6': ucTaskDescription(c.tenantName, c.rent, c.nextDue, c.unitName, c.propertyName),
            'fld10VzzbiNNgRmIi': UC_TASK.timeEstimate,
            'fld7XP8w8kbxfETV4': ucTaskDateKey(c.taskDue),
            'fldx4qCw17UfrKpaN': UC_TASK.status,
            'fldS21RwmwOqt71LI': UC_TASK.priority,
            'fldZKzIxgyrQ8CG8a': UC_TASK.hardDeadline,
            'fldcq3t6uAPgWSOP8': UC_TASK.collaborators,
            'fldmne4RYJU22ICub': [c.tenancyId],
            'fldLu1Y4GzyWcDoxr': ['recoGcXRXCniyJsTz'],
        };

        if (c.tenantId) fields['fld6ZcfEogJmeQj2c'] = [c.tenantId];
        if (c.unitId) fields['fldEW648YtTZ6j01n'] = [c.unitId];

        if (c.unitId && allRentalUnits?.length) {
            const unitRec = allRentalUnits.find(u => u.id === c.unitId);
            if (unitRec) {
                const propLinked = unitRec.fields?.['fldUJNRGgzgyAwwjt'] || unitRec.fields?.[F.unitProperty];
                const propId = Array.isArray(propLinked) ? (propLinked[0]?.id || propLinked[0]) : propLinked;
                if (propId) fields['fldZKFvEpJ6NZeFKz'] = [propId];
            }
        }

        return fields;
    }

    async function ucWriteTask(method, url, fields) {
        const resp = await fetch(url, {
            method,
            headers: { 'Authorization': `Bearer ${PAT}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ fields, typecast: true }),
        });

        if (!resp.ok) {
            const err = await resp.json();
            throw new Error(err.error?.message || resp.statusText);
        }

        return (await resp.json()).id;
    }

    async function ucCreateTask(c) {
        return ucWriteTask('POST', `https://api.airtable.com/v0/${BASE_ID}/${TABLES.tasks}`, ucTaskFields(c));
    }

    // Re-point an existing open task at the tenancy's current rent date instead of
    // creating a second one. Status is deliberately NOT rewritten: if Mica has
    // already moved it to Today or Overdue, that is her working state, not ours.
    async function ucUpdateTask(taskId, c) {
        const fields = ucTaskFields(c);
        delete fields['fldx4qCw17UfrKpaN'];
        return ucWriteTask('PATCH', `https://api.airtable.com/v0/${BASE_ID}/${TABLES.tasks}/${taskId}`, fields);
    }

    async function runArrearsEngine() {
        try {
            await syncUCRecurringTasks();
        } catch (err) {
            console.warn('UC recurring task sync failed:', err);
        }
    }

    // ══════════════════════════════════════════
    // RENT STATEMENTS VIEW
    // ══════════════════════════════════════════

    function fmtMoney(n) {
        const abs = Math.abs(n);
        const formatted = '£' + abs.toLocaleString('en-GB', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
        return n < 0 ? '-' + formatted : formatted;
    }

    // Lazy detail rendering. The per-payment dropdowns (category / sub-category /
    // tenancy / unit / property) are huge — building them for every tenancy up
    // front created tens of thousands of DOM nodes and froze the tab (and the
    // whole page when it deep-links to #cfv). We keep the computed statement
    // entries here and only build a row's detail HTML the first time it opens.
    let _rsEntriesById = {};

    function rsEnsureDetail(row) {
        const content = row && row.querySelector('.expand-content');
        if (!content || content.getAttribute('data-built') === '1') return;
        const tenancyId = row.id.replace('rentBreakdown_', '');
        const entry = _rsEntriesById[tenancyId];
        content.innerHTML = entry
            ? renderBreakdownDetail(entry)
            : '<div class="od-text-muted-sm" style="padding:12px 16px">No statement available.</div>';
        content.setAttribute('data-built', '1');
    }
    window.rsEnsureDetail = rsEnsureDetail;

    function toggleRentBreakdown(rowId, parentRow) {
        const row = document.getElementById(rowId);
        if (!row) return;
        const wrap = row.querySelector('.rs-detail-wrap');
        if (!wrap) return;
        const isOpen = row.classList.contains('open');

        if (isOpen) {
            // Collapse: lock the current height, then animate to 0 next frame so
            // the rows below glide up instead of snapping.
            wrap.style.maxHeight = wrap.scrollHeight + 'px';
            void wrap.offsetHeight; // force reflow so the change transitions
            wrap.style.maxHeight = '0px';
            row.classList.remove('open');
        } else {
            // Build the detail on first open, then animate up to its natural
            // height. After the transition, drop the cap so later content changes
            // (e.g. a tenancy reassignment re-render) aren't clipped.
            rsEnsureDetail(row);
            wrap.style.maxHeight = wrap.scrollHeight + 'px';
            row.classList.add('open');
            const onEnd = (e) => {
                if (e.propertyName !== 'max-height') return;
                if (row.classList.contains('open')) wrap.style.maxHeight = 'none';
                wrap.removeEventListener('transitionend', onEnd);
            };
            wrap.addEventListener('transitionend', onEnd);
        }

        const chevron = parentRow.querySelector('[data-chevron]');
        if (chevron) chevron.classList.toggle('open', !isOpen);
    }
    window.toggleRentBreakdown = toggleRentBreakdown;

    // ── Searchable dropdown builder (mirrors reconciliation.js pattern) ──
    let _rsDlCounter = 0;
    function rsDropdown(id, items, selectedId, width, onchangeAttr) {
        const sorted = [...items].sort((a, b) => a.name.localeCompare(b.name));
        const dlId = 'rsdl_' + (++_rsDlCounter);
        const selected = sorted.find(i => i.id === selectedId);
        const val = selected ? selected.name : '';
        const style = `font-size:10px;padding:2px 4px;width:${width};border:1px solid var(--border-default);border-radius:var(--radius-sm);background:var(--bg-surface)`;
        const onChange = onchangeAttr ? ` onchange="${onchangeAttr}"` : '';
        return `<datalist id="${dlId}">${sorted.map(i => `<option value="${escHtml(i.name)}" data-id="${i.id}">`).join('')}</datalist><input id="${id}" list="${dlId}" value="${escHtml(val)}" style="${style}" autocomplete="off" placeholder="Search..."${onChange}>`;
    }

    function rsResolveId(inputId) {
        const input = document.getElementById(inputId);
        if (!input || !input.value) return '';
        const dl = document.getElementById(input.getAttribute('list'));
        if (!dl) return input.value;
        const opt = [...dl.options].find(o => o.value === input.value);
        return opt ? opt.getAttribute('data-id') : '';
    }

    function rsCatItems() { return (allCategories || []).map(r => ({ id: r.id, name: getField(r, 'fldii4oUzSfmplihO') || '' })); }
    function rsSubCatItems() { return (allSubCategories || []).map(r => ({ id: r.id, name: getField(r, 'fldO4BTJhFv5EsN6i') || '' })); }
    function rsTenantItems() {
        return (allTenants || []).filter(t => {
            const s = getField(t, F.tenantStatus);
            return s && (typeof s === 'object' ? s.name === 'Active' : String(s).toLowerCase() === 'active');
        }).map(t => ({ id: t.id, name: getField(t, F.tenantName) || '' }));
    }
    function rsTenancyItems() {
        return (allTenancies || []).filter(t => isTenantStatusActive(t)).map(t => {
            const ref = getField(t, F.tenRef) || '';
            const surname = getField(t, F.tenSurname) || '';
            return { id: t.id, name: ref ? `${ref} (${surname})` : surname };
        });
    }
    function rsUnitItems() {
        const seen = new Set(), items = [];
        (allTenancies || []).forEach(r => {
            const unitField = getField(r, F.tenUnit);
            const unitId = Array.isArray(unitField) ? unitField[0] : unitField;
            const unitRef = getField(r, F.tenUnitRef);
            const unitName = Array.isArray(unitRef) ? unitRef[0] : (unitRef || '');
            if (!unitId || seen.has(unitId)) return;
            seen.add(unitId);
            items.push({ id: unitId, name: unitName });
        });
        return items;
    }
    function rsPropertyItems() {
        const seen = new Set(), items = [];
        const unitPropertyField = 'fldUJNRGgzgyAwwjt';
        const propNameByRecId = {};
        (allTenancies || []).forEach(r => {
            const propName = getField(r, F.tenProperty);
            const name = Array.isArray(propName) ? propName[0] : (propName || '');
            const unitRaw = getField(r, F.tenUnit);
            const unitId = Array.isArray(unitRaw) ? unitRaw[0] : unitRaw;
            if (!name || !unitId) return;
            const unit = (allRentalUnits || []).find(u => u.id === unitId);
            if (!unit) return;
            const propLinked = unit.fields[unitPropertyField];
            const propRecId = Array.isArray(propLinked) ? propLinked[0] : propLinked;
            if (propRecId && !seen.has(propRecId)) {
                seen.add(propRecId);
                propNameByRecId[propRecId] = name;
                items.push({ id: propRecId, name });
            }
        });
        return items;
    }
    function rsAccountItems() {
        return (allAccounts || []).map(r => {
            const name = getField(r, F.accountAlias) || r.id;
            return { id: r.id, name: String(name) };
        });
    }

    // ── PATCH a single transaction field ──
    async function rsPatchTxField(txId, fieldId, value) {
        const fields = {};
        fields[fieldId] = value;
        const res = await fetch(`https://api.airtable.com/v0/${BASE_ID}/${TABLES.transactions}/${txId}?returnFieldsByFieldId=true`, {
            method: 'PATCH',
            headers: { 'Authorization': `Bearer ${PAT}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ fields, typecast: true }),
        });
        if (!res.ok) throw new Error('PATCH failed: HTTP ' + res.status);
        return res.json();
    }

    async function rsSaveTxField(txId, fieldId, inputId, isLinked) {
        const input = document.getElementById(inputId);
        if (!input) return;
        const indicator = input.parentElement.querySelector('.rs-save-indicator');
        if (indicator) { indicator.textContent = '⏳'; indicator.style.color = 'var(--text-muted)'; }

        const localTx = allTransactions.find(t => t.id === txId);
        const oldRaw = localTx ? localTx.fields[fieldId] : undefined;

        try {
            let value;
            if (isLinked) {
                const resolvedId = rsResolveId(inputId);
                value = resolvedId ? [resolvedId] : [];
            } else {
                value = input.value;
            }
            await rsPatchTxField(txId, fieldId, value);
            if (localTx) {
                if (isLinked) {
                    const resolvedId = rsResolveId(inputId);
                    localTx.fields[fieldId] = resolvedId ? [{ id: resolvedId }] : [];
                } else {
                    localTx.fields[fieldId] = value;
                }
            }
            if (indicator) { indicator.textContent = '✓'; indicator.style.color = 'var(--success)'; }
            setTimeout(() => { if (indicator) indicator.textContent = ''; }, 2000);

            if (fieldId === F.txTenancy) {
                const oldId = Array.isArray(oldRaw) ? (oldRaw[0]?.id || oldRaw[0] || '') : '';
                const newId = Array.isArray(value) ? (value[0] || '') : '';
                if (oldId !== newId) {
                    const oldUnit = localTx ? localTx.fields[F.txUnit] : undefined;
                    const oldProperty = localTx ? localTx.fields[F.txProperty] : undefined;
                    await rsCascadeFromTenancy(txId, newId, inputId);
                    rsRefreshAllOpenBreakdowns();
                    const label = !newId ? 'Tenancy removed from payment' : 'Payment moved to different tenancy';
                    rsShowUndoToast(txId, fieldId, oldRaw, label, oldUnit, oldProperty);
                }
            }
        } catch (err) {
            if (indicator) { indicator.textContent = '✗'; indicator.style.color = 'var(--danger)'; }
            if (typeof showToast === 'function') showToast('Save failed: ' + err.message, { type: 'error' });
        }
    }
    window.rsSaveTxField = rsSaveTxField;

    // When tenancy changes, auto-populate unit and property from the tenancy record.
    async function rsCascadeFromTenancy(txId, newTenancyId, tenancyInputId) {
        const prefix = tenancyInputId.replace(/tenancy$/, '');
        const unitInput = document.getElementById(prefix + 'unit');
        const propertyInput = document.getElementById(prefix + 'property');
        const localTx = allTransactions.find(t => t.id === txId);

        if (!newTenancyId) {
            // Cleared: blank out unit and property
            if (unitInput) unitInput.value = '';
            if (propertyInput) propertyInput.value = '';
            const fields = {};
            fields[F.txUnit] = [];
            fields[F.txProperty] = [];
            await rsPatchTxField(txId, F.txUnit, []);
            await rsPatchTxField(txId, F.txProperty, []);
            if (localTx) {
                localTx.fields[F.txUnit] = [];
                localTx.fields[F.txProperty] = [];
            }
            return;
        }

        const tenancy = allTenancies.find(t => t.id === newTenancyId);
        if (!tenancy) return;

        // Resolve unit
        const unitRaw = getField(tenancy, F.tenUnit);
        const unitId = Array.isArray(unitRaw) ? unitRaw[0] : (unitRaw || '');
        const unitRefRaw = getField(tenancy, F.tenUnitRef);
        const unitName = Array.isArray(unitRefRaw) ? unitRefRaw[0] : (unitRefRaw || '');

        // Resolve property via unit → property chain
        const unitPropertyField = 'fldUJNRGgzgyAwwjt';
        let propRecId = '';
        let propName = '';
        if (unitId) {
            const unitRec = (allRentalUnits || []).find(u => u.id === unitId);
            if (unitRec) {
                const propLinked = unitRec.fields[unitPropertyField];
                propRecId = Array.isArray(propLinked) ? propLinked[0] : (propLinked || '');
            }
            const propNameRaw = getField(tenancy, F.tenProperty);
            propName = Array.isArray(propNameRaw) ? propNameRaw[0] : (propNameRaw || '');
        }

        // Update DOM inputs
        if (unitInput) unitInput.value = unitName;
        if (propertyInput) propertyInput.value = propName;

        // Save both to Airtable
        const unitValue = unitId ? [unitId] : [];
        const propValue = propRecId ? [propRecId] : [];
        await rsPatchTxField(txId, F.txUnit, unitValue);
        await rsPatchTxField(txId, F.txProperty, propValue);
        if (localTx) {
            localTx.fields[F.txUnit] = unitId ? [{ id: unitId }] : [];
            localTx.fields[F.txProperty] = propRecId ? [{ id: propRecId }] : [];
        }
    }

    // Refresh every open breakdown panel and its parent summary row.
    // Called after tenancy reassignment so both source and destination update.
    function rsRefreshAllOpenBreakdowns() {
        const tenantLookup = buildTenantLookup();
        const today = new Date(); today.setHours(0, 0, 0, 0);
        const openBreakdowns = document.querySelectorAll('[id^="rentBreakdown_"]');
        for (const row of openBreakdowns) {
            if (!row.classList.contains('open')) continue;
            const tenancyId = row.id.replace('rentBreakdown_', '');
            const tenancy = allTenancies.find(t => t.id === tenancyId);
            if (!tenancy) continue;
            const tenantType = getTenantTypeForTenancy(tenancy, tenantLookup);
            const tenant = getTenantForTenancy(tenancy, tenantLookup);
            const tenantName = tenant ? String(getField(tenant, F.tenantName) || '') : String(getField(tenancy, F.tenSurname) || '—');
            const unitVal = getField(tenancy, F.tenUnitRef);
            const unit = Array.isArray(unitVal) ? unitVal[0] : (unitVal || '');
            const propertyVal = getField(tenancy, F.tenProperty);
            const property = Array.isArray(propertyVal) ? propertyVal[0] : (propertyVal || '');
            const stmt = computeRentStatement(tenancy, tenantType, today);
            if (!stmt.applicable) continue;
            const entry = { tenancyId, tenancy, tenantName, unit, property, stmt };
            // Replace the detail content only, keeping the .rs-detail-wrap intact.
            const content = row.querySelector('.expand-content');
            if (content) content.innerHTML = renderBreakdownDetail(entry);
            // Re-fit the open wrapper so the new content isn't clipped by a stale cap.
            const wrap = row.querySelector('.rs-detail-wrap');
            if (wrap) wrap.style.maxHeight = 'none';
            const parentRow = row.previousElementSibling;
            if (parentRow) {
                const cells = parentRow.querySelectorAll('td');
                if (cells.length >= 5) {
                    const balanceColour = stmt.balance > 0 ? 'var(--danger)' : stmt.balance < 0 ? 'var(--success)' : 'var(--text-primary)';
                    cells[3].innerHTML = `<span style="font-weight:600;color:${balanceColour};font-variant-numeric:tabular-nums">${fmtMoney(stmt.balance)}</span>`;
                    const daysColour = stmt.daysInArrears >= S8_THRESHOLD_DAYS ? 'var(--danger)' : stmt.daysInArrears > 0 ? 'var(--warning)' : 'var(--success)';
                    const daysWeight = stmt.daysInArrears >= S8_THRESHOLD_DAYS ? '700' : '500';
                    cells[4].innerHTML = `<span style="font-weight:${daysWeight};color:${daysColour};font-variant-numeric:tabular-nums">${stmt.daysInArrears}</span>`;
                }
            }
        }
    }

    // Undo toast for rent statement actions
    let _rsUndoTimer = null;
    function rsShowUndoToast(txId, fieldId, oldValue, label, oldUnit, oldProperty) {
        const existing = document.getElementById('rsUndoToast');
        if (existing) existing.remove();
        if (_rsUndoTimer) clearTimeout(_rsUndoTimer);

        window._rsLastUndo = { txId, fieldId, oldValue, oldUnit, oldProperty };
        const toast = document.createElement('div');
        toast.id = 'rsUndoToast';
        toast.style.cssText = 'position:fixed;bottom:24px;right:24px;background:var(--bg-sidebar);color:#fff;padding:10px 14px;border-radius:8px;box-shadow:var(--shadow-lg);font-size:13px;z-index:2000;display:flex;align-items:center;gap:12px;max-width:400px';
        toast.innerHTML = `<span>${escHtml(label)}</span><button onclick="rsPerformUndo()" style="background:var(--accent-gold);color:var(--bg-sidebar);border:none;padding:4px 10px;border-radius:4px;font-weight:600;cursor:pointer;font-size:12px">Undo</button>`;
        document.body.appendChild(toast);
        _rsUndoTimer = setTimeout(() => { toast.remove(); window._rsLastUndo = null; }, 8000);
    }

    async function rsPerformUndo() {
        const action = window._rsLastUndo;
        if (!action) return;
        const toast = document.getElementById('rsUndoToast');
        if (toast) toast.remove();
        if (_rsUndoTimer) clearTimeout(_rsUndoTimer);
        window._rsLastUndo = null;

        try {
            await rsPatchTxField(action.txId, action.fieldId, action.oldValue || []);
            const localTx = allTransactions.find(t => t.id === action.txId);
            if (localTx) localTx.fields[action.fieldId] = action.oldValue || [];
            // Restore cascaded unit and property if they were captured
            if (action.oldUnit !== undefined) {
                await rsPatchTxField(action.txId, F.txUnit, action.oldUnit || []);
                if (localTx) localTx.fields[F.txUnit] = action.oldUnit || [];
            }
            if (action.oldProperty !== undefined) {
                await rsPatchTxField(action.txId, F.txProperty, action.oldProperty || []);
                if (localTx) localTx.fields[F.txProperty] = action.oldProperty || [];
            }
            renderArrearsSection('arrearsPipelineContainer');
            if (typeof showToast === 'function') showToast('Change undone', { type: 'success' });
        } catch (err) {
            if (typeof showToast === 'function') showToast('Undo failed: ' + err.message, { type: 'error' });
        }
    }
    window.rsPerformUndo = rsPerformUndo;

    function renderBreakdownDetail(entry) {
        const s = entry.stmt;
        const fmtDate = d => {
            if (!(d instanceof Date)) return '';
            const dd = String(d.getDate()).padStart(2, '0');
            const mm = String(d.getMonth() + 1).padStart(2, '0');
            return dd + '/' + mm + '/' + d.getFullYear();
        };
        const cellStyle = 'padding:4px 4px;vertical-align:middle;position:relative';
        const indicatorHtml = '<span class="rs-save-indicator" style="font-size:9px;position:absolute;top:1px;right:2px"></span>';

        const accountLookup = {};
        (allAccounts || []).forEach(r => { accountLookup[r.id] = getField(r, F.accountAlias) || r.id; });

        const paymentRows = s.payments.length
            ? s.payments.map((p, i) => {
                const prefix = `rstx_${p.txId}_`;
                const accountName = accountLookup[p.accountLinkId] || p.accountAlias || '';
                const saveFn = (field) => `rsSaveTxField('${p.txId}','${field}','${prefix}${field === F.txCategory ? 'cat' : field === F.txSubCategory ? 'subcat' : field === F.txTenancy ? 'tenancy' : field === F.txUnit ? 'unit' : 'property'}',true)`;
                return `<tr>
                    <td style="color:var(--text-muted)">${i + 1}</td>
                    <td style="color:var(--text-secondary)">${p.dateStr.split('-').reverse().join('/')}</td>
                    <td style="max-width:300px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${escHtml(p.description)}">${escHtml(p.description)}</td>
                    <td style="color:var(--text-secondary);white-space:nowrap">${escHtml(accountName)}</td>
                    <td class="money" style="white-space:nowrap">${fmtMoney(p.amount)}</td>
                    <td style="position:relative">${rsDropdown(prefix + 'cat', rsCatItems(), p.categoryId, '100px', saveFn(F.txCategory))}<span class="rs-save-indicator" style="font-size:9px;position:absolute;top:1px;right:2px"></span></td>
                    <td style="position:relative">${rsDropdown(prefix + 'subcat', rsSubCatItems(), p.subCatId, '110px', saveFn(F.txSubCategory))}<span class="rs-save-indicator" style="font-size:9px;position:absolute;top:1px;right:2px"></span></td>
                    <td style="position:relative">${rsDropdown(prefix + 'tenancy', rsTenancyItems(), entry.tenancyId, '130px', saveFn(F.txTenancy))}<span class="rs-save-indicator" style="font-size:9px;position:absolute;top:1px;right:2px"></span></td>
                    <td style="position:relative">${rsDropdown(prefix + 'unit', rsUnitItems(), p.unitId, '90px', saveFn(F.txUnit))}<span class="rs-save-indicator" style="font-size:9px;position:absolute;top:1px;right:2px"></span></td>
                    <td style="position:relative">${rsDropdown(prefix + 'property', rsPropertyItems(), p.propertyId, '90px', saveFn(F.txProperty))}<span class="rs-save-indicator" style="font-size:9px;position:absolute;top:1px;right:2px"></span></td>
                </tr>`;
            }).join('')
            : '<tr><td colspan="10" class="expand-empty">No reconciled payments</td></tr>';

        const balanceColour = s.balance > 0 ? 'var(--danger)' : 'var(--success)';
        const balanceLabel = s.balance > 0 ? 'Tenant owes' : 'Tenant in credit';

        return `
            <div style="display:grid;grid-template-columns:1fr 1fr;gap:16px;font-size:12px;color:var(--text-secondary)">
                <div>
                    <div style="font-weight:600;text-transform:uppercase;font-size:11px;letter-spacing:0.5px;color:var(--text-muted);margin-bottom:6px">Tenancy details</div>
                    <div style="display:grid;grid-template-columns:auto 1fr;gap:4px 12px">
                        <div>Tenancy start:</div><div>${fmtDate(s.tenStart)}</div>
                        <div>Calculation from:</div><div>${fmtDate(s.effectiveStart)} ${s.effectiveStart > s.tenStart ? '<span style="color:var(--text-muted)">(data cutoff)</span>' : '<span style="color:var(--text-muted)">(tenancy start)</span>'}</div>
                        <div>Monthly rent:</div><div>${fmtMoney(s.monthlyRent)}</div>
                        <div>Daily rent:</div><div>${fmtMoney(s.dailyRent)}</div>
                        <div>Days since calc start:</div><div>${s.daysSinceStart.toLocaleString()}</div>
                        <div>Tenant type:</div><div>${escHtml(s.tenantType)}</div>
                    </div>
                </div>
                <div>
                    <div style="font-weight:600;text-transform:uppercase;font-size:11px;letter-spacing:0.5px;color:var(--text-muted);margin-bottom:6px">Balance calculation</div>
                    <div style="display:grid;grid-template-columns:auto 1fr;gap:4px 12px">
                        <div>Total rent owed:</div><div style="font-weight:600">${fmtMoney(s.totalRentOwed)}</div>
                        <div>Total rent paid:</div><div style="font-weight:600">${fmtMoney(s.totalRentPaid)}</div>
                        ${s.setOff ? `<div>of which by set-off:</div><div>${fmtMoney(s.setOff.amount)} <span style="color:var(--text-muted);font-size:11px">(${fmtDate(s.setOff.from)} to ${fmtDate(s.setOff.until < new Date() ? s.setOff.until : new Date())}, kept by the letting agent against our bill${s.setOff.paidInside > 0 ? `, less ${fmtMoney(s.setOff.paidInside)} rent paid in that time` : ''})</span></div>` : ''}
                        ${(s.nilCredits || []).map(c => `<div>of which nil statement:</div><div>${fmtMoney(c.amount)} <span style="color:var(--text-muted);font-size:11px">${escHtml(`Letting agent's statement showed nil for the rent due ${fmtDate(c.due)}: not owed`)}</span></div>`).join('')}
                        <div>Balance:</div><div style="font-weight:700;color:${balanceColour}">${fmtMoney(s.balance)} <span style="font-weight:400;font-size:11px">(${balanceLabel})</span></div>
                        <div>Days in arrears:</div><div style="font-weight:700;color:${s.daysInArrears >= S8_THRESHOLD_DAYS ? 'var(--danger)' : s.daysInArrears > 0 ? 'var(--warning)' : 'var(--success)'}">${s.daysInArrears}</div>
                        <div>Section 8 ready:</div><div>${s.s8Ready ? '<strong style="color:var(--danger)">Yes</strong> (>= 62 days)' : 'No'}</div>
                    </div>
                </div>
                <div style="grid-column:1/-1;display:flex;align-items:center;justify-content:space-between;margin-top:8px">
                    <div style="font-weight:600;text-transform:uppercase;font-size:11px;letter-spacing:0.5px;color:var(--text-muted)">Reconciled payments (${s.payments.length})</div>
                    <button onclick="event.stopPropagation();rsOpenPrintStatement('${entry.tenancyId}')" style="font-size:11px;padding:4px 12px;border:1px solid var(--accent);border-radius:var(--radius-md);background:var(--accent-soft);color:var(--accent);cursor:pointer;font-weight:600">Print Statement</button>
                </div>
                <div style="grid-column:1/-1;overflow-x:auto">
                    <table class="tx-table" style="table-layout:auto">
                        <thead><tr>
                            <th style="width:24px">#</th><th style="white-space:nowrap">Date</th><th>Description</th><th style="white-space:nowrap">Account</th><th class="money" style="white-space:nowrap">Amount</th><th style="white-space:nowrap">Category</th><th style="white-space:nowrap">Sub-Category</th><th style="white-space:nowrap">Tenancy</th><th style="white-space:nowrap">Unit</th><th style="white-space:nowrap">Property</th>
                        </tr></thead>
                        <tbody>${paymentRows}</tbody>
                    </table>
                </div>
            </div>
        `;
    }

    function renderArrearsSection(containerId) {
        const container = document.getElementById(containerId);
        if (!container) return;

        if (!allTenancies || !allTenancies.length || !allTransactions) {
            container.innerHTML = `<div style="padding:16px;color:var(--text-muted);font-size:13px;text-align:center">
                Waiting for dashboard data to load.
            </div>`;
            return;
        }

        const today = new Date();
        today.setHours(0, 0, 0, 0);
        const statements = computeAllRentStatements(today);

        // Keep the computed entries so a row's detail can be built lazily on first
        // expand (see rsEnsureDetail) instead of rendering every dropdown up front.
        _rsEntriesById = {};
        statements.forEach(e => { _rsEntriesById[e.tenancyId] = e; });

        // KPI aggregations
        const inArrears = statements.filter(e => e.stmt.balance > 0);
        const totalExposure = inArrears.reduce((sum, e) => sum + e.stmt.balance, 0);
        const s8Count = statements.filter(e => e.stmt.s8Ready).length;

        // Type badge palette
        const typeBadge = (type) => {
            const palette = { bg: 'var(--bg-subtle)', fg: 'var(--text-secondary)' };
            return `<span style="display:inline-block;padding:2px 10px;border-radius:999px;font-size:11px;font-weight:600;background:${palette.bg};color:${palette.fg}">${escHtml(type || '—')}</span>`;
        };

        const s8Badge = `<span style="display:inline-block;padding:2px 10px;border-radius:999px;font-size:11px;font-weight:600;background:var(--danger);color:#fff">S8 Ready</span>`;

        // Build table rows
        const rows = statements.map(entry => {
            const s = entry.stmt;
            const balanceColour = s.balance > 0 ? 'var(--danger)' : s.balance < 0 ? 'var(--success)' : 'var(--text-primary)';
            const daysColour = s.daysInArrears >= S8_THRESHOLD_DAYS ? 'var(--danger)' : s.daysInArrears > 0 ? 'var(--warning)' : 'var(--success)';
            const daysWeight = s.daysInArrears >= S8_THRESHOLD_DAYS ? '700' : '500';
            const breakdownId = `rentBreakdown_${entry.tenancyId}`;

            return `<tr style="border-bottom:1px solid var(--border-subtle);cursor:pointer" onclick="toggleRentBreakdown('${breakdownId}', this)">
                <td style="padding:10px 12px;word-break:break-word">
                    <span class="expand-chevron" data-chevron>▶</span>
                    <span style="font-weight:600">${escHtml(entry.tenantName)}</span>
                    ${entry.unit ? `<div style="font-size:11px;color:var(--text-muted);margin-left:14px">${escHtml(entry.unit)}</div>` : ''}
                </td>
                <td style="padding:10px 12px">${typeBadge(s.tenantType)}</td>
                <td style="padding:10px 12px;text-align:right;font-variant-numeric:tabular-nums">${fmtMoney(s.monthlyRent)}</td>
                <td style="padding:10px 12px;text-align:right;font-variant-numeric:tabular-nums;font-weight:600;color:${balanceColour}">${fmtMoney(s.balance)}</td>
                <td style="padding:10px 12px;text-align:right;font-variant-numeric:tabular-nums;font-weight:${daysWeight};color:${daysColour}">${s.daysInArrears}</td>
                <td style="padding:10px 12px;text-align:center">${s.s8Ready ? s8Badge : ''}</td>
            </tr>
            <tr class="expand-row" id="${breakdownId}">
                <td colspan="6"><div class="rs-detail-wrap"><div class="expand-content"></div></div></td>
            </tr>`;
        }).join('');

        const kpiCardsHtml = `
            <div class="cards-grid" style="margin-bottom:16px">
                <div class="kpi-card">
                    <div class="kpi-card-label">Tenancies in arrears</div>
                    <div class="kpi-card-value">${inArrears.length}</div>
                    <div class="kpi-card-sub">${statements.length} active tenancies total</div>
                </div>
                <div class="kpi-card">
                    <div class="kpi-card-label">Total arrears exposure</div>
                    <div class="kpi-card-value text-red">${fmtMoney(totalExposure)}</div>
                    <div class="kpi-card-sub">Sum of all positive balances</div>
                </div>
                <div class="kpi-card" style="${s8Count > 0 ? 'border-color:var(--danger);border-width:2px' : ''}">
                    <div class="kpi-card-label" style="${s8Count > 0 ? 'color:var(--danger)' : ''}">Section 8 ready</div>
                    <div class="kpi-card-value ${s8Count > 0 ? 'text-red' : ''}">${s8Count}</div>
                    <div class="kpi-card-sub">${s8Count > 0 ? 'Tenancies at 62+ days arrears' : 'No tenancies at threshold'}</div>
                </div>
            </div>
        `;

        // Capture which breakdown rows the user has expanded BEFORE we rebuild the
        // table. Open/closed state lives only in each row's inline `display`, so a
        // background re-render (badge sync, dismissal restore, dashboard refresh)
        // would otherwise collapse a detail the user just opened — the "opens then
        // auto-closes a moment later" glitch. We re-open them after the rebuild.
        const _openBreakdownIds = Array.from(container.querySelectorAll('tr.expand-row'))
            .filter(r => r.classList.contains('open'))
            .map(r => r.id);

        container.innerHTML = `
            <div class="section">
                <div style="display:flex;align-items:baseline;justify-content:space-between;margin-bottom:16px;flex-wrap:wrap;gap:8px">
                    <h2 class="section-title" style="margin-bottom:0">Rent Statements</h2>
                    <span style="font-size:12px;color:var(--text-muted)">Daily balance from tenancy start. Rent owed = daily rate (monthly / 31) x days elapsed. Payments deducted from running total.</span>
                </div>
                ${typeof nilStatementsNotCheckedHtml === 'function' ? nilStatementsNotCheckedHtml() : ''}
                ${kpiCardsHtml}
                <div style="overflow-x:auto">
                    <!-- table-layout:fixed + explicit column widths keep the summary
                         columns locked. With the default 'auto' layout, expanding a
                         row inserted the wide detail panel and forced the browser to
                         recompute every column, so all rows jolted sideways under the
                         cursor on each expand/collapse. Fixed widths stop that. -->
                    <table style="width:100%;border-collapse:collapse;font-size:13px;table-layout:fixed">
                        <thead>
                            <tr style="text-align:left;border-bottom:2px solid var(--border-default);background:var(--bg-surface-2)">
                                <th style="width:28%;padding:8px 12px;font-weight:600;font-size:11px;text-transform:uppercase;color:var(--text-secondary)">Tenant / Unit</th>
                                <th style="width:14%;padding:8px 12px;font-weight:600;font-size:11px;text-transform:uppercase;color:var(--text-secondary)">Type</th>
                                <th style="width:16%;padding:8px 12px;font-weight:600;font-size:11px;text-transform:uppercase;color:var(--text-secondary);text-align:right">Monthly rent</th>
                                <th style="width:16%;padding:8px 12px;font-weight:600;font-size:11px;text-transform:uppercase;color:var(--text-secondary);text-align:right">Balance</th>
                                <th style="width:13%;padding:8px 12px;font-weight:600;font-size:11px;text-transform:uppercase;color:var(--text-secondary);text-align:right">Days arrears</th>
                                <th style="width:13%;padding:8px 12px;font-weight:600;font-size:11px;text-transform:uppercase;color:var(--text-secondary);text-align:center">Section 8</th>
                            </tr>
                        </thead>
                        <tbody>${rows}</tbody>
                    </table>
                </div>
            </div>
        `;

        // Re-open any breakdown rows that were expanded before this re-render so a
        // background refresh never collapses a detail the user is actively reading.
        _openBreakdownIds.forEach(id => {
            const row = document.getElementById(id);
            if (!row) return;
            row.classList.add('open');
            // Detail is built lazily, so a row that was open before the re-render
            // needs its content rebuilt before we show it.
            rsEnsureDetail(row);
            // Open instantly (no slide) on a background re-render: disable the
            // transition, set the height, then restore the transition so the
            // user's next manual collapse still animates.
            const wrap = row.querySelector('.rs-detail-wrap');
            if (wrap) {
                wrap.style.transition = 'none';
                wrap.style.maxHeight = 'none';
                void wrap.offsetHeight;
                wrap.style.transition = '';
            }
            const parent = row.previousElementSibling;
            const chevron = parent && parent.querySelector('[data-chevron]');
            if (chevron) chevron.classList.add('open');
        });
    }

    // ── Debug helper ──
    function explainCFV(query) {
        if (!query) {
            console.log('Usage: explainCFV("Smith") or explainCFV("recXYZ")');
            return;
        }
        const q = String(query).toLowerCase();
        const matches = allTenancies.filter(t => {
            if (t.id.toLowerCase() === q) return true;
            const surname = String(getField(t, F.tenSurname) || '').toLowerCase();
            const ref = String(getField(t, F.tenRef) || '').toLowerCase();
            return surname.includes(q) || ref.includes(q);
        });
        if (matches.length === 0) {
            console.log(`No tenancies matched "${query}". Try a surname or record ID.`);
            return;
        }
        const today = new Date(); today.setHours(0, 0, 0, 0);
        const tenantLookup = buildTenantLookup();
        matches.forEach(tenancy => {
            const surname = getField(tenancy, F.tenSurname) || '?';
            const ref = getField(tenancy, F.tenRef) || '?';
            const tenantType = getTenantTypeForTenancy(tenancy, tenantLookup);
            const stmt = computeRentStatement(tenancy, tenantType, today);
            console.group(`${surname} (${ref}) — ${tenancy.id}`);
            if (!stmt.applicable) {
                console.log('Not applicable:', stmt.reason);
            } else {
                console.log('Type:', stmt.tenantType);
                console.log('Monthly rent:', fmtMoney(stmt.monthlyRent));
                console.log('Effective start:', stmt.effectiveStart.toISOString().slice(0,10));
                console.log('Days since start:', stmt.daysSinceStart);
                console.log('Total owed:', fmtMoney(stmt.totalRentOwed));
                console.log('Total paid:', fmtMoney(stmt.totalRentPaid), `(${stmt.payments.length} payments)`);
                console.log('Balance:', fmtMoney(stmt.balance));
                console.log('Days arrears:', stmt.daysInArrears);
                console.log('S8 ready:', stmt.s8Ready);
            }
            console.groupEnd();
        });
    }

    // ── Printable Rent Statement ──
    function rsOpenPrintStatement(tenancyId) {
        const tenancy = allTenancies.find(t => t.id === tenancyId);
        if (!tenancy) return;
        const tenantLookup = buildTenantLookup();
        const tenant = getTenantForTenancy(tenancy, tenantLookup);
        const tenantName = tenant ? String(getField(tenant, F.tenantName) || '') : String(getField(tenancy, F.tenSurname) || '');
        const unitVal = getField(tenancy, F.tenUnitRef);
        const unit = Array.isArray(unitVal) ? unitVal[0] : (unitVal || '');
        const propertyVal = getField(tenancy, F.tenProperty);
        const property = Array.isArray(propertyVal) ? propertyVal[0] : (propertyVal || '');
        const tenantType = getTenantTypeForTenancy(tenancy, tenantLookup);
        const monthlyRent = Number(getField(tenancy, F.tenRent)) || 0;

        const overlay = document.createElement('div');
        overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.4);z-index:10000;display:flex;align-items:center;justify-content:center';
        const panel = document.createElement('div');
        panel.style.cssText = 'background:var(--bg-surface);border-radius:var(--radius-lg);padding:24px;max-width:440px;width:90%;box-shadow:var(--shadow-lg)';
        const today = new Date();
        const defaultStart = rsLocalIso(DATA_START);
        const defaultEnd = rsLocalIso(today);
        panel.innerHTML = `
            <div style="font-weight:600;font-size:15px;margin-bottom:4px">Generate Rent Statement</div>
            <div style="font-size:12px;color:var(--text-secondary);margin-bottom:16px">${escHtml(tenantName)} — ${escHtml(unit)}, ${escHtml(property)}</div>
            <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;margin-bottom:16px">
                <div>
                    <label style="font-size:11px;font-weight:600;color:var(--text-secondary);display:block;margin-bottom:4px">Start date</label>
                    <input id="rsStmtStart" type="date" value="${defaultStart}" style="width:100%;padding:6px 8px;border:1px solid var(--border-default);border-radius:var(--radius-md);font-size:13px;box-sizing:border-box">
                </div>
                <div>
                    <label style="font-size:11px;font-weight:600;color:var(--text-secondary);display:block;margin-bottom:4px">End date</label>
                    <input id="rsStmtEnd" type="date" value="${defaultEnd}" style="width:100%;padding:6px 8px;border:1px solid var(--border-default);border-radius:var(--radius-md);font-size:13px;box-sizing:border-box">
                </div>
            </div>
            <div style="display:flex;gap:8px;justify-content:flex-end">
                <button id="rsStmtCancel" style="padding:6px 16px;border:1px solid var(--border-default);border-radius:var(--radius-md);background:var(--bg-surface);cursor:pointer;font-size:13px">Cancel</button>
                <button id="rsStmtGenerate" style="padding:6px 16px;border:1px solid var(--accent);border-radius:var(--radius-md);background:var(--accent);color:#fff;cursor:pointer;font-size:13px;font-weight:600">Generate</button>
            </div>
        `;
        overlay.appendChild(panel);
        document.body.appendChild(overlay);
        overlay.addEventListener('click', e => { if (e.target === overlay) overlay.remove(); });
        panel.querySelector('#rsStmtCancel').addEventListener('click', () => overlay.remove());
        panel.querySelector('#rsStmtGenerate').addEventListener('click', () => {
            // Local midnight, like every other date here (item 4): a UTC-midnight start is 01:00 in summer time and
            // skipped a rent due on the start day itself.
            const startDate = new Date(panel.querySelector('#rsStmtStart').value + 'T00:00:00');
            const endDate = new Date(panel.querySelector('#rsStmtEnd').value + 'T00:00:00');
            if (isNaN(startDate.getTime()) || isNaN(endDate.getTime())) { alert('Select valid dates'); return; }
            overlay.remove();
            rsGeneratePrintStatement(tenancy, tenantName, unit, property, tenantType, monthlyRent, startDate, endDate);
        });
    }
    window.rsOpenPrintStatement = rsOpenPrintStatement;

    function rsGeneratePrintStatement(tenancy, tenantName, unit, property, tenantType, monthlyRent, startDate, endDate) {
        const dueDay = getNumVal(tenancy, F.tenDueDay, 1);

        const payments = [];
        let totalPaid = 0;
        for (const tx of allTransactions) {
            if (!getField(tx, F.txReconciled)) continue;
            if (!txLinkedToTenancy(tx, tenancy.id)) continue;
            const dateStr = String(getField(tx, F.txDate) || '');
            const txDate = dateStr ? new Date(dateStr.slice(0, 10) + 'T00:00:00') : null;
            if (!txDate || isNaN(txDate.getTime())) continue;
            if (txDate < startDate || txDate > endDate) continue;
            const amount = txDisplayAmount(tx);
            const desc = String(getField(tx, F.txDescription) || '').trim();
            payments.push({ date: txDate, dateStr: dateStr.slice(0, 10), amount, description: desc });
            totalPaid += amount;
        }
        payments.sort((a, b) => a.date - b.date);
        const fmtDateStr = d => d.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
        const fmtLedgerDay = d => d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });

        // Each due date built fresh from its year and month, a due day the month lacks falling on its last day, the
        // rule cfvSetOffCovers uses (item 3). setMonth(+1) on the 31st drifted: 31 Jan, then 3 Mar.
        const dueIn = (y, m) => new Date(y, m, Math.min(dueDay, new Date(y, m + 1, 0).getDate()));
        const rentDues = [];
        const y0 = startDate.getFullYear();
        let m0 = startDate.getMonth();
        if (dueIn(y0, m0) < startDate) m0 += 1;
        for (let m = m0, d = dueIn(y0, m); d <= endDate; m += 1, d = dueIn(y0, m)) {
            rentDues.push({ type: 'rent', date: d, amount: monthlyRent });
        }
        const totalOwed = rentDues.length * monthlyRent;

        // Rent paid by set-off (Kevin, 6 Oct 2026): each rent due inside the window is shown paid, so the
        // printed ledger agrees with the Cash Flow Voids page and the rent check. Real rent paid for the window comes
        // off that credit, never below zero (item 1; older rent paid first, as rsSetOffAfterPayments says): each
        // cutting part off the set-off line of the period it landed in, then the ones before it, then the ones after.
        const win = (typeof rentSetOffWindow === 'function') ? rentSetOffWindow(tenancy) : null;
        let setOffEvents = win && win.from
            ? rentDues.filter(r => r.date >= win.from && r.date <= win.until)
                .map(r => ({ type: 'payment', date: new Date(r.date), amount: r.amount, desc: 'Paid by set-off: kept by the letting agent against our bill' }))
            : [];
        if (setOffEvents.length) {
            const fullCredit = setOffEvents.reduce((t, e) => t + e.amount, 0);
            const olderOwed = rentDues.filter(r => r.date < win.from).reduce((t, r) => t + r.amount, 0);
            const net = rsSetOffAfterPayments(fullCredit, payments, win, olderOwed);
            let cut = fullCredit - net.amount;
            for (const p of net.cuts) {
                const order = [...setOffEvents.filter(e => e.date <= p.date).reverse(), ...setOffEvents.filter(e => e.date > p.date)];
                let left = Math.min(p.amount, cut);
                for (const e of order) {
                    if (left <= 0) break;
                    const take = Math.min(left, e.amount);
                    e.amount -= take;
                    left -= take;
                    cut -= take;
                }
            }
            setOffEvents = setOffEvents.filter(e => e.amount > 0);
        }
        totalPaid += setOffEvents.reduce((t, e) => t + e.amount, 0);
        // A letting agent's nil statement month: the rent due that day is shown as not owed, as on screen.
        const nilSet = (typeof rsNilDates === 'function') ? rsNilDates(tenancy, tenantType) : null;
        const nilEvents = nilSet
            ? rentDues.filter(r => nilSet.has(rsLocalIso(r.date)) && !(win && win.from && r.date >= win.from && r.date <= win.until))
                .map(r => ({ type: 'payment', date: new Date(r.date), amount: r.amount,
                    desc: `Letting agent's statement showed nil for the rent due ${fmtLedgerDay(r.date)}: not owed` }))
            : [];
        totalPaid += nilEvents.reduce((t, e) => t + e.amount, 0);
        const allEvents = [
            ...rentDues.map(r => ({ ...r, desc: `Monthly rent due` })),
            ...payments.map(p => ({ type: 'payment', date: p.date, amount: p.amount, desc: p.description || 'Payment received' })),
            ...setOffEvents,
            ...nilEvents,
        ];
        allEvents.sort((a, b) => a.date - b.date || (a.type === 'rent' ? -1 : 1));

        const fmtLedgerDate = d => d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
        let runningBalance = 0;
        const ledgerRows = [];
        for (const ev of allEvents) {
            if (ev.type === 'rent') {
                runningBalance += ev.amount;
                ledgerRows.push({ date: fmtLedgerDate(ev.date), desc: ev.desc, debit: fmtMoney(ev.amount), credit: '', balance: fmtMoney(runningBalance) });
            } else {
                runningBalance -= ev.amount;
                ledgerRows.push({ date: fmtLedgerDate(ev.date), desc: ev.desc, debit: '', credit: fmtMoney(ev.amount), balance: fmtMoney(runningBalance) });
            }
        }

        const balance = totalOwed - totalPaid;
        const dailyRent = monthlyRent / 31;
        const daysInArrears = dailyRent > 0 ? Math.round(balance / dailyRent) : 0;

        const printWin = window.open('', '_blank', 'width=800,height=900');
        if (!printWin) {
            if (typeof showToast === 'function') showToast('Pop-up blocked — allow pop-ups to print the statement', { type: 'error' });
            return;
        }
        // Hex literals and the font import are intentional: a document.write
        // print window does not load tokens.css, so it must carry its own
        // self-contained styling (values mirror the sage-executive tokens).
        printWin.document.write(`<!DOCTYPE html><html><head><title>Rent Statement — ${escHtml(tenantName)}</title>
        <style>
            @import url('https://fonts.googleapis.com/css2?family=DM+Sans:wght@400;500;600;700&display=swap');
            * { margin:0; padding:0; box-sizing:border-box; }
            body { font-family:'DM Sans',sans-serif; color:#1C2422; padding:40px; font-size:12px; line-height:1.5; }
            h1 { font-size:20px; margin-bottom:4px; }
            .meta { color:#5A6660; font-size:12px; margin-bottom:24px; }
            .summary-grid { display:grid; grid-template-columns:1fr 1fr; gap:16px; margin-bottom:24px; }
            .summary-box { border:1px solid #DDE1D9; border-radius:8px; padding:12px; }
            .summary-box .label { font-size:10px; text-transform:uppercase; letter-spacing:0.5px; color:#5A6660; font-weight:600; }
            .summary-box .value { font-size:16px; font-weight:700; margin-top:4px; }
            table { width:100%; border-collapse:collapse; margin-bottom:24px; }
            th { text-align:left; padding:6px 8px; font-size:10px; text-transform:uppercase; letter-spacing:0.5px; color:#5A6660; font-weight:600; border-bottom:2px solid #DDE1D9; }
            td { padding:6px 8px; border-bottom:1px solid #E5E8E1; font-size:11px; }
            .text-right { text-align:right; }
            .text-danger { color:#C53030; }
            .text-success { color:#2C6E49; }
            .footer { margin-top:32px; font-size:10px; color:#8A928C; border-top:1px solid #E5E8E1; padding-top:12px; }
            @media print { body { padding:20px; } .no-print { display:none; } }
        </style></head><body>
        <div style="display:flex;justify-content:space-between;align-items:flex-start;margin-bottom:24px">
            <div>
                <h1>Rent Statement</h1>
                <div class="meta">${fmtDateStr(startDate)} to ${fmtDateStr(endDate)}</div>
            </div>
            <button class="no-print" onclick="window.print()" style="padding:8px 20px;border:1px solid #2C6E49;border-radius:6px;background:#2C6E49;color:#fff;cursor:pointer;font-size:13px;font-weight:600">Print</button>
        </div>
        <div class="summary-grid">
            <div class="summary-box"><div class="label">Tenant</div><div class="value">${escHtml(tenantName)}</div></div>
            <div class="summary-box"><div class="label">Property / Unit</div><div class="value">${escHtml(property)} — ${escHtml(unit)}</div></div>
            <div class="summary-box"><div class="label">Monthly rent</div><div class="value">${fmtMoney(monthlyRent)}</div></div>
            <div class="summary-box"><div class="label">Tenant type</div><div class="value">${escHtml(tenantType || 'Unknown')}</div></div>
            <div class="summary-box"><div class="label">Total rent owed</div><div class="value">${fmtMoney(totalOwed)}</div></div>
            <div class="summary-box"><div class="label">Total paid</div><div class="value">${fmtMoney(totalPaid)}</div></div>
            <div class="summary-box"><div class="label">Balance</div><div class="value ${balance > 0 ? 'text-danger' : 'text-success'}">${fmtMoney(balance)}</div></div>
            <div class="summary-box"><div class="label">Days in arrears</div><div class="value ${daysInArrears > 0 ? 'text-danger' : ''}">${daysInArrears}</div></div>
        </div>
        <table>
            <thead><tr><th>Date</th><th>Description</th><th class="text-right">Debit</th><th class="text-right">Credit</th><th class="text-right">Balance</th></tr></thead>
            <tbody>${ledgerRows.map(r => `<tr><td>${r.date}</td><td>${escHtml(r.desc)}</td><td class="text-right">${r.debit}</td><td class="text-right">${r.credit}</td><td class="text-right" style="font-weight:600">${r.balance}</td></tr>`).join('')}</tbody>
        </table>
        <div class="footer">
            Generated ${new Date().toLocaleDateString('en-GB', { day:'numeric',month:'long',year:'numeric' })} at ${new Date().toLocaleTimeString('en-GB',{hour:'2-digit',minute:'2-digit'})}.
            Monthly rent: ${fmtMoney(monthlyRent)}, due on the ${dueDay}${dueDay===1?'st':dueDay===2?'nd':dueDay===3?'rd':'th'} of each month.
            Rent charges: ${rentDues.length} months totalling ${fmtMoney(totalOwed)}. Payments: ${payments.length} transactions totalling ${fmtMoney(totalPaid)}.
        </div>
        </body></html>`);
        printWin.document.close();
    }

    // ── Reassign transaction to a different tenancy (legacy modal) ──
    async function rentStmtReassignTx(txId, currentTenancyId) {
        const activeTenancies = allTenancies.filter(t => isTenantStatusActive(t));
        const tenantLookup = buildTenantLookup();
        const options = activeTenancies
            .map(t => {
                const tenant = getTenantForTenancy(t, tenantLookup);
                const name = tenant ? String(getField(tenant, F.tenantName) || '') : String(getField(t, F.tenSurname) || '—');
                const unitVal = getField(t, F.tenUnitRef);
                const unit = Array.isArray(unitVal) ? unitVal[0] : (unitVal || '');
                return { id: t.id, label: `${name} — ${unit}`.trim() };
            })
            .sort((a, b) => a.label.localeCompare(b.label));

        const overlay = document.createElement('div');
        overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.4);z-index:10000;display:flex;align-items:center;justify-content:center';
        const panel = document.createElement('div');
        panel.style.cssText = 'background:var(--bg-surface);border-radius:var(--radius-lg);padding:24px;max-width:480px;width:90%;max-height:70vh;display:flex;flex-direction:column;box-shadow:var(--shadow-lg)';
        panel.innerHTML = `
            <div style="font-weight:600;margin-bottom:12px">Reassign transaction to tenancy</div>
            <input id="rsSearchInput" type="text" placeholder="Search tenancies..." style="width:100%;padding:8px 12px;border:1px solid var(--border-default);border-radius:var(--radius-md);margin-bottom:8px;font-size:13px;box-sizing:border-box">
            <div id="rsOptionsList" style="overflow-y:auto;flex:1;border:1px solid var(--border-subtle);border-radius:var(--radius-md);max-height:300px"></div>
            <div style="margin-top:12px;display:flex;gap:8px;justify-content:flex-end">
                <button id="rsCancelBtn" style="padding:6px 16px;border:1px solid var(--border-default);border-radius:var(--radius-md);background:var(--bg-surface);cursor:pointer;font-size:13px">Cancel</button>
            </div>
        `;
        overlay.appendChild(panel);
        document.body.appendChild(overlay);

        const searchInput = panel.querySelector('#rsSearchInput');
        const optionsList = panel.querySelector('#rsOptionsList');
        const cancelBtn = panel.querySelector('#rsCancelBtn');

        function renderOptions(filter) {
            const q = (filter || '').toLowerCase();
            const filtered = q ? options.filter(o => o.label.toLowerCase().includes(q)) : options;
            optionsList.innerHTML = filtered.map(o => {
                const isCurrent = o.id === currentTenancyId;
                return `<div data-tid="${o.id}" style="padding:8px 12px;cursor:${isCurrent ? 'default' : 'pointer'};font-size:13px;border-bottom:1px solid var(--border-subtle);${isCurrent ? 'background:var(--accent-soft);color:var(--text-muted)' : ''}" ${isCurrent ? '' : 'class="rs-option"'}>${escHtml(o.label)}${isCurrent ? ' <span style="font-size:11px">(current)</span>' : ''}</div>`;
            }).join('');
        }
        renderOptions('');
        searchInput.focus();
        searchInput.addEventListener('input', () => renderOptions(searchInput.value));

        overlay.addEventListener('click', (e) => {
            if (e.target === overlay) { overlay.remove(); return; }
        });
        cancelBtn.addEventListener('click', () => overlay.remove());

        optionsList.addEventListener('click', async (e) => {
            const opt = e.target.closest('[data-tid]');
            if (!opt || !opt.classList.contains('rs-option')) return;
            const newTenancyId = opt.dataset.tid;
            if (newTenancyId === currentTenancyId) return;

            opt.style.background = 'var(--accent-soft)';
            opt.textContent = 'Reassigning...';

            try {
                const fields = {};
                fields[F.txTenancy] = [newTenancyId];
                const res = await fetch(`https://api.airtable.com/v0/${BASE_ID}/${TABLES.transactions}/${txId}?returnFieldsByFieldId=true`, {
                    method: 'PATCH',
                    headers: { 'Authorization': `Bearer ${PAT}`, 'Content-Type': 'application/json' },
                    body: JSON.stringify({ fields, typecast: true }),
                });
                if (!res.ok) throw new Error('PATCH failed: HTTP ' + res.status);

                const localTx = allTransactions.find(t => t.id === txId);
                if (localTx) localTx.fields[F.txTenancy] = [{ id: newTenancyId }];

                overlay.remove();
                if (typeof showToast === 'function') showToast('Transaction reassigned', { type: 'success' });
                renderArrearsSection('arrearsPipelineContainer');
            } catch (err) {
                opt.textContent = 'Failed — try again';
                opt.style.background = 'var(--danger-bg)';
                if (typeof showToast === 'function') showToast('Reassign failed: ' + err.message, { type: 'error' });
            }
        });

        optionsList.addEventListener('mouseover', (e) => {
            const opt = e.target.closest('.rs-option');
            if (opt) opt.style.background = 'var(--bg-surface-2)';
        });
        optionsList.addEventListener('mouseout', (e) => {
            const opt = e.target.closest('.rs-option');
            if (opt) opt.style.background = '';
        });
    }
    window.rentStmtReassignTx = rentStmtReassignTx;

    // ── Expose to other modules ──
    window.runArrearsEngine = runArrearsEngine;
    window.loadArrearsRecords = async function() {}; // no-op stub
    window.getTenantTypeForTenancy = getTenantTypeForTenancy;
    window.renderArrearsSection = renderArrearsSection;
    window.isCurrentlyInArrears = isCurrentlyInArrears;
    window.explainCFV = explainCFV;
    window.txLinkedToTenancy = txLinkedToTenancy;
    window.computeRentStatement = computeRentStatement;
    window.nilStatementDates = nilStatementDates;
    window.nilCoversCurrentCycle = nilCoversCurrentCycle;
    window.loadNilStatements = loadNilStatements;
    window.nilStatementsNotCheckedHtml = nilStatementsNotCheckedHtml;
