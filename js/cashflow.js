// ══════════════════════════════════════════
// CASH FLOW — Forecast, Projections, Balance Calculator, UC Checks, What-If
// ══════════════════════════════════════════

    // ── Cash Flow Forecast ──
    function buildCashFlow(today, openingBalance, incomeTenancies, activeCostsList, allTenancies, transactions, monthlyIncome, tenancyIsUC, creditCards) {
        const days = [];
        const dayMap = {};
        const todayKey = dateKey(today);

        // ── Reconciliation ──
        // Window: reconciled transactions from today-3 to today matched against
        // projected items from today to today+3. Payments may arrive early or late.
        //
        // MATCHING STRATEGY (multi-factor, keyword-first):
        // 1. PRIMARY: keyword matching — extract keywords from tx vendor/description
        //    and compare against the projected item's label (tenant name, unit ref, cost name).
        //    If 2+ keywords match, it's a strong match regardless of amount difference.
        // 2. SECONDARY: amount matching within £0.05 tolerance (exact match for costs)
        // 3. COMBINED: 1 keyword match + amount within 30% = match (handles letting agent deductions)
        //
        // Each reconciled tx is consumed on match — can only cancel one projected item.

        // Look back 5 days for reconciled transactions — catches payments that
        // arrived a few days early without pulling in last month's payments
        const reconDateKeys = [];
        for (let i = 0; i <= 5; i++) {
            const d = new Date(today);
            d.setDate(d.getDate() - i);
            reconDateKeys.push(dateKey(d));
        }
        // Clear projected items up to 5 days ahead — matches early payments
        // against their upcoming due date without reaching too far forward
        const reconForecastKeys = [];
        for (let i = 0; i <= 5; i++) {
            const d = new Date(today);
            d.setDate(d.getDate() + i);
            reconForecastKeys.push(dateKey(d));
        }

        const recentReconciled = (transactions || []).filter(r =>
            getField(r, F.txReconciled) && reconDateKeys.includes(getField(r, F.txDate))
        );

        // Extract searchable text from a transaction
        function txSearchText(r) {
            const vendor = String(getField(r, F.txVendor) || '').toLowerCase();
            const desc = String(getField(r, F.txDescription) || '').toLowerCase();
            return `${vendor} ${desc}`;
        }

        // Extract keywords from a label (e.g. "Smith – Unit 6, Duckworth Building")
        // Returns words of 3+ chars, lowercased, excluding common stop words.
        // Dedupes: labels like "Collins – COLLINS – UNIT 1 – 82 DEVON STREET" (surname + ref where
        // ref starts with surname) would otherwise emit "collins" twice, which inflated
        // keywordMatchCount and mis-triggered the "2+ keyword = strong match" clearing rule —
        // e.g. a Collins-Eleventh-Street payment would clear a Collins-Devon-Street forecast
        // because "collins" appearing in the tx description counted for both label tokens.
        const STOP_WORDS = new Set(['the','and','for','unit','from','with','payment','rent','rental','income','cost','ltd','limited']);
        function extractKeywords(label) {
            const words = label.toLowerCase()
                .replace(/[^a-z0-9\s]/g, ' ')
                .split(/\s+/)
                .filter(w => w.length >= 3 && !STOP_WORDS.has(w));
            return [...new Set(words)];
        }

        // Count how many keywords from a label appear in the transaction text
        function keywordMatchCount(txText, labelKeywords) {
            return labelKeywords.filter(kw => txText.includes(kw)).length;
        }

        // Sub-categories to EXCLUDE from outflow matching (internal movements, not cost payments)
        const EXCLUDED_OUTFLOW_SUBCATS = new Set([
            'recY5XDZspRDNjZOO',  // Transfer
            REC.subRentalInc,      // Rental Income (shouldn't be in outflows anyway)
        ]);

        // Build reconciled pools with full transaction data for keyword matching
        const reconciledInflows = [];  // income transactions
        const reconciledOutflows = []; // expense transactions

        recentReconciled.forEach(r => {
            const sc = getField(r, F.txSubCategory);
            const scIds = Array.isArray(sc) ? sc.map(s => typeof s === 'object' ? s.id : s) : [];
            const isIncome = scIds.includes(REC.subRentalInc);
            const isExcludedOutflow = scIds.some(id => EXCLUDED_OUTFLOW_SUBCATS.has(id));
            const reportAmt = Math.abs(Number(getField(r, F.txReportAmount)) || 0);
            const rawAmt = Math.abs(Number(getField(r, F.txAmount)) || 0);
            if (reportAmt <= 0 && rawAmt <= 0) return;
            const searchText = txSearchText(r);

            // Pull the tx's explicit Tenancy link(s) so we can prefer definitive matches over
            // keyword heuristics. Field returns [{id,name},...] or [] — normalise to an array of IDs.
            const linkedTen = getField(r, F.txTenancy);
            const tenancyIds = Array.isArray(linkedTen)
                ? linkedTen.map(x => (x && typeof x === 'object') ? x.id : x).filter(Boolean)
                : (linkedTen ? [(typeof linkedTen === 'object') ? linkedTen.id : linkedTen] : []);

            if (isIncome) {
                // Handle split transactions (e.g. Serco bulk payment)
                const count = rawAmt > reportAmt + 0.01 ? Math.round(rawAmt / reportAmt) : 1;
                for (let i = 0; i < count; i++) {
                    reconciledInflows.push({ amount: reportAmt, searchText, tenancyIds, used: false });
                }
            } else if (!isExcludedOutflow) {
                // Only include in outflow pool if NOT a Transfer or other excluded category
                const amt = reportAmt > 0 ? reportAmt : rawAmt;
                const txSubCatIds = getField(r, F.txSubCategory);
                const subCatSet = new Set(Array.isArray(txSubCatIds) ? txSubCatIds : []);
                const linkedCost = getField(r, F.txCost);
                const costIds = Array.isArray(linkedCost)
                    ? linkedCost.map(x => (x && typeof x === 'object') ? x.id : x).filter(Boolean)
                    : (linkedCost ? [(typeof linkedCost === 'object') ? linkedCost.id : linkedCost] : []);
                reconciledOutflows.push({ amount: amt, searchText, subCats: subCatSet, costIds, used: false });
            }
            // Excluded outflows (Transfers etc.) are silently dropped — they're internal movements
        });

        // Multi-factor match: does any unused reconciled inflow match this projected item?
        //
        // Priority 1 — EXPLICIT link on the reconciled transaction. If the tx's Tenancy linked
        // field contains this tenancy, that's definitive: stop looking. Also, any tx whose link
        // points to a DIFFERENT tenancy is never allowed to clear this forecast (it belongs
        // elsewhere) — this stops Lettings-Unit-5's paid rent silently clearing Unit-6's forecast
        // when a letting agent uses one bank reference for a multi-unit building.
        //
        // Priority 2 — KEYWORD match between tenancy label and tx vendor/description. Every path
        // requires at least 1 keyword overlap: amount alone is NOT enough. Many tenancies share
        // the same rent figure (e.g. £897.52) and silently clearing a forecast by amount hid the
        // Mayes tenancy forecast in Apr 2026 when unrelated Pinder / Murcutt payments came in.
        function isInflowAlreadyCleared(amount, label, forecastTenancyId) {
            // Priority 1: explicit tenancy link
            if (forecastTenancyId) {
                for (let i = 0; i < reconciledInflows.length; i++) {
                    if (reconciledInflows[i].used) continue;
                    if ((reconciledInflows[i].tenancyIds || []).includes(forecastTenancyId)) {
                        reconciledInflows[i].used = true;
                        return true;
                    }
                }
            }

            // Priority 2: keyword + amount heuristic (for txs without a link, or where the link
            // points to this tenancy but P1 didn't find it for some reason).
            const keywords = extractKeywords(label);
            let bestIdx = -1;
            let bestScore = 0;

            for (let i = 0; i < reconciledInflows.length; i++) {
                if (reconciledInflows[i].used) continue;
                const tx = reconciledInflows[i];
                // Skip txs whose Tenancy link points to a DIFFERENT tenancy — they genuinely
                // belong elsewhere and must not be allowed to cross-clear.
                if (forecastTenancyId && (tx.tenancyIds || []).length > 0 && !tx.tenancyIds.includes(forecastTenancyId)) continue;
                const kwCount = keywordMatchCount(tx.searchText, keywords);
                const amtClose = Math.abs(tx.amount - amount) < 0.05;
                const amtWithin30 = amount > 0 && Math.abs(tx.amount - amount) / amount < 0.30;

                // Strong match: 2+ keyword matches (e.g. surname + building name)
                if (kwCount >= 2) {
                    bestIdx = i;
                    break;
                }
                // Solid match: 1 keyword + exact amount (within 5p)
                if (kwCount >= 1 && amtClose && 2.5 > bestScore) {
                    bestIdx = i;
                    bestScore = 2.5;
                }
                // Acceptable match: 1 keyword + amount within 30% (handles letting agent deductions)
                if (kwCount >= 1 && amtWithin30 && kwCount + 1 > bestScore) {
                    bestIdx = i;
                    bestScore = kwCount + 1;
                }
                // No amount-only fallback — a matching amount alone is not evidence the same tenant paid.
            }
            if (bestIdx >= 0) { reconciledInflows[bestIdx].used = true; return true; }
            return false;
        }

        // Outflows: keyword + amount + sub-category matching
        // Three checks must align: (1) keyword match, (2) amount proximity, (3) sub-category match.
        // If both the cost and transaction have sub-category data, they MUST overlap.
        // This prevents false matches (e.g. Tesla software subscription ≠ Tesla vehicle charge).
        function isOutflowAlreadyCleared(amount, label, costSubCatIds, forecastCostId) {
            // Priority 1: explicit cost link on the transaction
            if (forecastCostId) {
                for (let i = 0; i < reconciledOutflows.length; i++) {
                    if (reconciledOutflows[i].used) continue;
                    if ((reconciledOutflows[i].costIds || []).includes(forecastCostId)) {
                        reconciledOutflows[i].used = true;
                        return true;
                    }
                }
            }

            // Priority 2: keyword + amount + sub-category heuristic (only for txs without a cost link)
            const keywords = extractKeywords(label);
            const costSubCats = new Set(Array.isArray(costSubCatIds) ? costSubCatIds : []);
            let bestIdx = -1;

            for (let i = 0; i < reconciledOutflows.length; i++) {
                if (reconciledOutflows[i].used) continue;
                const tx = reconciledOutflows[i];
                // Skip txs that are explicitly linked to a different cost
                if ((tx.costIds || []).length > 0 && forecastCostId && !tx.costIds.includes(forecastCostId)) continue;
                const kwCount = keywordMatchCount(tx.searchText, keywords);
                const tolerance = Math.max(amount * 0.33, 1.00);
                const amtClose = Math.abs(tx.amount - amount) <= tolerance;

                let subCatOk = true;
                if (costSubCats.size > 0 && tx.subCats.size > 0) {
                    subCatOk = [...costSubCats].some(id => tx.subCats.has(id));
                }

                if (kwCount >= 1 && amtClose && subCatOk) {
                    bestIdx = i;
                    break;
                }
            }
            if (bestIdx >= 0) { reconciledOutflows[bestIdx].used = true; return true; }
            return false;
        }

        function isInReconWindow(dk) {
            return reconForecastKeys.includes(dk);
        }

        // Build tenancy → last account alias and cost → last account alias maps
        // from transaction history so each forecast item shows which bank account
        // the last real payment came through.
        const tenancyLastAccount = {};
        const costLastAccount = {};
        const sortedTxByDate = [...(transactions || [])].sort((a, b) => {
            const da = getField(a, F.txDate) || '';
            const db = getField(b, F.txDate) || '';
            return db.localeCompare(da);
        });
        sortedTxByDate.forEach(r => {
            const alias = getField(r, F.txAccountAlias);
            if (!alias) return;
            const aliasStr = Array.isArray(alias) ? String(alias[0] || '') : String(alias);
            if (!aliasStr) return;

            const ten = getField(r, F.txTenancy);
            if (ten) {
                const tenIds = Array.isArray(ten) ? ten.map(t => (t && typeof t === 'object') ? t.id : t).filter(Boolean) : [];
                tenIds.forEach(tid => { if (!tenancyLastAccount[tid]) tenancyLastAccount[tid] = aliasStr; });
            }

            const cost = getField(r, F.txCost);
            if (cost) {
                const costIds = Array.isArray(cost) ? cost.map(c => (c && typeof c === 'object') ? c.id : c).filter(Boolean) : [];
                costIds.forEach(cid => { if (!costLastAccount[cid]) costLastAccount[cid] = aliasStr; });
            }
        });

        // Build 31 days using LOCAL date parts to avoid DST duplicates
        for (let i = 0; i < 31; i++) {
            const d = new Date(today);
            d.setDate(d.getDate() + i);
            const key = dateKey(d);
            if (!dayMap[key]) {
                dayMap[key] = { date: new Date(d), inflows: [], outflows: [] };
                days.push(key);
            }
        }

        // Project income from tenancies — only active-status tenancies (belt-and-suspenders guard)
        incomeTenancies.forEach(r => {
            // Guard: skip if tenancy/tenant status is not explicitly active
            if (!isTenancyIncome(getField(r, F.tenPayStatus)) || !isTenantStatusActive(r)) return;
            const rent = Number(getField(r, F.tenRent)) || 0;
            if (rent <= 0) return;
            const dueDay = getNumVal(r, F.tenDueDay, 1);
            const freq = getField(r, F.tenPayFreq) || 'Monthly';
            const surname = String(getField(r, F.tenSurname) || 'Unknown');
            const ref = String(getField(r, F.tenRef) || '');
            const label = `${surname} – ${ref}`;
            // Extract linked tenant and rental unit IDs for UC task creation
            const linkedTenant = getField(r, F.tenLinkedTenant);
            const tenantId = Array.isArray(linkedTenant) ? (typeof linkedTenant[0] === 'string' ? linkedTenant[0] : linkedTenant[0]?.id) : null;
            const linkedUnit = getField(r, F.tenUnit);
            const unitId = Array.isArray(linkedUnit) ? (typeof linkedUnit[0] === 'string' ? linkedUnit[0] : linkedUnit[0]?.id) : null;

            projectDates(today, dueDay, freq, getField(r, F.tenDueDay), null).forEach(dk => {
                if (dayMap[dk]) {
                    const cleared = isInReconWindow(dk) && isInflowAlreadyCleared(rent, label, r.id);
                    const isUC = tenancyIsUC[r.id] || false;
                    dayMap[dk].inflows.push({ name: label, amount: rent, isUC, tenancyId: r.id, tenantId, unitId, dueDate: dk, account: tenancyLastAccount[r.id] || '', cleared });
                }
            });
        });

        // CFV Actioned tenancies — also include
        const cfvActTenancies = allTenancies.filter(r => getPaymentStatusName(getField(r, F.tenPayStatus)) === 'CFV Actioned');
        cfvActTenancies.forEach(r => {
            // Already included in incomeTenancies if filter is correct
        });

        // Project costs
        // "Expected Cost" in Airtable is stored as a MONTHLY-equivalent for every
        // cost, regardless of its billing Frequency (same convention as tenancy
        // "Expected Monthly Rent"). The forecast must convert that monthly figure
        // into the REAL cash that leaves per occurrence, or non-monthly costs are
        // grossly mis-billed (a Daily cost billed at its full monthly amount every
        // day injected ~£21k of phantom outflow).
        //   - sub-monthly (daily/weekly/fortnightly/4-weekly) + monthly: convert to
        //     the per-occurrence slice and distribute across the window.
        //   - quarterly/annual: show the REAL lump (monthly x 3 / x 12) on its true
        //     due date, derived from the last reconciled payment + the frequency
        //     interval (a reliable, self-correcting fact — the stored annual date
        //     fields are monthly-aligned/stale and can't be trusted). The lump only
        //     appears if that date falls inside the 31-day window. Costs with no
        //     payment history fall back to a smoothed monthly figure.
        activeCostsList.forEach(r => {
            const expectedMonthly = Number(getField(r, F.costExpected)) || 0;
            if (expectedMonthly <= 0) return;
            const dueDay = getNumVal(r, F.costDueDay, 1);
            const freq = getField(r, F.costFrequency) || 'Monthly';
            const fLower = String(freq).toLowerCase();
            const name = String(getField(r, F.costName) || 'Unknown cost');
            const costSubCatIds = getField(r, F.costSubCategory); // linked sub-category record IDs

            const pushOutflow = (dk, amount) => {
                if (!dayMap[dk]) return;
                const cleared = isInReconWindow(dk) && isOutflowAlreadyCleared(amount, name, costSubCatIds, r.id);
                dayMap[dk].outflows.push({ name, amount, account: costLastAccount[r.id] || '', cleared });
            };

            const isLump = fLower === 'quarterly' || fLower === 'annually' || fLower === 'annual';
            if (isLump) {
                const monthsStep = fLower === 'quarterly' ? 3 : 12;
                const lumpAmount = expectedMonthly * monthsStep; // monthly-equiv x months in the cycle
                const nextDue = nextDueFromLastPayment(getField(r, F.costLastReconDate), monthsStep, today);
                if (nextDue) {
                    // Lands in dayMap only if within the 31-day window — else £0 this cycle.
                    pushOutflow(dateKey(nextDue), lumpAmount);
                } else {
                    // No payment history to anchor the lump — smooth to the monthly figure.
                    projectDates(today, dueDay, 'Monthly', null, null).forEach(dk => pushOutflow(dk, expectedMonthly));
                }
                return;
            }

            const amount = costPerOccurrence(expectedMonthly, freq);
            const dueDateNext = getField(r, F.costDueDateNext);
            projectDates(today, dueDay, freq, null, dueDateNext).forEach(dk => pushOutflow(dk, amount));
        });

        // Calculate running balance + worst-case line (deducting variable cost reserves daily)
        let balance = openingBalance;
        const chartLabels = [];
        const chartData = [];
        const chartDataWorstCase = [];
        let totalIn = 0, totalOut = 0, clearedIn = 0, clearedOut = 0, clearedInCount = 0, clearedOutCount = 0;
        let lowestBal = openingBalance;
        let lowestDay = '';
        const rows = [];

        // Wages that are already a cost in Costs (ReKpis.labourInCosts, finding 20261201-agent-dispatch-1517).
        // Every wages budget on this page comes down by them: the worst-case line, the what-if line, the
        // held-back budget and the weekly costs box.
        const waLabourIds = [REC.subOpexLabour, REC.subCOGSLabour];
        const waCostList = waCostRows(activeCostsList);
        const waLabour = ReKpis.labourInCosts({ costs: waCostList, labourIds: waLabourIds });

        // Daily variable cost reserve: the property variable budget (config.js), less wages already in Costs, / 31
        const dailyVarCostReserve = ReKpis.variableBudgetLeft(RE_VARIABLE_BUDGET_GBP, WAGES_TARGET_GBP, waLabour.monthly) / 31;

        days.forEach((key, idx) => {
            const day = dayMap[key];
            const dayIn = day.inflows.reduce((s, i) => s + (i.cleared ? 0 : i.amount), 0);
            const dayOut = day.outflows.reduce((s, i) => s + (i.cleared ? 0 : i.amount), 0);
            const net = dayIn - dayOut;
            const opening = balance;
            const closing = balance + net;
            balance = closing;
            totalIn += dayIn;
            totalOut += dayOut;
            day.inflows.forEach(f => { if (f.cleared) { clearedIn += f.amount; clearedInCount++; } });
            day.outflows.forEach(f => { if (f.cleared) { clearedOut += f.amount; clearedOutCount++; } });

            if (closing < lowestBal) {
                lowestBal = closing;
                lowestDay = dayName(day.date);
            }

            chartLabels.push(dayName(day.date));
            chartData.push(closing);
            // Worst case: deduct cumulative variable cost reserve
            chartDataWorstCase.push(closing - dailyVarCostReserve * (idx + 1));
            rows.push({ date: day.date, key, opening, dayIn, dayOut, net, closing, inflows: day.inflows, outflows: day.outflows });
        });

        const finalBalance = balance;
        const netChange = finalBalance - openingBalance;

        // After variable costs figures (red line values)
        const totalVarCostReserve = dailyVarCostReserve * days.length;
        const finalBalanceAfterVar = finalBalance - totalVarCostReserve;
        const netChangeAfterVar = finalBalanceAfterVar - openingBalance;
        let lowestBalAfterVar = openingBalance;
        let lowestDayAfterVar = '';
        chartDataWorstCase.forEach((v, idx) => {
            if (v < lowestBalAfterVar) { lowestBalAfterVar = v; lowestDayAfterVar = chartLabels[idx]; }
        });

        // Range-based figures: low = fixed costs only (green), high = after variable reserves (red)
        const totalOutHigh = totalOut + totalVarCostReserve;
        const netChangeLow = finalBalance - openingBalance;
        const netChangeHigh = netChangeAfterVar;
        const finalBalanceLow = finalBalance;
        const finalBalanceHigh = finalBalanceAfterVar;
        const lowestBalLow = lowestBal;
        const lowestBalHigh = lowestBalAfterVar;

        // Cash flow KPI cards — range format "£X – £Y" with decimals
        const fmtRangeVal = v => fmt(Math.abs(v));
        const cfLabelStyle = 'min-height:36px;display:flex;align-items:flex-start';

        // Per-account split for the Opening Balance sub-line (same two accounts and the
        // same read as the dashboard KPI). Only show the figures when they genuinely add
        // up to the opening balance passed in — if allAccounts has not loaded, the parts
        // would both read £0.00 under a correct total, which is worse than no split.
        const cfAccounts = (typeof allAccounts !== 'undefined' && allAccounts) ? allAccounts : [];
        const cfSantBal = Number(getField(cfAccounts.find(r => r.id === REC.santander), F.accGBP)) || 0;
        const cfZempBal = Number(getField(cfAccounts.find(r => r.id === REC.tntZempler), F.accGBP)) || 0;
        const cfSplitOk = Math.abs((cfSantBal + cfZempBal) - openingBalance) < 0.01;
        const cfOpeningSub = cfSplitOk
            ? `Santander ${fmt(cfSantBal)} | TNT Zempler ${fmt(cfZempBal)}`
            : 'Santander + TNT Zempler';
        document.getElementById('cashflowKPIs').innerHTML = `
            <div class="kpi-card">
                <div class="kpi-card-label" style="${cfLabelStyle}">Opening Balance</div>
                <div class="kpi-card-value">${fmt(openingBalance)}</div>
                <div class="kpi-card-sub">${cfOpeningSub}</div>
            </div>
            <div class="kpi-card">
                <div class="kpi-card-label" style="${cfLabelStyle}">Total In</div>
                <div class="kpi-card-value text-green">${fmt(totalIn)}</div>
                <div class="kpi-card-sub">Projected inflows over 31 days</div>
            </div>
            <div class="kpi-card">
                <div class="kpi-card-label" style="${cfLabelStyle}">Total Out (Range)</div>
                <div class="kpi-card-value text-red">£${Math.floor(Math.abs(totalOut)).toLocaleString('en-GB')} <span style="color:var(--text-muted);font-size:20px;margin:0 4px">–</span> £${Math.floor(Math.abs(totalOutHigh)).toLocaleString('en-GB')}</div>
                <div class="kpi-card-sub">Fixed costs - incl. operational budgets</div>
            </div>
            <div class="kpi-card">
                <div class="kpi-card-label" style="${cfLabelStyle}">Net Change (Range)</div>
                <div class="kpi-card-value"><span class="${netChangeLow >= 0 ? 'text-green' : 'text-red'}">£${Math.floor(Math.abs(netChangeLow)).toLocaleString('en-GB')}</span> <span style="color:var(--text-muted);font-size:20px;margin:0 4px">–</span> <span class="${netChangeHigh >= 0 ? 'text-green' : 'text-red'}">£${Math.floor(Math.abs(netChangeHigh)).toLocaleString('en-GB')}</span></div>
                <div class="kpi-card-sub">Best case - worst case</div>
            </div>
        `;
        // Post-withdrawal KPI cards (Final Balance, Lowest Balance) rendered after waProjected is built

        // ── Withdrawal Schedule (integrated into forecast) ──
        const waSettings = getWASettings();
        const waState = getWAState();

        const userBal = waState && waState.userEditedBal && waState.openingBal
            ? parseFloat(waState.openingBal) : null;
        const effectiveOpening = userBal !== null ? userBal : openingBalance;

        const DAY_NAMES_SHORT = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];
        const defaultCommitments = waDefaultCommitments();
        const commitments = Array.isArray(waSettings.commitments) && waSettings.commitments.length > 0
            ? waSettings.commitments : defaultCommitments;
        // What Costs already pays a week in wages comes off the box's wages lines, and the rest of
        // each line still counts (finding 20261201-agent-dispatch-1517). The note under the box says
        // the numbers; a warning names any pair that looks like the same money but does not match.
        const waSplit = waApplyWagesInCosts(commitments, waLabour, waLabourIds);
        const countedCommitments = waSplit.counted;
        const waWarnings = waWagesWarnings(commitments, waCostList, waLabourIds);

        // Today's items section removed — items are already visible in the forecast table

        // Build WA projection from effective opening balance
        // Uses the single-checkbox exclusion system: unchecked items are excluded
        const cfExcl = getCFExclusions();
        const waProjected = [];
        let waRunning = effectiveOpening;
        rows.forEach((r, idx) => {
            let dayIn = 0, dayOut = 0;

            r.inflows.forEach(f => {
                if (f.cleared) return;
                const cbId = cfStableKey(r.key, 'in', f.name, f.amount);
                if (cfExcl[cbId]) return;
                dayIn += f.amount;
            });
            r.outflows.forEach(f => {
                if (f.cleared) return;
                const cbId = cfStableKey(r.key, 'out', f.name, f.amount);
                if (cfExcl[cbId]) return;
                dayOut += f.amount;
            });

            const dow = r.date.getDay();
            countedCommitments.forEach(c => { if (dow === c.day) dayOut += (c.amount || 0); });

            const waOpening = waRunning;
            waRunning += dayIn - dayOut;
            waProjected.push({ opening: waOpening, balance: waRunning, dayIn, dayOut });
        });

        // Calculate safety buffer — use the in-scope fresh data, not the
        // window._wa* globals (those are only set at the END of this function,
        // so on the first render they were empty and the buffer fell back to
        // the 3-day default, diverging from money.js which uses live data).
        const lagAnalysis = analysePaymentLag(transactions || [], incomeTenancies || []);
        const maxSingleInflow = rows.reduce((max, r) => {
            r.inflows.forEach(f => { if (!f.cleared && f.amount > max) max = f.amount; });
            return max;
        }, 0);
        const calculatedBuffer = Math.max(500, maxSingleInflow * 0.3 * lagAnalysis.bufferDays / 3);
        const calculatedRounded = Math.ceil(calculatedBuffer / 50) * 50;
        const floorOverride = waSettings.floorOverride;
        const roundedBuffer = floorOverride !== null && floorOverride !== undefined
            ? Math.ceil(floorOverride / 50) * 50
            : calculatedRounded;
        const usingCustomFloor = floorOverride !== null && floorOverride !== undefined;

        // Hold back the rest of the variable budget (Kevin, 14 Oct 2026): maintenance, compliance,
        // utilities and the non-payment allowance, spent evenly across the window. Wages are not
        // in it while the weekly costs box pays them; a box with no wages row holds them here too.
        // Without this, "safe to withdraw" counted that money as spare: £23,950 on 14 Oct 2026,
        // when £20,300 left the budget covered. Only the withdrawals shrink; the balance columns
        // still hold the money.
        // Wages already a cost are in the outflows too, so only the wages budget they leave is held back,
        // and none while the box still pays wages.
        const waWagesInBox = countedCommitments.some(c => /wages/i.test(String(c.label || '')) && (c.amount || 0) > 0);
        const waWagesHeld = waWagesInBox ? 0 : ReKpis.wagesBudgetLeft(WAGES_TARGET_GBP, waLabour.monthly);
        const waHeldBack = RE_VARIABLE_BUDGET_GBP - WAGES_TARGET_GBP + waWagesHeld;
        const waDailyHold = waProjected.length ? waHeldBack / waProjected.length : 0;
        const heldBy = n => waDailyHold * n;   // budget spent by the end of day n-1

        // Run withdrawal algorithm
        const waWithdrawals = [];
        let waLastIdx = -1;
        const WA_MIN_GAP = 3;
        for (let i = 0; i < waProjected.length; i++) {
            if (i - waLastIdx < WA_MIN_GAP && waLastIdx >= 0) continue;
            const day = waProjected[i];
            const availNow = day.opening - heldBy(i) - roundedBuffer;
            if (availNow < 50) continue;
            // Cap by the LOWER of this day's opening and its own closing balance
            // (opening minus today's outflows). On every day but the last, the
            // closing is caught by the next day's opening in the look-ahead below;
            // on the final window day there is no next day, so without this the
            // withdrawal would ignore that day's costs and push the balance
            // negative. min() keeps day i's own outflows inside the safety buffer.
            let minFuture = Math.min(day.opening - heldBy(i), day.balance - heldBy(i + 1)) - roundedBuffer;
            for (let j = i + 1; j < waProjected.length; j++) {
                const lowest = Math.min(waProjected[j].opening - heldBy(j), waProjected[j].balance - heldBy(j + 1));
                const futAvail = lowest - roundedBuffer;
                if (futAvail < minFuture) minFuture = futAvail;
            }
            if (minFuture < 50) continue;
            const amt = Math.floor(minFuture / 50) * 50;
            if (amt < 50) continue;
            // balAfter = the day's real CLOSING balance once this withdrawal is taken
            // (opening + that day's inflows - outflows - withdrawal), so the green
            // withdrawal-window bar marries with the Closing column. day.balance here
            // is the pre-withdrawal closing (the subtraction loop below applies amt),
            // so closing = day.balance - amt. Using day.opening - amt was wrong: it
            // ignored the day's own costs.
            waWithdrawals.push({ idx: i, key: rows[i].key, date: rows[i].date, amount: amt, balBefore: day.opening, balAfter: day.balance - amt });
            for (let j = i; j < waProjected.length; j++) {
                waProjected[j].balance -= amt;
                if (j > i) waProjected[j].opening -= amt;
            }
            waLastIdx = i;
        }
        const waByKey = {};
        waWithdrawals.forEach(w => { waByKey[w.key] = w; });
        const waTotalAvailable = waWithdrawals.reduce((s, w) => s + w.amount, 0);

        // Post-withdrawal KPI cards (Final Balance, Lowest Balance, Net Change from waProjected)
        const waFinalBalance = waProjected.length > 0 ? waProjected[waProjected.length - 1].balance : finalBalance;
        let waLowestBal = Infinity, waLowestIdx = 0;
        waProjected.forEach((d, i) => { if (d.balance < waLowestBal) { waLowestBal = d.balance; waLowestIdx = i; } });
        if (!isFinite(waLowestBal)) waLowestBal = 0;
        const waLowestDay = rows[waLowestIdx] ? dayName(rows[waLowestIdx].date) : '';
        const kpisEl = document.getElementById('cashflowKPIs');
        kpisEl.innerHTML += `
            <div class="kpi-card">
                <div class="kpi-card-label" style="${cfLabelStyle}">Final Balance</div>
                <div class="kpi-card-value ${waFinalBalance >= 0 ? 'text-green' : 'text-red'}">${fmtAccounting(waFinalBalance)}</div>
                <div class="kpi-card-sub">Post-withdrawal day 31${waTotalAvailable > 0 ? `, with the ${fmt(waHeldBack)} budget held back still in it` : ''}</div>
            </div>
            <div class="kpi-card">
                <div class="kpi-card-label" style="${cfLabelStyle}">Lowest Balance</div>
                <div class="kpi-card-value ${waLowestBal >= 0 ? 'text-green' : 'text-red'}">${fmtAccounting(waLowestBal)}</div>
                <div class="kpi-card-sub">Post-withdrawal lowest, before the held-back budget is spent</div>
            </div>
        `;

        // Render WA controls below chart, above table
        const waControlsEl = document.getElementById('cfWaControls');
        if (waControlsEl) {
            const balanceWarning = userBal !== null && Math.abs(effectiveOpening - openingBalance) > 200;

            const floorVal = usingCustomFloor ? floorOverride : calculatedRounded;
            const floorEdited = usingCustomFloor ? ' data-user-edited="1"' : '';

            const scOptions = (typeof allSubCategories !== 'undefined' ? allSubCategories : []).map(sc => {
                const name = getField(sc, 'fldO4BTJhFv5EsN6i');
                const label = typeof name === 'string' ? name : (name && name.name ? name.name : '');
                return { id: sc.id, label };
            }).filter(o => o.label).sort((a, b) => a.label.localeCompare(b.label));

            const costRowsHtml = commitments.map((c, idx) => {
                const dayOpts = [0,1,2,3,4,5,6].map(d => {
                    const sel = d === c.day ? ' selected' : '';
                    return `<option value="${d}"${sel}>${DAY_NAMES_SHORT[d]}</option>`;
                }).join('');
                const scOpts = '<option value="">-- Category --</option>' + scOptions.map(o => {
                    const sel = c.subCategoryId === o.id ? ' selected' : '';
                    return `<option value="${o.id}"${sel}>${escHtml(o.label)}</option>`;
                }).join('');
                return `<div style="display:flex;align-items:center;gap:8px;margin-bottom:4px;flex-wrap:wrap" data-cost-row="${idx}">
                    <input type="text" value="${escHtml(c.label || '')}" placeholder="Label"
                        style="width:120px;padding:4px 8px;border:1px solid var(--border-default);border-radius:var(--radius-sm);font-size:var(--fs-sm);background:var(--bg-surface)"
                        data-cost-field="label" onchange="saveWeeklyCosts()">
                    <select data-cost-field="subCategoryId" onchange="saveWeeklyCosts()"
                        style="max-width:160px;padding:4px 8px;border:1px solid var(--border-default);border-radius:var(--radius-sm);font-size:var(--fs-sm);background:var(--bg-surface)">
                        ${scOpts}
                    </select>
                    <input type="number" value="${c.amount || 0}" step="10" min="0"
                        style="width:80px;padding:4px 8px;border:1px solid var(--border-default);border-radius:var(--radius-sm);font-size:var(--fs-sm);background:var(--bg-surface)"
                        data-cost-field="amount" onchange="saveWeeklyCosts()">
                    <select data-cost-field="day" onchange="saveWeeklyCosts()"
                        style="padding:4px 8px;border:1px solid var(--border-default);border-radius:var(--radius-sm);font-size:var(--fs-sm);background:var(--bg-surface)">
                        ${dayOpts}
                    </select>
                    <button onclick="removeWeeklyCost(${idx})" style="background:none;border:none;cursor:pointer;color:var(--danger);font-size:16px;padding:2px 6px" title="Remove">✕</button>
                </div>`;
            }).join('');

            waControlsEl.innerHTML = `
                <div style="background:var(--bg-surface);border:1px solid var(--border-subtle);border-radius:var(--radius-md);padding:16px;margin:16px 0">
                    <div style="display:flex;align-items:center;gap:12px;margin-bottom:8px;flex-wrap:wrap">
                        <label style="font-weight:var(--fw-medium);white-space:nowrap">Opening balance:</label>
                        <input type="number" id="waOpeningBal" value="${effectiveOpening.toFixed(2)}"
                            step="0.01"
                            style="width:140px;padding:6px 10px;border:1px solid var(--border-default);border-radius:var(--radius-md);font-size:var(--fs-sm);background:var(--bg-surface)"
                            onchange="this.dataset.userEdited='1';waRecalc()"
                            ${userBal !== null ? 'data-user-edited="1"' : ''}>
                        <button onclick="waResetBalance()" style="font-size:var(--fs-xs);color:var(--accent);background:none;border:none;cursor:pointer;text-decoration:underline;white-space:nowrap">Reset</button>
                        <span style="color:var(--text-muted);font-size:var(--fs-xs)">Your actual bank balance right now</span>
                        ${waTotalAvailable > 0 ? `<span style="margin-left:auto;font-weight:var(--fw-semibold);color:var(--success)">Safe to withdraw (31-day cycle): ${fmt(waTotalAvailable)}</span>` : '<span style="margin-left:auto;color:var(--text-muted);font-size:var(--fs-sm)">No safe withdrawal windows</span>'}
                    </div>
                    <div id="waHeldBackNote" style="margin-bottom:8px;font-size:var(--fs-xs);color:var(--text-secondary)">Holds back ${fmt(waHeldBack)} for ${waWagesInBox ? 'maintenance, compliance, utilities and the non-payment allowance. Wages are in the weekly costs below.' : waLabour.monthly > 0 ? `maintenance, compliance, utilities and the non-payment allowance${waWagesHeld > 0 ? `, and ${fmt(waWagesHeld)} of wages Costs does not pay` : ''}. Costs pays ${fmt(waLabour.perWeek)} a week of wages.` : 'wages, maintenance, compliance, utilities and the non-payment allowance. No wages row is in the weekly costs below.'}</div>

                    ${balanceWarning ? `<div style="padding:8px 12px;background:var(--warning-bg);border-radius:var(--radius-sm);margin-bottom:8px;font-size:var(--fs-xs);color:var(--text-primary)">
                        <strong>Balance mismatch:</strong> Entered balance (${fmt(effectiveOpening)}) differs from dashboard (${fmt(openingBalance)}) by ${fmt(Math.abs(effectiveOpening - openingBalance))}.
                    </div>` : ''}

                    <div style="display:flex;align-items:center;gap:12px;margin-bottom:10px;font-size:var(--fs-sm);color:var(--text-secondary)">
                        <span>Safety floor:</span>
                        <input type="number" id="waFloorOverride" value="${floorVal}"
                            step="50" min="0"
                            style="width:90px;padding:4px 8px;border:1px solid var(--border-default);border-radius:var(--radius-sm);font-size:var(--fs-sm);background:var(--bg-surface)"
                            onchange="this.dataset.userEdited='1';waRecalc()"${floorEdited}>
                        ${usingCustomFloor ? '<button onclick="waResetFloor()" style="font-size:var(--fs-xs);color:var(--accent);background:none;border:none;cursor:pointer;text-decoration:underline">Reset</button>' : ''}
                    </div>

                    <div style="font-size:var(--fs-sm);color:var(--text-secondary)">
                        <div style="font-weight:var(--fw-medium);margin-bottom:6px">Weekly costs:</div>
                        <div id="weeklyCostRows">${costRowsHtml}</div>
                        ${waSplit.covered > 0 ? `<div class="wa-wages-covered" style="margin:4px 0;padding:6px 10px;background:var(--info-bg);border-radius:var(--radius-sm);font-size:var(--fs-xs);color:var(--text-primary)">Wages: box ${fmt(waSplit.boxWages)}, Costs pays ${fmt(waSplit.perWeek)} a week (${waSplit.costs.map(c => escHtml(c.name || 'Unnamed cost')).join(', ')}), ${fmt(waSplit.stillCounted)} still counted.</div>` : ''}
                        ${waWarnings.map(w => `<div class="wa-wages-warning" style="margin:4px 0;padding:6px 10px;background:var(--warning-bg);border-radius:var(--radius-sm);font-size:var(--fs-xs);color:var(--text-primary)">${escHtml(w)}</div>`).join('')}
                        <button onclick="addWeeklyCost()" style="font-size:var(--fs-xs);color:var(--accent);background:none;border:none;cursor:pointer;padding:4px 0">+ Add</button>
                    </div>
                </div>
            `;
        }

        // Table
        const tbody = document.getElementById('cashflowBody');
        tbody.innerHTML = rows.map((r, i) => {
            const wknd = isWeekend(r.date) ? ' weekend' : '';
            const w = waByKey[r.key];

            const acctTag = (acct) => acct
                ? `<span class="od-text-muted-sm" style="background:var(--bg-subtle);padding:1px 6px;border-radius:3px;margin-left:6px;white-space:nowrap;color:var(--text-secondary)">${escHtml(acct)}</span>`
                : '';

            const reconBadge = '<span style="background:var(--bg-subtle);color:var(--text-muted);padding:1px 6px;border-radius:3px;margin-left:6px;font-size:0.75rem">Reconciled</span>';
            const inflowsHtml = r.inflows.length > 0
                ? r.inflows.map((f, fi) => {
                    if (f.cleared) {
                        return `<div class="cashflow-detail-item in" style="opacity:0.5"><span class="cashflow-detail-item-name" style="flex:1;color:var(--text-muted)">${escHtml(f.name)}${reconBadge}${acctTag(f.account)}</span><span class="cashflow-detail-item-value" style="text-decoration:line-through;color:var(--text-muted)">+${fmt(f.amount)}</span></div>`;
                    }
                    const cbId = cfStableKey(r.key, 'in', f.name, f.amount);
                    const checked = !isCFExcluded(cbId) ? 'checked' : '';
                    const excluded = !checked;
                    return `<div class="cashflow-detail-item in" style="${excluded ? 'opacity:0.5' : ''}"><label style="display:flex;align-items:center;gap:6px;cursor:pointer;flex:1"><input type="checkbox" data-cf-key="${cbId}" data-row="${i}" data-fi="${fi}" data-dir="in" ${checked} onchange="toggleCFExclusion(this.dataset.cfKey)"><span class="cashflow-detail-item-name" style="flex:1;${excluded ? 'text-decoration:line-through;color:var(--text-muted)' : ''}">${escHtml(f.name)}${acctTag(f.account)}</span></label><span class="cashflow-detail-item-value" style="${excluded ? 'text-decoration:line-through;color:var(--text-muted)' : ''}">+${fmt(f.amount)}</span></div>`;
                }).join('')
                : '<div class="cashflow-detail-item"><em>None</em></div>';
            const baseOutflowsHtml = r.outflows.length > 0
                ? r.outflows.map((f, fi) => {
                    if (f.cleared) {
                        return `<div class="cashflow-detail-item out" style="opacity:0.5"><span class="cashflow-detail-item-name" style="flex:1;color:var(--text-muted)">${escHtml(f.name)}${reconBadge}${acctTag(f.account)}</span><span class="cashflow-detail-item-value" style="text-decoration:line-through;color:var(--text-muted)">-${fmt(f.amount)}</span></div>`;
                    }
                    const cbId = cfStableKey(r.key, 'out', f.name, f.amount);
                    const checked = !isCFExcluded(cbId) ? 'checked' : '';
                    const excluded = !checked;
                    return `<div class="cashflow-detail-item out" style="${excluded ? 'opacity:0.5' : ''}"><label style="display:flex;align-items:center;gap:6px;cursor:pointer;flex:1"><input type="checkbox" data-cf-key="${cbId}" data-row="${i}" data-fi="${fi}" data-dir="out" ${checked} onchange="toggleCFExclusion(this.dataset.cfKey)"><span class="cashflow-detail-item-name" style="flex:1;${excluded ? 'text-decoration:line-through;color:var(--text-muted)' : ''}">${escHtml(f.name)}${acctTag(f.account)}</span></label><span class="cashflow-detail-item-value" style="${excluded ? 'text-decoration:line-through;color:var(--text-muted)' : ''}">-${fmt(f.amount)}</span></div>`;
                }).join('')
                : '';
            // Weekly commitments (Wages, etc.) are added to this day's Out
            // total in waProjected, so they must show in the detail too or the
            // Out column won't reconcile to the listed items.
            const rowCommitments = countedCommitments.filter(c => r.date.getDay() === c.day && (c.amount || 0) > 0);
            const commitmentsHtml = rowCommitments.map(c =>
                `<div class="cashflow-detail-item out"><span class="cashflow-detail-item-name" style="flex:1">${escHtml(c.label || 'Weekly commitment')} <span style="color:var(--text-muted);font-size:var(--fs-xs)">(weekly)</span></span><span class="cashflow-detail-item-value">-${fmt(c.amount)}</span></div>`
            ).join('');
            const outflowsHtml = (baseOutflowsHtml + commitmentsHtml) || '<div class="cashflow-detail-item"><em>None</em></div>';

            const dayAccounts = new Set();
            r.inflows.forEach(f => { if (f.account) dayAccounts.add(f.account); });
            r.outflows.forEach(f => { if (f.account) dayAccounts.add(f.account); });
            const acctSummary = dayAccounts.size > 0
                ? [...dayAccounts].map(a => escHtml(a)).join(', ')
                : '';

            const withdrawCell = w
                ? `<span style="color:var(--accent);font-weight:var(--fw-semibold)">-${fmt(w.amount)}</span>`
                : '';

            const waDay = waProjected[i];
            // In/Out must come from the SAME series as Opening/Closing (waProjected),
            // not the raw base rows. waProjected excludes cleared + unticked items and
            // includes weekly commitments, so Opening + In - Out - Withdraw = Closing
            // reconciles exactly. Falls back to raw rows only if waProjected is absent.
            const dayInVal = waDay ? waDay.dayIn : r.dayIn;
            const dayOutVal = waDay ? waDay.dayOut : r.dayOut;
            const closingBalance = waDay ? waDay.balance : r.closing;
            const closingBalClass = closingBalance < 0 ? 'text-red' : closingBalance < 500 ? 'text-amber' : 'text-green';

            return `
                <tr class="cashflow-row${wknd}" onclick="toggleCashflowRow('cfrow-${i}', this)">
                    <td><span class="expand-chevron" id="cf-chev-${i}">▶</span><strong>${dayName(r.date)}</strong></td>
                    <td>${fmtAccounting(waDay ? waDay.opening : r.opening)}</td>
                    <td class="text-green">${dayInVal > 0 ? '+' + fmt(dayInVal) : ''}</td>
                    <td class="text-red">${dayOutVal > 0 ? '-' + fmt(dayOutVal) : ''}</td>
                    <td class="${closingBalClass}"><strong>${fmtAccounting(closingBalance)}</strong></td>
                    <td>${withdrawCell}</td>
                    <td class="od-text-muted-sm" style="white-space:nowrap">${acctSummary}</td>
                </tr>
                <tr class="cashflow-table-row-detail" id="cfrow-${i}">
                    <td colspan="7"><div class="expand-content"><div class="cashflow-detail-list">
                        <div style="margin-bottom:8px;font-size:var(--fs-xs);color:var(--text-muted)">Tick = expected, untick = cleared/excluded</div>
                        <div style="margin-bottom:8px;"><strong>Inflows</strong></div>
                        ${inflowsHtml}
                        <div style="margin-top:8px;margin-bottom:8px;"><strong>Outflows:</strong></div>
                        ${outflowsHtml}
                        ${w ? `<div style="margin-top:8px;padding:6px 8px;background:var(--accent-soft);border-radius:var(--radius-sm);font-size:var(--fs-xs);color:var(--accent)"><strong>Withdrawal window:</strong> ${fmt(w.amount)} safe to take (balance after: ${fmt(w.balAfter)})</div>` : ''}
                    </div></div></td>
                </tr>
            `;
        }).join('');

        // Totals row + cross-check diagnostic
        // Sum the SAME series shown in the table columns (waProjected + withdrawals)
        // so the Totals row reconciles to the columns: In - Out - Withdraw = net change.
        const tblIn = waProjected.reduce((s, d) => s + d.dayIn, 0);
        const tblOut = waProjected.reduce((s, d) => s + d.dayOut, 0);
        const tblWithdraw = waTotalAvailable;
        const totalNet = tblIn - tblOut - tblWithdraw;
        const monthlyCostsCalc = activeCostsList.reduce((s, r) => s + (Number(getField(r, F.costExpected)) || 0), 0);
        const fullOutflows = totalOut + clearedOut;
        const fullInflows = totalIn + clearedIn;
        const outDiff = Math.abs(fullOutflows - monthlyCostsCalc);
        const inDiff = Math.abs(fullInflows - monthlyIncome);
        const outMatch = outDiff < monthlyCostsCalc * 0.05;
        const inMatch = inDiff < monthlyIncome * 0.05;
        const clearedNote = (clearedInCount + clearedOutCount) > 0
            ? `${clearedInCount + clearedOutCount} reconciled (${fmt(clearedIn)} in, ${fmt(clearedOut)} out)`
            : '';

        tbody.insertAdjacentHTML('beforeend', `
            <tr style="background:var(--bg-subtle);font-weight:var(--fw-semibold);border-top:2px solid var(--border-default)">
                <td>Totals</td>
                <td></td>
                <td class="text-green">+${fmt(tblIn)}</td>
                <td class="text-red">-${fmt(tblOut)}</td>
                <td class="${totalNet >= 0 ? 'text-green' : 'text-red'}">${totalNet >= 0 ? '+' : '-'}${fmt(totalNet)}</td>
                <td class="text-red">${tblWithdraw > 0 ? '-' + fmt(tblWithdraw) : ''}</td>
                <td></td>
            </tr>
            <tr style="background:var(--bg-surface-2);font-size:0.8rem;color:var(--text-secondary)">
                <td colspan="7" style="padding:8px 12px;line-height:1.6">
                    <strong>How each row reconciles:</strong> Opening + In − Out − Withdraw = Closing, and each day's Closing becomes the next day's Opening. In/Out include weekly commitments and exclude reconciled or unticked items.<br>
                    <strong>Cross-check vs Dashboard metrics:</strong><br>
                    Inflows: ${fmt(fullInflows)} forecast (incl. reconciled) vs ${fmt(monthlyIncome)} monthly income
                    <span style="color:${inMatch ? 'var(--success)' : 'var(--warning)'}">${inMatch ? '✓ Match' : '△ Differs'}</span>
                    ${!inMatch ? `<span style="color:var(--text-muted)"> (${fmt(inDiff)} gap — partial month or frequency differences)</span>` : ''}
                    <br>
                    Outflows: ${fmt(fullOutflows)} forecast (incl. reconciled) vs ${fmt(monthlyCostsCalc)} monthly costs
                    <span style="color:${outMatch ? 'var(--success)' : 'var(--warning)'}">${outMatch ? '✓ Match' : '△ Differs'}</span>
                    ${!outMatch ? `<span style="color:var(--text-muted)"> (${fmt(outDiff)} gap — quarterly/annual costs or partial month)</span>` : ''}
                    ${clearedNote ? `<br><span style="color:var(--text-muted)">🔄 ${clearedNote}</span>` : ''}
                </td>
            </tr>
        `);

        // Build what-if data: recalculate closing balances excluding unchecked items
        window._cfRows = rows;
        window._cfOpeningBalance = openingBalance;
        const whatIfData = buildWhatIfLine(rows, openingBalance, ReKpis.wagesBudgetLeft(WAGES_TARGET_GBP, waLabour.monthly));

        // Resolve design tokens to concrete colour strings BEFORE handing
        // them to Chart.js. Chart.js draws to a <canvas> and passes colour
        // strings straight to the 2D context — it does not resolve CSS
        // custom properties (`var(--success)`). Pre-resolving via
        // getComputedStyle keeps the chart on the design palette without
        // relying on hardcoded hex.
        const docStyle = getComputedStyle(document.documentElement);
        const cv = (name, fallback) => (docStyle.getPropertyValue(name) || '').trim() || fallback;
        const successColor   = cv('--success',        '#16a34a');
        const warningColor   = cv('--warning',        '#d97706');
        const dangerColor    = cv('--danger',         '#dc2626');
        const plumColor      = cv('--tone-plum',      '#8B6FAE');
        const textPrimary    = cv('--text-primary',   '#1C2422');
        const textSecondary  = cv('--text-secondary', '#5A6660');
        const borderDefault  = cv('--border-default', '#DDE1D9');
        const surfaceColor   = cv('--bg-surface',     '#FBFBF9');

        // Chart: green = best case (fixed costs only), red = worst case (after reserves), shaded band, orange = what-if
        if (cashflowChartInstance) cashflowChartInstance.destroy();
        const ctx = document.getElementById('cashflowChart');
        cashflowChartInstance = new Chart(ctx, {
            type: 'line',
            data: {
                labels: chartLabels,
                datasets: [{
                    label: 'Best Case (Fixed Costs Only)',
                    data: chartData,
                    borderColor: successColor,
                    backgroundColor: 'rgba(22, 163, 74, 0.10)',
                    borderWidth: 2,
                    fill: '+1',
                    tension: 0.4,
                    pointRadius: 3,
                    pointBackgroundColor: successColor,
                    pointBorderColor: surfaceColor,
                    pointBorderWidth: 2,
                    pointHoverRadius: 6,
                }, {
                    label: 'Worst Case (Incl. Variable Reserves)',
                    data: chartDataWorstCase,
                    borderColor: dangerColor,
                    backgroundColor: 'rgba(220, 38, 38, 0.04)',
                    borderWidth: 2,
                    fill: false,
                    tension: 0.4,
                    pointRadius: 3,
                    pointBackgroundColor: dangerColor,
                    pointBorderColor: surfaceColor,
                    pointBorderWidth: 2,
                    pointHoverRadius: 6,
                }, {
                    label: 'What-If (Excludes Unchecked + Wages)',
                    data: whatIfData,
                    borderColor: warningColor,
                    backgroundColor: 'rgba(217, 119, 6, 0.05)',
                    borderWidth: 2,
                    borderDash: [4, 4],
                    fill: false,
                    tension: 0.4,
                    pointRadius: 3,
                    pointBackgroundColor: warningColor,
                    pointBorderColor: surfaceColor,
                    pointBorderWidth: 2,
                    pointHoverRadius: 6,
                    hidden: !hasAnyExclusions(),
                }, {
                    label: 'Projected Reality (Incl. Withdrawals)',
                    data: waProjected.map(d => d.balance),
                    borderColor: plumColor,
                    backgroundColor: 'rgba(139, 111, 174, 0.05)',
                    borderWidth: 2,
                    borderDash: [6, 3],
                    fill: false,
                    tension: 0.4,
                    pointRadius: 3,
                    pointBackgroundColor: plumColor,
                    pointBorderColor: surfaceColor,
                    pointBorderWidth: 2,
                    pointHoverRadius: 6,
                }]
            },
            options: {
                responsive: true,
                maintainAspectRatio: false,
                plugins: {
                    legend: {
                        display: true,
                        labels: {
                            color: textPrimary,
                            font: { size: 12, family: cv('--font-family-base', 'Inter, sans-serif') },
                            padding: 15,
                        }
                    },
                    tooltip: {
                        backgroundColor: surfaceColor,
                        titleColor: textPrimary,
                        bodyColor: textSecondary,
                        borderColor: borderDefault,
                        borderWidth: 1,
                        padding: 12,
                        displayColors: true,
                        callbacks: { label: ctx => ctx.dataset.label + ': £' + ctx.parsed.y.toLocaleString('en-GB', {minimumFractionDigits: 2, maximumFractionDigits: 2}) }
                    }
                },
                scales: {
                    y: {
                        suggestedMin: -2000,
                        grid: { color: borderDefault, drawBorder: false },
                        ticks: {
                            color: textPrimary,
                            font: { size: 11 },
                            callback: v => '£' + v.toLocaleString()
                        }
                    },
                    x: {
                        grid: { display: false, drawBorder: false },
                        ticks: { color: textPrimary, font: { size: 10 } }
                    }
                }
            }
        });
        renderCreditCardSummary(creditCards);

        // Store all args so waRecalc can trigger a full rebuild
        window._cfBuildArgs = {
            today, openingBalance, incomeTenancies, activeCostsList,
            allTenancies, transactions, monthlyIncome, tenancyIsUC, creditCards
        };
        window._waRows = rows;
        window._waDashboardOpening = openingBalance;
        window._waTransactions = transactions;
        window._waIncomeTenancies = incomeTenancies;

        return rows;
    }

    // ── Credit Card Summary ──
    // The payoff time runs on what can actually go to the cards: window._ccPaydown, set by
    // the dashboard from ReKpis.debtPaydown (personal net cash flow x the Debt pot share).
    // It used to run on the forecast's property surplus, which comes before the variable
    // budget and before Kevin's own living costs: on 14 Oct 2026 it said "£13,404.77 a
    // month, clears in ~2 months" for £24,165 of cards that clear in about 7.
    // undefined = still loading; { perMonth: null, reason } = cannot be worked out.
    function renderCreditCardSummary(creditCards) {
        const ccEl = document.getElementById('creditCardSummary');
        if (!ccEl) return;
        if (!creditCards || creditCards.length === 0) { ccEl.innerHTML = ''; return; }
        const totalCCDebt = creditCards.reduce((s, c) => s + c.owed, 0);
        const paydown = window._ccPaydown;
        const perMonth = paydown && paydown.perMonth > 0 ? paydown.perMonth : 0;
        const plural = n => `~${n} month${n !== 1 ? 's' : ''}`;

        const ccRows = creditCards.filter(c => c.owed > 0.01).map(c => {
            const d = c.dueDay;
            const lastTwo = d % 100;
            const last = d % 10;
            const suffix = (lastTwo >= 11 && lastTwo <= 13) ? 'th'
                : last === 1 ? 'st' : last === 2 ? 'nd' : last === 3 ? 'rd' : 'th';
            const projectionText = perMonth > 0 ? `${plural(Math.ceil(c.owed / perMonth))} to clear` : '';
            return `<div style="display:flex;justify-content:space-between;align-items:center;padding:8px 0;border-bottom:1px solid var(--border-subtle);font-size:var(--fs-sm)">
                <span style="flex:1">${escHtml(c.name)} <span style="color:var(--text-muted);font-size:var(--fs-xs)">(due ${d}${suffix})</span></span>
                <span style="width:100px;text-align:right;font-weight:var(--fw-semibold);color:${c.owed > 5000 ? 'var(--danger)' : 'var(--warning)'}">${fmt(c.owed)}</span>
                <span style="width:160px;text-align:right;font-size:var(--fs-xs);color:var(--text-secondary)">${projectionText}</span>
            </div>`;
        }).join('');

        const totalProjection = paydown === undefined
            ? 'Working out the payoff time from your Wealth figures…'
            : paydown.perMonth == null
                ? `Payoff time not shown: ${escHtml(paydown.reason || 'the figures did not load')}.`
                : perMonth > 0
                    ? `At ${fmt(perMonth)} a month to the cards (your Debt pot's ${paydown.debtPct}% of ${fmt(paydown.average)} personal net cash flow, 3-month average), the total clears in ${plural(Math.ceil(totalCCDebt / perMonth))}.`
                    : paydown.debtPct === 0
                        ? 'Your Debt pot share is 0%, so no payoff time can be given.'
                        : 'Personal net cash flow (3-month average) is not above £0, so nothing is going to the Debt pot and no payoff time can be given.';

        ccEl.innerHTML = `
            <div style="margin-top:20px;padding:16px;background:var(--bg-surface);border:1px solid var(--border-subtle);border-radius:var(--radius-md)">
                <div style="font-weight:var(--fw-semibold);margin-bottom:8px;color:var(--text-primary)">Credit Card Balances <span style="font-weight:var(--fw-regular);color:var(--text-secondary)">Total: ${fmt(totalCCDebt)}</span></div>
                ${ccRows}
                <div style="margin-top:10px;font-size:var(--fs-xs);color:var(--text-secondary)">${totalProjection}</div>
            </div>
        `;
    }

    // Convert a MONTHLY-equivalent "Expected Cost" into the real cash that leaves
    // per billing occurrence, for sub-monthly costs the forecast distributes across
    // the window (many occurrences net back to the monthly figure). Monthly and any
    // unrecognised frequency pass through unchanged. Quarterly/annual do NOT use
    // this — they are placed as a single lump (see the cost-projection loop).
    function costPerOccurrence(expectedMonthly, frequency) {
        const f = (frequency || 'Monthly').toLowerCase();
        if (f === 'weekly')      return expectedMonthly * 12 / 52;
        if (f === 'fortnightly') return expectedMonthly * 12 / 26;
        if (f === '4-weekly')    return expectedMonthly * 12 / 13;
        if (f === 'daily')       return expectedMonthly * 12 / 365;
        return expectedMonthly; // monthly, blank, or anything unrecognised
    }

    // Add whole months to a date, clamping the day to the target month's length
    // (e.g. 31 Jan + 1 month → 28/29 Feb) so we never roll into the next month.
    function addMonthsClamped(date, n) {
        const m = date.getMonth() + n;
        const targetY = date.getFullYear() + Math.floor(m / 12);
        const targetM = ((m % 12) + 12) % 12;
        const lastDay = new Date(targetY, targetM + 1, 0).getDate();
        return new Date(targetY, targetM, Math.min(date.getDate(), lastDay));
    }

    // Next real due date for a lumpy (quarterly/annual) cost: step the frequency
    // interval forward from the last reconciled payment until the date is today or
    // later. This derives the true billing date from a hard fact (the last payment)
    // rather than the unreliable stored date fields, and self-corrects as new
    // payments reconcile. Returns a Date, or null if there is no usable last date.
    function nextDueFromLastPayment(lastPaymentDate, monthsStep, today) {
        if (!lastPaymentDate) return null;
        // Parse the calendar Y-M-D directly from the ISO string. Using new Date(str)
        // on a date-only value parses as UTC midnight, which can shift a day in
        // non-UK timezones; taking the parts verbatim keeps it on the real date.
        const s = String(lastPaymentDate);
        const m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
        let next;
        if (m) {
            next = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
        } else {
            const raw = new Date(lastPaymentDate);
            if (isNaN(raw.getTime())) return null;
            next = new Date(raw.getFullYear(), raw.getMonth(), raw.getDate());
        }
        const todayMid = new Date(today.getFullYear(), today.getMonth(), today.getDate());
        let guard = 0;
        while (next < todayMid && guard < 600) { next = addMonthsClamped(next, monthsStep); guard++; }
        return next;
    }

    // ── Due Date Projection ──
    function projectDates(today, dueDay, frequency, _unused, dueDateNext) {
        const dates = [];
        const windowEnd = new Date(today);
        windowEnd.setDate(windowEnd.getDate() + 31);
        const todayDay = today.getDate();

        const freq = (frequency || 'Monthly').toLowerCase();

        if (freq === 'weekly' || freq === 'fortnightly' || freq === '4-weekly') {
            // Use dueDateNext as anchor
            let anchor = dueDateNext ? new Date(dueDateNext) : null;
            if (!anchor || isNaN(anchor.getTime())) {
                // Fallback: use due day this month
                anchor = new Date(today.getFullYear(), today.getMonth(), dueDay);
            }
            const interval = freq === 'weekly' ? 7 : freq === 'fortnightly' ? 14 : 28;

            // Find first occurrence at or after today
            while (anchor < today) anchor.setDate(anchor.getDate() + interval);
            // Also check backwards in case anchor is far future
            let check = new Date(anchor);
            while (check > today) {
                const prev = new Date(check);
                prev.setDate(prev.getDate() - interval);
                if (prev < today) break;
                check = prev;
            }
            // Project forward from check
            let d = new Date(check);
            while (d <= windowEnd) {
                if (d >= today) dates.push(dateKey(d));
                d.setDate(d.getDate() + interval);
            }
        } else if (freq === 'daily') {
            let d = new Date(today);
            while (d <= windowEnd) {
                dates.push(dateKey(d));
                d.setDate(d.getDate() + 1);
            }
        } else if (freq === 'quarterly') {
            // Derive the cycle from the cost's OWN anchor date (its next/last
            // due date) rather than assuming calendar quarters — a cost billed
            // Feb/May/Aug/Nov never appeared under the old Jan/Apr/Jul/Oct rule.
            const anchor = dueDateNext ? new Date(dueDateNext) : null;
            if (anchor && !isNaN(anchor.getTime())) {
                const anchorDay = anchor.getDate();
                // Step forward in 3-month hops (anchor month + 3k) until at/after today
                let d = new Date(anchor.getFullYear(), anchor.getMonth(), anchorDay);
                while (d < today) {
                    const nextLast = new Date(d.getFullYear(), d.getMonth() + 4, 0).getDate();
                    d = new Date(d.getFullYear(), d.getMonth() + 3, Math.min(anchorDay, nextLast));
                }
                if (d <= windowEnd) dates.push(dateKey(d));
            } else {
                // No anchor date on the cost — fall back to calendar quarters,
                // projecting the NEXT cycle month (Jan/Apr/Jul/Oct), not simply
                // next month, so the cost lands once per quarter at most.
                const cycleMonths = [0, 3, 6, 9];
                for (let m = 0; m < 4 && dates.length === 0; m++) {
                    const checkDate = new Date(today.getFullYear(), today.getMonth() + m, 1);
                    if (!cycleMonths.includes(checkDate.getMonth())) continue;
                    const lastDay = new Date(checkDate.getFullYear(), checkDate.getMonth() + 1, 0).getDate();
                    const d = new Date(checkDate.getFullYear(), checkDate.getMonth(), Math.min(dueDay, lastDay));
                    if (d >= today && d <= windowEnd) dates.push(dateKey(d));
                }
            }
        } else if (freq === 'annually' || freq === 'annual') {
            for (let m = 0; m < 2; m++) {
                const checkDate = new Date(today.getFullYear(), today.getMonth() + m, 1);
                const lastDay = new Date(checkDate.getFullYear(), checkDate.getMonth() + 1, 0).getDate();
                const actualDay = Math.min(dueDay, lastDay);
                const d = new Date(checkDate.getFullYear(), checkDate.getMonth(), actualDay);
                if (d >= today && d <= windowEnd) dates.push(dateKey(d));
            }
        } else {
            // Monthly (default)
            // Include this month's due date if today or future, plus next month
            // if within the 31-day window. Reconciliation handles already-paid items.
            const thisMonthLast = new Date(today.getFullYear(), today.getMonth() + 1, 0).getDate();
            const nextMonthLast = new Date(today.getFullYear(), today.getMonth() + 2, 0).getDate();

            let dThis;
            if (dueDay > thisMonthLast) {
                dThis = new Date(today.getFullYear(), today.getMonth() + 1, 1);
            } else {
                dThis = new Date(today.getFullYear(), today.getMonth(), dueDay);
            }
            // Normalise to midnight for clean comparison
            const todayMidnight = new Date(today.getFullYear(), today.getMonth(), today.getDate());
            if (dThis >= todayMidnight && dThis <= windowEnd) {
                dates.push(dateKey(dThis));
            }

            let dNext;
            if (dueDay > nextMonthLast) {
                dNext = new Date(today.getFullYear(), today.getMonth() + 2, 1);
            } else {
                dNext = new Date(today.getFullYear(), today.getMonth() + 1, dueDay);
            }
            if (dNext >= todayMidnight && dNext <= windowEnd) {
                dates.push(dateKey(dNext));
            }
        }

        return dates;
    }


    // WHAT-IF CASH FLOW EXCLUSIONS
    // ══════════════════════════════════════════

    // Stable key: date + direction + name + amount — doesn't shift when data reorders
    function cfStableKey(dateKey, dir, name, amount) {
        return `${dateKey}|${dir}|${name}|${amount}`.replace(/[^a-zA-Z0-9|£.\-\s]/g, '');
    }

    function getCFExclusions() {
        try {
            const excl = JSON.parse(localStorage.getItem('_cf_exclusions') || '{}');
            // Auto-expire exclusions for dates that have passed
            const today = new Date();
            today.setHours(0, 0, 0, 0);
            const todayKey = dateKey(today);
            let changed = false;
            for (const key of Object.keys(excl)) {
                const datePart = key.split('|')[0]; // YYYY-MM-DD
                if (datePart && datePart < todayKey) { delete excl[key]; changed = true; }
            }
            if (changed) localStorage.setItem('_cf_exclusions', JSON.stringify(excl));
            return excl;
        } catch { return {}; }
    }
    function isCFExcluded(cbId) { return !!getCFExclusions()[cbId]; }
    function hasAnyExclusions() { return Object.keys(getCFExclusions()).length > 0; }

    function toggleCFExclusion(cbId) {
        const excl = getCFExclusions();
        if (excl[cbId]) {
            delete excl[cbId];
        } else {
            excl[cbId] = true;
        }
        localStorage.setItem('_cf_exclusions', JSON.stringify(excl));
        waRecalc();
    }

    // wagesBudget: the wages budget less wages already in Costs (ReKpis.wagesBudgetLeft).
    function buildWhatIfLine(rows, openingBalance, wagesBudget) {
        const excl = getCFExclusions();
        const dailyWagesReserve = (wagesBudget == null ? WAGES_TARGET_GBP : wagesBudget) / 31;
        let balance = openingBalance;
        return rows.map((r, i) => {
            let dayIn = 0, dayOut = 0;
            r.inflows.forEach((f, fi) => {
                if (f.cleared) return;
                const key = cfStableKey(r.key, 'in', f.name, f.amount);
                if (!excl[key]) dayIn += f.amount;
            });
            r.outflows.forEach((f, fi) => {
                if (f.cleared) return;
                const key = cfStableKey(r.key, 'out', f.name, f.amount);
                if (!excl[key]) dayOut += f.amount;
            });
            balance += dayIn - dayOut;
            // Include wages budget only (not maintenance or CFV reserve)
            return balance - dailyWagesReserve * (i + 1);
        });
    }


    // ══════════════════════════════════════════
    // WITHDRAWAL ADVISOR
    // ══════════════════════════════════════════

    function getCalcStateDate() {
        const d = new Date();
        return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    }

    const WA_KEY = '_wa_state';
    const WA_SETTINGS_KEY = '_wa_settings';

    // Weekly costs box (Kevin, 7 Oct 2026, task rectkiXQ2jzhCbq4L). Wages are Roy's £150 a week,
    // the same budget as WAGES_TARGET_GBP (£650 a month). The Together arrears top-ups became fixed
    // costs on the 1st on 5 Oct 2026, so the old Friday "Top-up" row (£140) counted them twice.
    const WA_WAGES_WEEKLY_GBP = Math.round(WAGES_TARGET_GBP * 12 / 52);
    const WA_WEEKLY_RULING_KEY = 'weeklyCostsRuling20261007';
    function waDefaultCommitments() {
        return [{ label: 'Wages', amount: WA_WAGES_WEEKLY_GBP, day: 5 }];
    }
    // The box lives only in this browser, so a wage recorded in the Costs table cannot edit it
    // (finding 20261201-agent-dispatch-1517). What Costs pays a week in wages (ReKpis.labourInCosts:
    // active, above £0, Daily/Weekly/Fortnightly/4-Weekly, linked to a labour sub-category by record
    // id) comes off the box's wages lines in order, and whatever is left of a line still counts.
    // A box wages line is one tagged with a labour sub-category, or labelled exactly "Wages" (the
    // default line). Every other line counts in full.
    function waLinkIds(v) {
        if (!Array.isArray(v)) return [];
        return v.map(x => (typeof x === 'string' ? x : (x && x.id) || '')).filter(Boolean);
    }
    // Active cost records in the shape ReKpis.labourInCosts reads.
    function waCostRows(costRecords) {
        return (costRecords || []).map(r => ({
            id: r.id,
            name: String(getField(r, F.costName) || ''),
            active: true,
            expected: Number(getField(r, F.costExpected)) || 0,
            frequency: String((f => (f && f.name) || f || '')(getField(r, F.costFrequency))),
            subCategoryIds: waLinkIds(getField(r, F.costSubCategory)),
        }));
    }
    const waRound2 = n => Math.round((Number(n) || 0) * 100) / 100;
    function waIsWagesLine(c, labourIds) {
        return (labourIds || []).includes(c.subCategoryId) || /^\s*wages\s*$/i.test(String(c.label || ''));
    }
    function waApplyWagesInCosts(commitments, labour, labourIds) {
        let left = (labour && labour.perWeek) || 0;
        let boxWages = 0, covered = 0;
        const counted = [];
        (commitments || []).forEach(c => {
            const amt = Number(c.amount) || 0;
            if (amt > 0 && waIsWagesLine(c, labourIds)) {
                boxWages += amt;
                const take = Math.min(amt, left);
                left -= take;
                covered += take;
                const rest = waRound2(amt - take);
                if (rest > 0) counted.push(take > 0 ? { ...c, amount: rest } : c);
                return;
            }
            counted.push(c);
        });
        boxWages = waRound2(boxWages); covered = waRound2(covered);
        return { counted, boxWages, covered, stillCounted: waRound2(boxWages - covered), perWeek: waRound2((labour && labour.perWeek) || 0), costs: (labour && labour.costs) || [] };
    }
    // Pairs that look like the same money but do not match the rule: warned, never skipped.
    const WA_WAGE_NAME_RE = /\b(wages?|retainer|salary|salaries|pay)\b/i;
    function waWagesWarnings(commitments, costList, labourIds) {
        const lines = (commitments || []).filter(c => (Number(c.amount) || 0) > 0
            && (waIsWagesLine(c, labourIds) || /wage/i.test(String(c.label || ''))));
        if (!lines.length) return [];
        const isLabour = c => (c.subCategoryIds || []).some(id => (labourIds || []).includes(id));
        const live = (costList || []).filter(c => (Number(c.expected) || 0) > 0);
        const names = lines.map(c => `"${String(c.label || 'Weekly cost')}"`).join(', ');
        const out = [];
        live.forEach(c => {
            const freq = String(c.frequency || '').trim().toLowerCase();
            if (!isLabour(c) && ReKpis.isSubMonthly(c.frequency) && WA_WAGE_NAME_RE.test(String(c.name || ''))) {
                out.push(`The box line ${names} and the cost "${c.name}" in Costs may be the same money. Both are counted. The cost has no labour category, so it is not taken off the box.`);
            } else if (isLabour(c) && (freq === 'monthly' || freq === '')) {
                out.push(`The box line ${names} and the monthly labour cost "${c.name}" in Costs may be the same money. Both are counted.`);
            }
        });
        const loose = lines.filter(c => !waIsWagesLine(c, labourIds));
        const weeklyLabour = live.filter(c => isLabour(c) && ReKpis.isSubMonthly(c.frequency));
        loose.forEach(l => weeklyLabour.forEach(c => out.push(`The box line "${String(l.label || '')}" and the cost "${c.name}" in Costs may be the same money. Both are counted. Only a line called "Wages" or given a labour category is taken off.`)));
        return out;
    }

    // The box is saved only in this browser, so no robot could make Kevin's two edits for him.
    // Applied once per browser, then his own later edits stand: a "Wages" row becomes £150 and
    // the Together row ("Top-up") goes. Returns true when the settings need saving.
    function applyWeeklyCostsRuling(settings) {
        if (settings[WA_WEEKLY_RULING_KEY]) return false;
        settings[WA_WEEKLY_RULING_KEY] = true;
        if (Array.isArray(settings.commitments)) {
            const label = c => String((c && c.label) || '');
            const kept = settings.commitments
                .filter(c => !/^\s*top-?up\s*$/i.test(label(c)) && !/together/i.test(label(c)))
                .map(c => /^\s*wages\s*$/i.test(label(c)) ? { ...c, amount: WA_WAGES_WEEKLY_GBP } : c);
            if (kept.length) settings.commitments = kept;
            else delete settings.commitments;   // nothing left: the defaults (Wages £150) apply
        }
        return true;
    }

    function getWASettings() {
        let settings;
        try {
            const raw = localStorage.getItem(WA_SETTINGS_KEY);
            settings = raw ? (JSON.parse(raw) || {}) : {};
        } catch { return {}; }
        if (applyWeeklyCostsRuling(settings)) {
            try { localStorage.setItem(WA_SETTINGS_KEY, JSON.stringify(settings)); }
            catch (e) { console.warn('[cashflow] could not save the weekly costs update', e); }
        }
        return settings;
    }

    function saveWASettings() {
        const floorInput = document.getElementById('waFloorOverride');
        const settings = getWASettings();
        if (floorInput && floorInput.dataset.userEdited) settings.floorOverride = parseFloat(floorInput.value) || null;
        const costRows = document.querySelectorAll('[data-cost-row]');
        if (costRows.length > 0) {
            settings.commitments = Array.from(costRows).map(row => ({
                label: (row.querySelector('[data-cost-field="label"]').value || '').trim(),
                subCategoryId: row.querySelector('[data-cost-field="subCategoryId"]')?.value || '',
                amount: parseFloat(row.querySelector('[data-cost-field="amount"]').value) || 0,
                day: parseInt(row.querySelector('[data-cost-field="day"]').value) || 0,
            }));
        }
        localStorage.setItem(WA_SETTINGS_KEY, JSON.stringify(settings));
    }

    function saveWeeklyCosts() {
        saveWASettings();
        waRecalc();
    }

    function addWeeklyCost() {
        const settings = getWASettings();
        const commitments = Array.isArray(settings.commitments) ? settings.commitments : waDefaultCommitments();
        commitments.push({ label: '', amount: 0, day: 5 });
        settings.commitments = commitments;
        localStorage.setItem(WA_SETTINGS_KEY, JSON.stringify(settings));
        waRecalc();
    }

    function removeWeeklyCost(idx) {
        const settings = getWASettings();
        const commitments = Array.isArray(settings.commitments) ? settings.commitments : waDefaultCommitments();
        commitments.splice(idx, 1);
        settings.commitments = commitments;
        localStorage.setItem(WA_SETTINGS_KEY, JSON.stringify(settings));
        waRecalc();
    }

    function getWAState() {
        try {
            const raw = localStorage.getItem(WA_KEY);
            if (!raw) return null;
            const state = JSON.parse(raw);
            const todayStr = getCalcStateDate();
            if (state.date !== todayStr) {
                localStorage.removeItem(WA_KEY);
                return null;
            }
            return state;
        } catch { return null; }
    }

    function saveWAState() {
        const balInput = document.getElementById('waOpeningBal');
        const state = {
            date: getCalcStateDate(),
            openingBal: balInput ? balInput.value : '',
            userEditedBal: balInput ? !!balInput.dataset.userEdited : false,
        };
        localStorage.setItem(WA_KEY, JSON.stringify(state));
        saveWASettings();
    }

    function analysePaymentLag(transactions, incomeTenancies) {
        const lagByTenancy = {};
        const tenancyDueDay = {};
        incomeTenancies.forEach(r => {
            const dueDay = getNumVal(r, F.tenDueDay, 1);
            tenancyDueDay[r.id] = dueDay;
        });

        (transactions || []).forEach(r => {
            if (!getField(r, F.txReconciled)) return;
            const sc = getField(r, F.txSubCategory);
            const scIds = Array.isArray(sc) ? sc.map(s => typeof s === 'object' ? s.id : s) : [];
            if (!scIds.includes(REC.subRentalInc)) return;

            const linked = getField(r, F.txTenancy);
            const tenIds = Array.isArray(linked)
                ? linked.map(t => (t && typeof t === 'object') ? t.id : t).filter(Boolean)
                : [];
            if (tenIds.length === 0) return;

            const txDateStr = getField(r, F.txDate);
            if (!txDateStr) return;
            const txDate = new Date(txDateStr);
            if (isNaN(txDate.getTime())) return;

            tenIds.forEach(tid => {
                const dueDay = tenancyDueDay[tid];
                if (!dueDay) return;
                const txMonth = txDate.getMonth();
                const txYear = txDate.getFullYear();
                const lastDayOfMonth = new Date(txYear, txMonth + 1, 0).getDate();
                const dueDate = new Date(txYear, txMonth, Math.min(dueDay, lastDayOfMonth));
                if (txDate < dueDate) {
                    const prevMonthLastDay = new Date(txYear, txMonth, 0).getDate();
                    const prevMonth = new Date(txYear, txMonth - 1, Math.min(dueDay, prevMonthLastDay));
                    const lagPrev = Math.round((txDate - prevMonth) / 86400000);
                    if (lagPrev >= 0 && lagPrev <= 15) {
                        if (!lagByTenancy[tid]) lagByTenancy[tid] = [];
                        lagByTenancy[tid].push(lagPrev);
                        return;
                    }
                }
                const lag = Math.round((txDate - dueDate) / 86400000);
                if (lag >= -5 && lag <= 30) {
                    if (!lagByTenancy[tid]) lagByTenancy[tid] = [];
                    lagByTenancy[tid].push(lag);
                }
            });
        });

        const allLags = [];
        const tenancyAvgLag = {};
        for (const tid in lagByTenancy) {
            const lags = lagByTenancy[tid];
            if (lags.length < 2) continue;
            const avg = lags.reduce((s, v) => s + v, 0) / lags.length;
            const maxLag = Math.max(...lags);
            tenancyAvgLag[tid] = { avg: Math.round(avg * 10) / 10, max: maxLag, count: lags.length };
            allLags.push(...lags);
        }

        let bufferDays = 3;
        let bufferReason = 'Default 3-day buffer (insufficient transaction history for analysis)';
        if (allLags.length >= 10) {
            const sorted = [...allLags].sort((a, b) => a - b);
            const p80Idx = Math.floor(sorted.length * 0.8);
            const p80 = sorted[p80Idx];
            bufferDays = Math.max(2, Math.min(p80 + 1, 10));
            const avgAll = (allLags.reduce((s, v) => s + v, 0) / allLags.length).toFixed(1);
            bufferReason = `${bufferDays}-day buffer from ${allLags.length} payments (avg ${avgAll} days lag, 80th pct ${p80} days)`;
        }

        return { tenancyAvgLag, bufferDays, bufferReason, sampleSize: allLags.length };
    }

    function waRecalc() {
        saveWAState();
        if (window._cfBuildArgs) {
            const a = window._cfBuildArgs;
            buildCashFlow(a.today, a.openingBalance, a.incomeTenancies, a.activeCostsList,
                a.allTenancies, a.transactions, a.monthlyIncome, a.tenancyIsUC, a.creditCards);
        }
    }

    function waResetFloor() {
        const s = getWASettings();
        delete s.floorOverride;
        localStorage.setItem(WA_SETTINGS_KEY, JSON.stringify(s));
        const floorInput = document.getElementById('waFloorOverride');
        if (floorInput) delete floorInput.dataset.userEdited;
        waRecalc();
    }

    function waResetBalance() {
        localStorage.removeItem(WA_KEY);
        const balInput = document.getElementById('waOpeningBal');
        if (balInput) {
            delete balInput.dataset.userEdited;
            if (window._waDashboardOpening !== undefined) balInput.value = window._waDashboardOpening.toFixed(2);
        }
        waRecalc();
    }
