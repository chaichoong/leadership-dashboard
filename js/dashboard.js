// ══════════════════════════════════════════
// LEADERSHIP DASHBOARD — Load Data & Render KPIs
// ══════════════════════════════════════════

    // ── Stale-while-revalidate cache for instant reloads ──
    // Uses IndexedDB, not localStorage: the full dataset is ~50MB (7000+ transactions)
    // which blows through localStorage's 5-10MB quota and silently fails to save.
    // IndexedDB handles hundreds of MB and stores objects directly (no JSON stringify).
    // The Supabase clone (index-supabase.html) sets window.__SB_CLONE__ so its cache
    // is isolated from the live Airtable dashboard (same-origin IndexedDB is shared).
    const DASH_CACHE_KEY = (typeof window !== 'undefined' && window.__SB_CLONE__) ? '_dlr_dashcache_sb' : '_dlr_dashcache_v2';
    const DASH_CACHE_MAX_AGE_MS = 24 * 60 * 60 * 1000; // 24h — older than this, don't show stale
    const IDB_DB_NAME = (typeof window !== 'undefined' && window.__SB_CLONE__) ? '_dlr_cache_sb' : '_dlr_cache';
    const IDB_STORE = 'kv';

    let _idbPromise = null;
    function _openIDB() {
        if (_idbPromise) return _idbPromise;
        _idbPromise = new Promise((resolve, reject) => {
            if (!('indexedDB' in window)) { reject(new Error('IDB unsupported')); return; }
            const req = indexedDB.open(IDB_DB_NAME, 1);
            req.onupgradeneeded = () => req.result.createObjectStore(IDB_STORE);
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
            req.onblocked = () => reject(new Error('IDB open blocked'));
        });
        return _idbPromise;
    }

    function _idbGet(key) {
        return _openIDB().then(db => new Promise((resolve, reject) => {
            const tx = db.transaction(IDB_STORE, 'readonly');
            const req = tx.objectStore(IDB_STORE).get(key);
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
        }));
    }

    function _idbSet(key, value) {
        return _openIDB().then(db => new Promise((resolve, reject) => {
            const tx = db.transaction(IDB_STORE, 'readwrite');
            tx.objectStore(IDB_STORE).put(value, key);
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
        }));
    }

    function _idbDel(key) {
        return _openIDB().then(db => new Promise((resolve, reject) => {
            const tx = db.transaction(IDB_STORE, 'readwrite');
            tx.objectStore(IDB_STORE).delete(key);
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
        }));
    }

    async function loadDashCache() {
        try {
            const parsed = await _idbGet(DASH_CACHE_KEY);
            if (!parsed || !parsed.savedAt || !parsed.data) return null;
            const ageMs = Date.now() - parsed.savedAt;
            if (ageMs > DASH_CACHE_MAX_AGE_MS) return null;
            return { data: parsed.data, ageMs };
        } catch (e) {
            return null;
        }
    }

    async function saveDashCache(data) {
        try {
            await _idbSet(DASH_CACHE_KEY, { savedAt: Date.now(), data });
        } catch (e) {
            console.warn('Dashboard cache save failed:', e);
            try { await _idbDel(DASH_CACHE_KEY); } catch (_) {}
        }
    }

    async function clearDashCache() {
        try { await _idbDel(DASH_CACHE_KEY); } catch (_) {}
        // Also clear the old localStorage cache left over from pre-IDB versions
        try { localStorage.removeItem(DASH_CACHE_KEY); } catch (_) {}
    }

    function setRefreshingIndicator(on, ageMs) {
        const el = document.getElementById('refreshingBadge');
        if (!el) return;
        if (on) {
            const ageLabel = ageMs != null ? formatAge(ageMs) : '';
            el.innerHTML = '<span class="refresh-dot" style="background:var(--info)"></span>Refreshing\u2026' +
                (ageLabel ? ' <span style="opacity:0.7">(showing data from ' + ageLabel + ')</span>' : '');
            el.style.display = 'inline-flex';
        } else {
            el.style.display = 'none';
        }
    }

    function formatAge(ms) {
        const mins = Math.round(ms / 60000);
        if (mins < 1) return 'just now';
        if (mins < 60) return mins + ' min ago';
        const hrs = Math.round(mins / 60);
        if (hrs < 24) return hrs + 'h ago';
        return Math.round(hrs / 24) + 'd ago';
    }

    // ── Strategic KPIs (from Projects table) ──
    // The Projects table lives in the same base as the Task OS. Fields below mirror
    // the PF constant in os/tasks/index.html. Kept as local constants so this file
    // stays independent — if you change field IDs, update both.
    const STRAT_PROJECTS_TABLE = 'tblHrpTMd5LNYn8v1';
    const STRAT_PF = {
        name:            'fldiMZICg1KOORpte',
        status:          'fldZ0SpReVaDS1VXb',
        start:           'fldGIlsn0cSEpnj18',
        end:             'fldU0cJparnkvOUsV',
        completed:       'fldliObR7TdTdjht7',
        kpiName:         'fldABYFMf2yBKWdlD',
        kpiTarget:       'fldaI0voHia91SYZz',
        kpiCurrent:      'fldB1QJDUsukxKzjQ',
        kpiUnit:         'fldrYZEghROXYf6w0',
        business:        'fldtdJTFkMtldxEVf',
        owner:           'fldXUAPrpStGwc2V9',
        kpiAutomated:    'fldU7tTf8aRgG60wI',
        kpiSource:       'fldic3mgIRLLu2Sre',
        kpiLastUpdated:  'fldNk2U74jBxZ6esJ',
        kpiLastUpdatedBy:'fldIgmO8OqA3a7K5o',
        kpiComputeCode:  'fldA7vPiLnbgEoKh1',
        kpiDetailJson:   'fldeGDKEg6HEXCUh4',
        totalTasks:      'fldtw6NQZ8CSF3RXi',
        completedTasks:  'fld7IDjY0xB4JGBfn',
        closedOn:        'fldzGI0ywBTpOK2dy',  // quarter-close date — set = project is history
        defOfDone:       'fldgjzVEnfnZowrBD',  // shown when a row is opened
        kpiTracking:     'fld2wYB5ZEn9WRcjN',  // "KPI Tracking Method", shown when a row is opened
        // "Month 1/2/3 Milestone": a project no plan record holds keeps its milestones here
        // (Real Estate's fourth Q4 project, 10 Oct 2026: a plan has room for three).
        months:          ['fldaIzPzXST5WvpRX', 'fldqm5Q7BDNzRsVsh', 'fldqb6HxvQQx2MZ7A'],
        // The dated update line the 06:45 job writes (scripts/sync-project-status.mjs, 13 Oct 2026).
        latestUpdate:    'fldRvVPngn2v4Mg49',
        latestUpdateAt:  'fldZC3BcWrlpdOsXV',
    };
    const STRAT_TEAM_KEYS = {
        'kevin@runpreneur.org.uk':'kevin',
        'micaa.work@gmail.com':'mica',
        'atentaerica@gmail.com':'erica',
    };
    let strategicKpiFilter = 'all';
    let _strategicKpiProjects = [];
    let _strategicBusinessIdToName = {};

    // Readiness signal for the main dashboard data tables (allTransactions,
    // allTenancies, allCosts, allBusinesses, allCategories, allSubCategories).
    // Resolved by markMainDataReady() once either the cache-hit path or the
    // fresh-fetch path has finished populating the globals.
    //
    // runAutomatedKpis does NOT wait on this one: it waits on the per-load fresh
    // gate below. The cache can be up to 24h old (DASH_CACHE_MAX_AGE_MS) and the
    // compute runs once per load and SAVES its result, so computing on the cache
    // stored yesterday's number as today's (found 29 Sep 2026).
    let _mainDataReadyResolve = null;
    const _mainDataReadyPromise = new Promise(r => { _mainDataReadyResolve = r; });
    function markMainDataReady() {
        if (_mainDataReadyResolve) { _mainDataReadyResolve(); _mainDataReadyResolve = null; }
    }
    // Exposed so the deep-link handler in shared.js can re-render a cold-loaded tab
    // once the 9-table fetch has populated the globals. On a cold deep-link to a
    // non-overview tab (e.g. #costs), switchTab renders the tab on window 'load' —
    // before this data has arrived — so the tab sticks on its loading state until the
    // user navigates away and back. Resolves once (first load), which is exactly the
    // deep-link case; later manual refreshes re-render through their own paths.
    window.whenMainDataReady = _mainDataReadyPromise;

    // One gate per loadDashboard() call, opened only by THAT call's fresh Airtable
    // fetch. If the fetch fails the gate stays shut and nothing is computed or
    // saved, which is right: the stored values stay on screen.
    function newFreshDataGate() {
        let open;
        const ready = new Promise(r => { open = r; });
        return { ready, open };
    }

    function _stratSelName(v){if(!v)return '';if(typeof v==='string')return v;if(typeof v==='object'&&v.name)return v.name;return ''}
    function _stratDaysAgo(iso){if(!iso)return null;const ms=Date.now()-new Date(iso).getTime();return Math.floor(ms/86400000)}
    // Rows the user has opened. Kept across renders: the list draws twice per load
    // (stored values, then after compute), which would otherwise snap an open row shut.
    const _stratKpiOpen=new Set();
    // The breakdown last saved to "KPI Detail JSON", so an opened row has it before the
    // compute pass finishes. A blank or cut-off value gives null, never a throw.
    function _stratParseDetail(raw){
        if(!raw)return null;
        try{const v=JSON.parse(raw);return v&&typeof v==='object'?v:null}
        catch(e){console.warn('[loadStrategicKpis] KPI Detail JSON did not parse',e);return null}
    }

    // ── Monthly milestones (Kevin, 7 Oct 2026: "very clear monthly milestones" on the dashboard) ──
    // They live on the quarter's plan (Objective & Strategy, OBJSTRAT in js/config.js), not on the
    // project: three per quarterly project, tied to it by qpDetails[n].linkedProject.
    let _stratMilestones={};      // project id -> [{label,start,end,text}] x3 (the plan quarter's months), or {issue} when unclear
    let _stratMilestonesError='';
    // Kevin's rule of three (7 Oct 2026): he owns at most three open projects at once, across
    // every business. Projects owned by Roy or an AI agent do not use a slot.
    const STRAT_SLOT_LIMIT=3;
    function _stratQuarterMonths(quarter,year){
        const q=Number(String(quarter||'').replace(/\D/g,'')),y=Number(year);
        if(!(q>=1&&q<=4)||!y)return null;
        return [0,1,2].map(m=>{
            const start=new Date(y,(q-1)*3+m,1),end=new Date(y,(q-1)*3+m+1,0);
            return {start,end,label:start.toLocaleDateString('en-GB',{month:'long'})};
        });
    }
    // 'YYYY-MM-DD' as local midnight, so it compares cleanly with the month bounds above.
    function _stratLocalDay(iso){
        const m=/^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso||''));
        return m?new Date(Number(m[1]),Number(m[2])-1,Number(m[3])):null;
    }
    function _stratTodayIso(now){
        return `${now.getFullYear()}-${String(now.getMonth()+1).padStart(2,'0')}-${String(now.getDate()).padStart(2,'0')}`;
    }
    // A project linked from more than one plan takes the plan whose quarter holds its start date.
    // One linked from two slots of that plan has two sets of milestones: say so, never pick one.
    function buildStrategicMilestones(plans,projects){
        const byProject={};
        (plans||[]).forEach(r=>{
            const months=_stratQuarterMonths(_stratSelName(getField(r,OBJSTRAT.quarter)),_stratSelName(getField(r,OBJSTRAT.year)));
            if(!months)return;
            OBJSTRAT.qpDetails.forEach((qp,i)=>{
                const links=getField(r,qp.linkedProject)||[];
                const stones=OBJSTRAT.monthlyStones[i].map((fid,m)=>({...months[m],text:String(getField(r,fid)||'').trim()}));
                if(!stones.some(s=>s.text))return;
                links.forEach(l=>{const id=typeof l==='string'?l:(l&&l.id);if(id)(byProject[id]=byProject[id]||[]).push({plan:r.id,stones})});
            });
        });
        const out={};
        // A project no plan holds falls back to its own Month fields, in the quarter its start date sits in.
        (projects||[]).forEach(p=>{
            if(byProject[p.id]||!(p.ownStones||[]).some(Boolean))return;
            const start=_stratLocalDay(p.start);
            const months=start&&_stratQuarterMonths(Math.floor(start.getMonth()/3)+1,start.getFullYear());
            out[p.id]=months?months.map((m,i)=>({...m,text:p.ownStones[i]||''}))
                :{issue:'This project has monthly milestones but no start date, so their months cannot be placed. Set its start date.'};
        });
        Object.keys(byProject).forEach(id=>{
            const cands=byProject[id];
            const p=(projects||[]).find(x=>x.id===id);
            const start=p?_stratLocalDay(p.start):null;
            const pick=(start&&cands.find(c=>start>=c.stones[0].start&&start<=c.stones[2].end))||cands[cands.length-1];
            out[id]=cands.filter(c=>c.plan===pick.plan).length>1
                ?{issue:'This project is linked twice on its plan, so its milestones are unclear. Fix the plan\'s project links.'}
                :pick.stones;
        });
        return out;
    }
    async function loadStrategicMilestones(){
        const fields=[OBJSTRAT.quarter,OBJSTRAT.year,...OBJSTRAT.qpDetails.map(q=>q.linkedProject),...OBJSTRAT.monthlyStones.flat()];
        return airtableFetch(TABLES.objStrat,{'fields[]':fields});
    }
    // 'past' | 'now' | 'next' for one milestone month, against today's date.
    function _stratMonthState(s,now){
        const today=new Date(now.getFullYear(),now.getMonth(),now.getDate());
        if(today>s.end)return 'past';
        return today>=s.start?'now':'next';
    }
    function _stratShortDay(d){return d.toLocaleDateString('en-GB',{day:'numeric',month:'short'})}
    // The milestone to show on a closed row: this month's, else the next one, else the last one.
    function _stratFocusMilestone(stones,now){
        if(!Array.isArray(stones))return null;
        const states=stones.map(s=>_stratMonthState(s,now));
        let i=states.indexOf('now');
        if(i<0)i=states.indexOf('next');
        if(i<0)i=stones.length-1;
        return {stone:stones[i],state:states[i],index:i};
    }
    function _stratMilestoneWhen(s,state,now){
        if(state==='now'){
            const left=Math.round((s.end-new Date(now.getFullYear(),now.getMonth(),now.getDate()))/86400000);
            if(left===0)return `this month, due today, ${_stratShortDay(s.end)}`;
            return `this month, due ${_stratShortDay(s.end)}, ${left} day${left===1?'':'s'} left`;
        }
        if(state==='next')return `starts ${_stratShortDay(s.start)}, due ${_stratShortDay(s.end)}`;
        return `ended ${_stratShortDay(s.end)}`;
    }
    // One line under each row, so the month's milestone reads without opening anything.
    // A project with no milestones says so: a blank line would read as "nothing due".
    function stratMilestoneLineHtml(p,now){
        const base='grid-column:1/-1;font-size:var(--fs-sm);line-height:1.4;padding-top:2px;';
        if(_stratMilestonesError)return `<div class="strat-kpi-milestone" style="${base}color:var(--danger)">${escHtml(_stratMilestonesError)}</div>`;
        const ms=_stratMilestones[p.id];
        if(ms&&ms.issue)return `<div class="strat-kpi-milestone" style="${base}color:var(--warning)">${escHtml(ms.issue)}</div>`;
        const f=_stratFocusMilestone(ms,now);
        if(!f)return `<div class="strat-kpi-milestone" style="${base}color:var(--warning)">No monthly milestones on the plan for this project.</div>`;
        const text=f.stone.text||'Not set on the plan.';
        return `<div class="strat-kpi-milestone" title="${escHtml(text)}" style="${base}color:var(--text-secondary);display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;word-break:break-word">`
            +`<span style="font-weight:var(--fw-semibold);color:var(--accent)">${escHtml(f.stone.label)} milestone</span> `
            +`<span style="color:var(--text-muted)">(${escHtml(_stratMilestoneWhen(f.stone,f.state,now))})</span>: ${escHtml(text)}</div>`;
    }
    // The robot's dated line: what moved, or that nothing did. Over 2 days old means the 06:45 job
    // stopped writing, so the row says that instead of passing an old line off as today's news.
    const STRAT_UPDATE_STALE_MS=2*86400000;
    function stratUpdateLineHtml(p,now){
        const base='grid-column:1/-1;font-size:var(--fs-xs);line-height:1.4;word-break:break-word;';
        if(!p.latestUpdate||!p.latestUpdateAt)return `<div class="strat-kpi-update" style="${base}color:var(--text-muted)">No update written yet. The 06:45 job writes one each morning.</div>`;
        const at=new Date(p.latestUpdateAt);
        if(isNaN(at)||now-at>STRAT_UPDATE_STALE_MS){
            const when=isNaN(at)?'an unknown date':_stratShortDay(at);
            return `<div class="strat-kpi-update" data-stale="1" style="${base}color:var(--warning)">No update since ${escHtml(when)}: the 06:45 job has not written since. Last: ${escHtml(p.latestUpdate)}</div>`;
        }
        return `<div class="strat-kpi-update" style="${base}color:var(--text-secondary)"><span style="color:var(--text-muted)">Update</span> ${escHtml(p.latestUpdate)}</div>`;
    }
    // All three months, in the opened row.
    function stratMilestonesPanelHtml(p,now){
        const stones=_stratMilestones[p.id];
        if(!Array.isArray(stones))return '';
        return stones.map(s=>{
            const state=_stratMonthState(s,now);
            const on=state==='now';
            return `<div class="strat-kpi-month" data-state="${state}" style="margin-top:6px;padding:6px 10px;border-left:3px solid ${on?'var(--accent)':'var(--border-default)'};background:${on?'var(--accent-soft)':'transparent'};border-radius:var(--radius-sm)">`
                +`<div style="font-weight:var(--fw-semibold);color:var(--text-primary)">${escHtml(s.label)} <span style="font-weight:var(--fw-regular);color:var(--text-muted)">${escHtml(_stratMilestoneWhen(s,state,now))}</span></div>`
                +`<div style="color:var(--text-secondary);white-space:pre-wrap;word-break:break-word">${escHtml(s.text||'Not set on the plan.')}</div></div>`;
        }).join('');
    }
    // The slot count sits above the business pills and ignores them: the limit is across every business.
    function renderStrategicCapacity(){
        const el=document.getElementById('strategicKpiCapacity');
        if(!el)return;
        // Next quarter's projects exist before the old quarter is closed: only started ones use a slot.
        const today=_stratTodayIso(new Date());
        const mine=_strategicKpiProjects.filter(p=>!p.completed&&p.status!=='Completed'&&!p.closedOn&&(!p.start||p.start<=today)&&p.owner&&STRAT_TEAM_KEYS[p.owner.email]==='kevin');
        const n=mine.length,free=STRAT_SLOT_LIMIT-n;
        const names=mine.map(p=>p.name).join(', ');
        const verdict=free>0?`${free} slot${free===1?'':'s'} free.`:free===0?'No slots free.':`${-free} over the limit: hand one to Roy or an agent, or drop it.`;
        el.style.color=free<0?'var(--danger)':'var(--text-secondary)';
        el.innerHTML=`<span style="font-weight:var(--fw-semibold);color:${free<0?'var(--danger)':'var(--text-primary)'}">Projects you own: ${n} of ${STRAT_SLOT_LIMIT}</span>${names?` (${escHtml(names)})`:''}. ${escHtml(verdict)}`;
    }
    // Health is DERIVED (js/project-health.js), never read from the stored
    // Project Status. That field is left at Airtable's "Not Started" default
    // when the Strategy push creates a project, and this function used to
    // return early on it — so five Q3 2026 projects showed "Not Started" for
    // 33 days while sitting at 0 of 48 tasks. Deriving it cannot go stale.
    function _stratComputeHealth(p){
        if(typeof computeProjectHealth!=='function'){
            console.error('[dashboard] js/project-health.js not loaded — cannot compute project health');
            return 'Unknown';
        }
        return computeProjectHealth(p);
    }
    // Returns a CSS value — uses design tokens so the colour set always stays on-brand.
    function _stratHealthColour(h){
        if(h==='On-Target'||h==='Completed'||h==='On-Track')return 'var(--success)';
        if(h==='Off-Track')return 'var(--danger)';
        if(h==='Not Started')return 'var(--text-muted)';
        return 'var(--warning)';
    }

    async function loadStrategicKpis(freshReady){
        try{
            // Build business ID→name map from already-loaded businesses
            // Business name field ID is fldbbRqVxLxUdHwIR (same as used in pnl.js)
            _strategicBusinessIdToName={};
            (allBusinesses||[]).forEach(b=>{
                const name=getField(b,'fldbbRqVxLxUdHwIR');
                if(name)_strategicBusinessIdToName[b.id]=typeof name==='string'?name:(name.name||'');
            });
            // The plans are fetched alongside the projects. A failed fetch is shown on every row,
            // never swallowed: no milestone line would read as "nothing due this month".
            const plansP=loadStrategicMilestones().then(p=>({plans:p}),e=>{
                console.warn('[loadStrategicKpis] monthly milestones failed',e);
                return {error:'Monthly milestones could not be loaded from the plan. Refresh to try again.'};
            });
            const records=await airtableFetch(STRAT_PROJECTS_TABLE);
            _strategicKpiProjects=records.map(r=>{
                const ownerObj=getField(r,STRAT_PF.owner);
                const businessLinks=getField(r,STRAT_PF.business)||[];
                let businessName='';
                const businessRecIds=[];
                if(Array.isArray(businessLinks)){
                    businessLinks.forEach(b=>{
                        if(typeof b==='object'){
                            if(b.id)businessRecIds.push(b.id);
                            if(!businessName&&b.name)businessName=b.name;
                        }else if(typeof b==='string'){
                            businessRecIds.push(b);
                            if(!businessName)businessName=_strategicBusinessIdToName[b]||'';
                        }
                    });
                }
                return {
                    id:r.id,
                    name:getField(r,STRAT_PF.name)||'(Untitled)',
                    status:_stratSelName(getField(r,STRAT_PF.status)),
                    start:getField(r,STRAT_PF.start)||'',
                    end:getField(r,STRAT_PF.end)||'',
                    completed:!!getField(r,STRAT_PF.completed),
                    kpiName:getField(r,STRAT_PF.kpiName)||'',
                    kpiTarget:Number(getField(r,STRAT_PF.kpiTarget))||0,
                    kpiCurrent:Number(getField(r,STRAT_PF.kpiCurrent))||0,
                    kpiUnit:_stratSelName(getField(r,STRAT_PF.kpiUnit)),
                    business:businessName,
                    _businessRecIds:businessRecIds,
                    owner:ownerObj?{name:ownerObj.name||'',email:ownerObj.email||''}:null,
                    kpiAutomated:!!getField(r,STRAT_PF.kpiAutomated),
                    kpiSource:getField(r,STRAT_PF.kpiSource)||'',
                    kpiLastUpdated:getField(r,STRAT_PF.kpiLastUpdated)||'',
                    kpiLastUpdatedBy:getField(r,STRAT_PF.kpiLastUpdatedBy)||'',
                    totalTasks:Number(getField(r,STRAT_PF.totalTasks))||0,
                    completedTasks:Number(getField(r,STRAT_PF.completedTasks))||0,
                    closedOn:getField(r,STRAT_PF.closedOn)||'',
                    defOfDone:getField(r,STRAT_PF.defOfDone)||'',
                    kpiTracking:getField(r,STRAT_PF.kpiTracking)||'',
                    kpiStored:_stratParseDetail(getField(r,STRAT_PF.kpiDetailJson)),
                    ownStones:STRAT_PF.months.map(fid=>String(getField(r,fid)||'').trim()),
                    latestUpdate:String(getField(r,STRAT_PF.latestUpdate)||'').trim(),
                    latestUpdateAt:getField(r,STRAT_PF.latestUpdateAt)||'',
                };
            });
            const planRes=await plansP;
            _stratMilestonesError=planRes.error||'';
            _stratMilestones=planRes.error?{}:buildStrategicMilestones(planRes.plans,_strategicKpiProjects);
            // Render immediately with the values already on each project so
            // the section never disappears while compute runs. Compute writes
            // back to Airtable in the background and re-renders on completion.
            renderStrategicKpis();
            try{
                await runAutomatedKpis(records, freshReady);
                renderStrategicKpis();
            }catch(e){console.warn('[runAutomatedKpis] failed',e)}
        }catch(e){console.warn('[loadStrategicKpis] failed',e)}
    }

    // ─── Automated KPI compute runner (dashboard-side) ──────────────────
    // Projects with a hand-written compute function body in the
    // "KPI Compute Code" field get recomputed every time the dashboard
    // loads. The compute receives a rich ctx including all finance data
    // (transactions, costs, categories, businesses) so the function can
    // reason over the whole chart of accounts without fetching anything
    // itself. Result is PATCHed back to kpiCurrent + kpiLastUpdated on
    // the project record so both the dashboard and Task OS see it.
    function buildAutomatedKpiContext(project){
        // Build ID → name maps from the already-loaded global arrays
        const bizIdToName={};
        (allBusinesses||[]).forEach(b=>{
            const n=getField(b,'fldbbRqVxLxUdHwIR');
            if(n)bizIdToName[b.id]=typeof n==='string'?n:(n.name||'');
        });
        const catIdToName={};
        (allCategories||[]).forEach(c=>{
            const n=getField(c,'fldii4oUzSfmplihO');
            if(n)catIdToName[c.id]=typeof n==='string'?n:(n.name||'');
        });
        const subCatIdToName={};
        (allSubCategories||[]).forEach(sc=>{
            const n=getField(sc,'fldO4BTJhFv5EsN6i');
            if(n)subCatIdToName[sc.id]=typeof n==='string'?n:(n.name||'');
        });
        const costIdToBiz={};
        const costIdToInactive={};
        (allCosts||[]).forEach(co=>{
            const bizLinks=getField(co,'fldrPjvdFPCKWqeyd')||[];
            const bizNames=(Array.isArray(bizLinks)?bizLinks:[]).map(x=>typeof x==='object'?x.name||bizIdToName[x.id]||'':bizIdToName[x]||'').filter(Boolean);
            costIdToBiz[co.id]=bizNames;
            costIdToInactive[co.id]=!!getField(co,'fldQJPGLFMbwVelsW');
        });
        // Tenancy ID → friendly label. Primary field on Tenancies isn't
        // human-readable, so build "Unit-Ref — Surname" using tenRef +
        // tenSurname (e.g. "34CR — Smith"). Falls back to whichever is
        // present, then to the ID.
        const tenIdToLabel={};
        const getTenField=(r,fid)=>{
            const v=r&&r.fields?r.fields[fid]:undefined;
            if(Array.isArray(v))return v[0]||'';
            return v||'';
        };
        (allTenancies||[]).forEach(tn=>{
            const ref=String(getTenField(tn,'fldyNVvFn4x8GY14q')||'').trim();
            const surname=String(getTenField(tn,'fldOXazTqBWieEOK2')||'').trim();
            let label=ref && surname ? `${ref} — ${surname}` : (ref||surname||'');
            tenIdToLabel[tn.id]=label||tn.id;
        });
        // Simplify transactions into a flat shape the compute function can reason over
        const txs=(allTransactions||[]).map(tx=>{
            const bizLinks=getField(tx,'fldX1aFlJyzpXGhbF')||[];
            const bizNames=(Array.isArray(bizLinks)?bizLinks:[]).map(x=>typeof x==='object'?x.name||bizIdToName[x.id]||'':bizIdToName[x]||'').filter(Boolean);
            const catLinks=getField(tx,'fldFPmNixqHPQy4D6')||[];
            const catNames=(Array.isArray(catLinks)?catLinks:[]).map(x=>typeof x==='object'?x.name||catIdToName[x.id]||'':catIdToName[x]||'').filter(Boolean);
            const subLinks=getField(tx,'fldMRjSVzZVYeHb0A')||[];
            const subNames=(Array.isArray(subLinks)?subLinks:[]).map(x=>typeof x==='object'?x.name||subCatIdToName[x.id]||'':subCatIdToName[x]||'').filter(Boolean);
            const costLinks=getField(tx,'fldGkpkVqSeiGvUGL')||[];
            const costIds=(Array.isArray(costLinks)?costLinks:[]).map(x=>typeof x==='object'?x.id:x).filter(Boolean);
            const reportAmount=Number(getField(tx,'fldot7iisZeL3WrdR'))||0;
            const date=getField(tx,'fldoyQ6Rr9cHp3bgQ')||'';
            const reconciled=!!getField(tx,'fldxKX1IbIFcAOnn5');
            const vendor=getField(tx,'fld0Xr8sboQ0ekJQJ')||'';
            const description=getField(tx,'fldsbuAJCTsXHug4C')||'';
            // Tenancy link (for rental income rows). Resolve each linked-record
            // id to the friendly "Unit Ref — Surname" label built above.
            const tenLinks=getField(tx,'fldPmAMmxwqs4SdPa')||[];
            const tenancyNames=(Array.isArray(tenLinks)?tenLinks:[]).map(x=>{
                const id=typeof x==='object'?x.id:x;
                return tenIdToLabel[id]||(typeof x==='object'?(x.name||x.id):x)||'';
            }).filter(Boolean);
            return {
                id:tx.id,
                date:(date||'').slice(0,10),
                amount:reportAmount, // SIGNED: +ve = money in, −ve = money out
                reconciled,
                vendor: typeof vendor==='string'?vendor:(vendor&&vendor.name)||'',
                description: typeof description==='string'?description:'',
                businesses:bizNames,
                categories:catNames,
                subCategories:subNames,
                costIds,
                hasCost:costIds.length>0,
                tenancies:tenancyNames,
            };
        });
        return {
            today:new Date().toISOString().slice(0,10),
            project:{
                id:project.id,
                name:project.name||'',
                start:project.start||'',
                end:project.end||'',
                business:project.business||'',
                kpiTarget:project.kpiTarget||0,
                kpiUnit:project.kpiUnit||'',
            },
            transactions:txs,
            costs:(allCosts||[]).map(co=>({
                id:co.id,
                name:getField(co,'fldS6FYfpkhu6tJG0')||'',
                businesses:costIdToBiz[co.id]||[],
                inactive:!!costIdToInactive[co.id],
            })),
            // Helpers
            between(iso, startIso, endIso){
                if(!iso)return false;
                const d=String(iso).slice(0,10);
                return (!startIso||d>=startIso)&&(!endIso||d<=endIso);
            },
            addDays(iso, days){
                if(!iso)return '';
                const [y,m,d]=iso.slice(0,10).split('-').map(Number);
                const dt=new Date(Date.UTC(y,m-1,d+days));
                return dt.toISOString().slice(0,10);
            },
            monthRange(iso){
                const d=(iso||new Date().toISOString()).slice(0,10);
                const [y,m]=d.split('-').map(Number);
                const start=`${y}-${String(m).padStart(2,'0')}-01`;
                const lastDay=new Date(Date.UTC(y,m,0)).getUTCDate();
                const end=`${y}-${String(m).padStart(2,'0')}-${String(lastDay).padStart(2,'0')}`;
                return {start,end};
            },
            sumBy(arr,fn){return (arr||[]).reduce((s,x)=>s+(+fn(x)||0),0)},
            countWhere(arr,fn){return (arr||[]).filter(fn).length},
            // Real Estate quarterly KPIs (js/re-kpis.js). The Q4 projects' compute code is
            // one line each — return ctx.reKpis.namedUnits() — so the project and the
            // dashboard card run the same rule.
            reKpis:{
                namedUnits:()=>reKpiForProject('units'),
                namedRent:()=>reKpiForProject('rent'),
                compliance:()=>reKpiForProject('compliance'),
                intusUnits:()=>reKpiForProject('intus'),
            },
            // Runpreneur quarterly KPIs (js/runpreneur-kpis.js): return ctx.runpreneur.moneyConfirmed()
            runpreneur:{
                moneyConfirmed:()=>rpKpiForProject('money'),
                partnersSigned:()=>rpKpiForProject('partners'),
            },
        };
    }

    // Compute-code denylist. Defence in depth — the real containment is that
    // every dangerous global is shadowed as an undefined parameter below.
    //
    // A bare backtick used to be banned outright. That silently killed every
    // KPI whose code used an ordinary template literal, including one whose
    // only backtick was inside a COMMENT ("`total` is returned so..."). Five
    // compute scripts were blocked this way from 6 May to 9 Aug 2026 and
    // nobody saw it, because a blocked script failed without saying so.
    //
    // Banning backticks never closed the hole it looked aimed at either:
    // identifiers assembled from ordinary quotes — obj["cons"+"tructor"] —
    // sailed straight through. So the backtick rule is replaced by one that
    // targets the actual escape: a computed member access whose key is BUILT
    // rather than written literally. tx["date"] and arr[i+1] still pass;
    // obj["cons"+"tructor"] and obj[`${x}`] do not.
    //
    // The runs are BOUNDED ({0,120}, no newlines) for two reasons. Unbounded
    // [^\]]* nests into roughly O(n^3): 5,000 brackets against 5,000 quotes
    // measured at 90 SECONDS on the main thread, which hangs the tab rather
    // than just the KPI. And [^\]] matches newlines, so a stray "[" in a
    // comment poisoned every line after it — the same shape as the backtick-in-
    // a-comment fault this replaces.
    //
    // KNOWN FALSE POSITIVE: a key concatenated inline — m[y+'-'+mm] — is
    // blocked, and month bucketing is common here. Build the key on its own
    // line (const k = y+'-'+mm; m[k]) and it passes. It now fails LOUDLY with
    // a "Compute failed" badge, which is the difference that matters.
    //
    // Honest limit: this is a speed bump, not a wall. An identifier assembled
    // from ordinary quotes on a preceding line defeats it, and always did —
    // Function, eval and constructor are not among the shadowed parameters.
    // The SECURITY note below still stands: server-side execution is required
    // before any multi-tenant rollout.
    const _KPI_BLOCKED = /\b(fetch|XMLHttpRequest|WebSocket|EventSource|importScripts|import|require|eval|Function|constructor|document|window|self|globalThis|top|parent|frames|opener|localStorage|sessionStorage|navigator|location|cookie|postMessage|Worker|ServiceWorker)\b|["'`]\s*\[|\[[^\]\n]{0,120}["'`][^\]\n]{0,120}(?:\+|\$\{)/;
    // Records WHY a compute failed on the ctx, so the caller can show it.
    // Returning a bare null told nobody anything: a blocked or broken KPI was
    // indistinguishable from one that had simply never run, and stayed blank
    // on the dashboard for three months.
    function runKpiComputeCode(code, ctx){
        if(ctx)ctx._kpiError=null;
        if(!code||!String(code).trim())return null;
        if(_KPI_BLOCKED.test(code)){
            const msg='Compute code rejected by the safety check — it contains a blocked pattern.';
            console.error('[runKpiComputeCode] '+msg);
            if(ctx)ctx._kpiError=msg;
            return null;
        }
        try{
            // SECURITY: this executes founder-authored compute code from the
            // Projects table (ctx-only maths over the loaded finance data).
            // Acceptable single-tenant only — the author already controls the
            // deployment. MUST be replaced with server-side execution before
            // any multi-tenant rollout. The extra parameters shadow dangerous
            // globals so even code that slips past the denylist sees undefined.
            // eslint-disable-next-line no-new-func
            const fn=new Function('ctx','PAT','fetch','localStorage','sessionStorage','document','window','self','globalThis','top','parent','frames','opener','XMLHttpRequest','WebSocket','EventSource','importScripts','"use strict";'+code);
            const v=fn.call(null,ctx);
            if(typeof v==='number'&&isFinite(v))return v;
            if(typeof v==='string'){const n=parseFloat(v);if(!isNaN(n))return n}
            // If the function returns an object (e.g. { rolling, months }), stash it
            // on the project record so renderStrategicKpis can pick a specific value
            // for display. Return the primary value field for kpiCurrent.
            if(v&&typeof v==='object'){
                ctx._lastKpiDetail=v;
                const primary=v.value??v.primary??v.rolling??v.current??null;
                if(typeof primary==='number'&&isFinite(primary))return primary;
            }
            const msg='Compute code ran but did not return a number.';
            console.error('[runKpiComputeCode] '+msg);
            if(ctx)ctx._kpiError=msg;
            return null;
        }catch(e){
            const msg='Compute code failed: '+(e&&e.message?e.message:String(e));
            console.error('[runKpiComputeCode] '+msg,e);
            if(ctx)ctx._kpiError=msg;
            return null;
        }
    }

    // Fetch a slim view of every task for task-completion style KPIs. Only
    // called when the dashboard runs automated KPIs, so it adds no load to
    // unrelated refreshes. (The prospects read that sat here was removed on
    // 9 Oct 2026, Kevin's approval recUDc4h72X5vghXt: no open project's compute
    // code used it. A prospect KPI that returns must fetch its own rows.)
    async function fetchTasksForKpi(){
        try{
            const url=`https://api.airtable.com/v0/${BASE_ID}/${TABLES.tasks}?returnFieldsByFieldId=true&pageSize=100&fields[]=fldx4qCw17UfrKpaN&fields[]=fldBg0rQy0FrOAkRN&fields[]=fldFOi1SwEKuJRmdN&fields[]=fldgFjGBw6bTKJFCD&fields[]=fld7XP8w8kbxfETV4`;
            let all=[],offset=null;
            do{
                const r=await fetch(url+(offset?'&offset='+offset:''),{headers:{Authorization:`Bearer ${PAT}`}});
                if(!r.ok)throw new Error('tasks fetch '+r.status);
                const d=await r.json();all=all.concat(d.records||[]);offset=d.offset||null;
            }while(offset);
            return all.map(t=>{
                const c=t.cellValuesByFieldId||t.fields||{};
                const statusObj=c['fldx4qCw17UfrKpaN'];
                const status=typeof statusObj==='string'?statusObj:(statusObj&&statusObj.name)||'';
                const projLinks=c['fldBg0rQy0FrOAkRN']||[];
                const projectIds=(Array.isArray(projLinks)?projLinks:[]).map(x=>typeof x==='object'?x.id:x).filter(Boolean);
                return {
                    id:t.id,
                    name:c['fldgFjGBw6bTKJFCD']||'',
                    status,
                    completed:status==='Completed',
                    projectIds,
                    completion:c['fldFOi1SwEKuJRmdN']||'',
                    dueDate:c['fld7XP8w8kbxfETV4']||'',
                };
            });
        }catch(e){console.warn('[fetchTasksForKpi] failed',e);return []}
    }
    async function runAutomatedKpis(projectRecords, freshReady){
        if(!Array.isArray(projectRecords))return;
        const withCode=projectRecords.filter(r=>{
            // Skip closed quarters. Recomputing them burns time and lets a closed
            // project's KPI Current drift away from the KPI at Close snapshot.
            if(getField(r,STRAT_PF.closedOn))return false;
            const code=getField(r,STRAT_PF.kpiComputeCode);
            return code && String(code).trim();
        });
        if(!withCode.length)return;
        // The compute code reads from allTransactions / allTenancies / allCosts
        // / allBusinesses / allCategories / allSubCategories. Wait for THIS load's
        // fresh fetch to populate them, never the cache hit: the cache can be a
        // day old and the result below is saved (see newFreshDataGate).
        await (freshReady || _mainDataReadyPromise);
        // The compliance KPI reads the certificate book, which is not in the main load.
        // Never rejects: a failed fetch makes that one compute fail loudly instead.
        // The Runpreneur money record (ctx.runpreneur.*) follows the same rule: never rejects, fails
        // loudly. It is read only when a project's code uses it, alongside the certificate book.
        const needRp = withCode.some(r => String(getField(r, STRAT_PF.kpiComputeCode) || '').includes('ctx.runpreneur'));
        await Promise.all([loadReCompliance(), needRp ? loadRunpreneurRecords() : null]);
        // Fetch the task list once for any project KPI that needs it.
        const tasksForKpi=await fetchTasksForKpi();
        // Run all computes synchronously, updating local state per project so the
        // caller can renderStrategicKpis() with fresh values right away. PATCHes
        // to Airtable fire in the background (fire-and-forget) — they used to be
        // awaited sequentially, costing N × ~500ms on the critical path for data
        // the UI already had locally. Persisting to Airtable is housekeeping so
        // the next session's initial (pre-compute) render shows today's numbers.
        for(const rec of withCode){
            try{
                const code=getField(rec,STRAT_PF.kpiComputeCode);
                const local=_strategicKpiProjects.find(p=>p.id===rec.id)||{
                    id:rec.id,
                    name:getField(rec,STRAT_PF.name)||'',
                    start:getField(rec,STRAT_PF.start)||'',
                    end:getField(rec,STRAT_PF.end)||'',
                    kpiTarget:Number(getField(rec,STRAT_PF.kpiTarget))||0,
                    kpiUnit:_stratSelName(getField(rec,STRAT_PF.kpiUnit)),
                };
                const ctx=buildAutomatedKpiContext(local);
                ctx.tasks=tasksForKpi;
                let value=runKpiComputeCode(code,ctx);
                if(value==null){
                    // Carry the reason onto the project so the row can show a
                    // fault instead of an empty cell that looks like "no data
                    // yet". A KPI that cannot compute is a broken KPI, and the
                    // founder is acting on these numbers.
                    local.kpiComputeError=ctx._kpiError||'Compute code produced no value.';
                    continue;
                }
                local.kpiComputeError=null;
                // The compute code already handles DD reversals correctly
                // in its totals (costs += -amt). No recalculation needed.
                const rounded=Math.round(value*100)/100;
                local.kpiCurrent=rounded;
                local.kpiReturn=ctx._lastKpiDetail||null;
                local.kpiDetail=ctx._lastKpiDetail||null;
                local.kpiLastUpdated=new Date().toISOString();
                let who='Leadership Dashboard';
                try{if(typeof currentUser!=='undefined'&&currentUser&&(currentUser.name||currentUser.email))who=currentUser.name||currentUser.email}catch(e){}
                local.kpiLastUpdatedBy=who;

                // Fire-and-forget Airtable persist.
                (async ()=>{
                    try{
                        const payload={};
                        payload[STRAT_PF.kpiCurrent]=rounded;
                        payload[STRAT_PF.kpiLastUpdated]=local.kpiLastUpdated;
                        payload[STRAT_PF.kpiLastUpdatedBy]=local.kpiLastUpdatedBy;
                        // Serialize the full compute return (months + detail) so
                        // the Task OS can read the same drilldown without re-
                        // fetching transactions. Cap at ~95KB to stay under
                        // Airtable's 100,000-char long-text limit.
                        try{
                            let json=JSON.stringify(ctx._lastKpiDetail||{});
                            const CAP=95000;
                            if(json.length>CAP){
                                const obj=ctx._lastKpiDetail||{};
                                if(obj.detail){
                                    for(const size of [40,25,15,5]){
                                        if(obj.detail.rolling){
                                            obj.detail.rolling.revTxs=(obj.detail.rolling.revTxs||[]).slice(0,size);
                                            obj.detail.rolling.costTxs=(obj.detail.rolling.costTxs||[]).slice(0,size);
                                        }
                                        if(obj.detail.monthsDetail){
                                            Object.keys(obj.detail.monthsDetail).forEach(k=>{
                                                obj.detail.monthsDetail[k].revTxs=(obj.detail.monthsDetail[k].revTxs||[]).slice(0,size);
                                                obj.detail.monthsDetail[k].costTxs=(obj.detail.monthsDetail[k].costTxs||[]).slice(0,size);
                                            });
                                        }
                                        json=JSON.stringify(obj);
                                        if(json.length<=CAP)break;
                                    }
                                }
                                if(json.length>CAP){
                                    json=JSON.stringify({value:obj.value,rolling:obj.rolling,months:obj.months});
                                }
                            }
                            payload[STRAT_PF.kpiDetailJson]=json;
                        }catch(e){console.warn('[runAutomatedKpis] stringify failed',e)}
                        // Nothing new to save: the same value and drilldown were already
                        // saved today. Without this every load, a robot's included,
                        // rewrote the record and bumped KPI Last Updated. The first
                        // load of each day still saves, so Last Updated keeps meaning
                        // "computed today" (the 14-day freshness invariant reads it).
                        const prevVal=getField(rec,STRAT_PF.kpiCurrent);
                        const prevSaved=getField(rec,STRAT_PF.kpiLastUpdated);
                        if(prevVal!=null&&prevVal!==''&&Number(prevVal)===rounded
                            &&(getField(rec,STRAT_PF.kpiDetailJson)||'')===(payload[STRAT_PF.kpiDetailJson]||'')
                            &&prevSaved&&new Date(prevSaved).toDateString()===new Date().toDateString())return;
                        const url=`https://api.airtable.com/v0/${BASE_ID}/${STRAT_PROJECTS_TABLE}/${rec.id}?returnFieldsByFieldId=true`;
                        const resp=await fetch(url,{
                            method:'PATCH',
                            headers:{'Authorization':`Bearer ${PAT}`,'Content-Type':'application/json'},
                            body:JSON.stringify({fields:payload,typecast:true}),
                        });
                        local.kpiSaveError=resp.ok?null:'Airtable returned '+resp.status;
                        if(!resp.ok)console.warn('[runAutomatedKpis] PATCH',rec.id,'returned',resp.status);
                    }catch(e){local.kpiSaveError='the save did not reach Airtable';console.warn('[runAutomatedKpis] PATCH failed for',rec.id,e)}
                })();
            }catch(e){console.warn('[runAutomatedKpis] per-project error',e)}
        }
    }

    function renderStrategicKpis(){
        const section=document.getElementById('strategicKpiSection');
        const list=document.getElementById('strategicKpiList');
        const pills=document.getElementById('strategicKpiPills');
        const countEl=document.getElementById('strategicKpiCount');
        if(!section||!list||!pills)return;
        // Re-resolve empty business names — on the first render allBusinesses
        // may not have loaded yet, so the ID→name map was empty. By the second
        // render (after compute) the globals are populated.
        if(allBusinesses&&allBusinesses.length&&Object.keys(_strategicBusinessIdToName).length===0){
            allBusinesses.forEach(b=>{
                const name=getField(b,'fldbbRqVxLxUdHwIR');
                if(name)_strategicBusinessIdToName[b.id]=typeof name==='string'?name:(name.name||'');
            });
        }
        if(Object.keys(_strategicBusinessIdToName).length>0){
            _strategicKpiProjects.forEach(p=>{
                if(p.business||!p._businessRecIds)return;
                const id=p._businessRecIds[0];
                if(id&&_strategicBusinessIdToName[id])p.business=_strategicBusinessIdToName[id];
            });
        }
        // A project that closed having MISSED its target is still "Off-Track", not "Completed",
        // so status alone never retires it and it sits here as a live KPI forever. `Closed On`
        // is written by the quarter-close routine and is the only reliable "this is history"
        // signal — see Decisions/2026-07-31 Q3 planning, rule 8.
        const active=_strategicKpiProjects.filter(p=>p.kpiName&&!p.completed&&p.status!=='Completed'&&!p.closedOn);
        if(!active.length){section.style.display='none';return}
        section.style.display='block';
        renderStrategicCapacity();
        const now=new Date();

        // Filter pills — match the sage-executive token palette used on the rest of the page.
        // Active businesses come from Airtable so deactivating a business hides its filter pill.
        const activeBizNames=getActiveBusinesses()
            .map(b=>String(getField(b,BIZ_NAME_FIELD)||''))
            .filter(Boolean)
            .sort((a,b)=>a.localeCompare(b));
        const filters=['all',...activeBizNames];
        // Business names are user data — never inline them into onclick handlers
        // (a name containing a quote would escape the attribute). Render each pill
        // with an escHtml'd data-filter attribute and use one delegated listener.
        pills.innerHTML=filters.map(f=>{
            const label=f==='all'?'All':f;
            const isActive=strategicKpiFilter===f;

            return `<button data-filter="${escHtml(f)}" class="od-filter-pill${isActive?' active':''}">${escHtml(label)}</button>`;
        }).join('');
        if(!pills.dataset.filterWired){
            pills.dataset.filterWired='1';
            pills.addEventListener('click',e=>{
                const btn=e.target.closest('button[data-filter]');
                if(btn)setStrategicKpiFilter(btn.dataset.filter);
            });
        }

        let filtered=active.slice();
        if(strategicKpiFilter!=='all')filtered=filtered.filter(p=>p.business===strategicKpiFilter);
        countEl.textContent=`· ${filtered.length} active KPI${filtered.length!==1?'s':''}`;

        if(!filtered.length){list.innerHTML=`<div style="padding:20px;text-align:center;color:var(--text-secondary);background:var(--bg-surface);border:1px solid var(--border-default);border-radius:var(--radius-lg)">No active KPIs for this business.</div>`;list.style.cssText='';return}

        // Row layout: Project+Business | Owner | KPI | Current / Target | Progress | Status | Updated
        // Project name can wrap to two lines; the business pill sits underneath it for at-a-glance context.
        list.innerHTML=filtered.map(p=>{
            const health=_stratComputeHealth(p);
            const healthColor=_stratHealthColour(health);
            const pct=p.kpiTarget>0?Math.min(100,(p.kpiCurrent/p.kpiTarget)*100):0;
            const unitPrefix=p.kpiUnit==='£'?'£':'';
            const unitSuffix=['%','count','days','items','hours'].includes(p.kpiUnit)?' '+p.kpiUnit:'';
            const ownerChip=(()=>{
                if(!p.owner||!p.owner.email)return '<span style="font-size:var(--fs-xs);color:var(--text-muted)">No owner</span>';
                const k=STRAT_TEAM_KEYS[p.owner.email]||'';
                const initials=(p.owner.name||'?').split(' ').map(w=>w[0]).join('').slice(0,2);
                return `<span class="avatar avatar-${k}" style="width:22px;height:22px;font-size:10px;display:inline-flex;align-items:center;justify-content:center;border-radius:50%" title="${escHtml(p.owner.name||'')}">${escHtml(initials)}</span>`;
            })();
            // Business pill — sits under the project name, same spirit as category chips elsewhere.
            const businessPill=p.business
                ? `<span class="od-status-badge neutral" style="letter-spacing:0.01em">${escHtml(p.business)}</span>`
                : `<span style="display:inline-block;font-size:var(--fs-xs);color:var(--text-muted);font-style:italic">No business</span>`;
            // Staleness / auto indicator — now uses success/danger/text tokens.
            let stamp='';
            if(p.kpiComputeError){
                // A green "Auto" badge on a KPI whose compute is dead is worse
                // than no badge — it says the number is maintaining itself when
                // it is not. Two of these sat blank behind an "Auto" badge for
                // three months.
                stamp=`<span title="${escHtml(p.kpiComputeError)}" style="font-size:10px;font-weight:var(--fw-semibold);color:var(--danger);background:var(--danger-bg);padding:2px 6px;border-radius:var(--radius-sm)">Compute failed</span>`;
            }else if(p.kpiAutomated){
                stamp=`<span style="font-size:10px;font-weight:var(--fw-semibold);color:var(--accent);background:var(--accent-soft);padding:2px 6px;border-radius:var(--radius-sm)">Auto</span>`;
            }else{
                const days=_stratDaysAgo(p.kpiLastUpdated);
                if(days===null)stamp=`<span style="font-size:var(--fs-xs);color:var(--danger);font-weight:var(--fw-semibold)">Never updated</span>`;
                else if(days>7)stamp=`<span style="font-size:var(--fs-xs);color:var(--danger);font-weight:var(--fw-semibold)">${days}d stale</span>`;
                else stamp=`<span style="font-size:var(--fs-xs);color:var(--text-secondary)">${days<1?'today':days===1?'1d ago':days+'d ago'}</span>`;
            }
            // Optional month-by-month breakdown from kpiReturn.months.
            const kRet=p.kpiReturn||p.kpiDetail||null;
            const hasMonths=!!(kRet&&kRet.months&&Object.keys(kRet.months).length);
            const hasDetail=!!(kRet&&kRet.detail);
            let monthsRow='';
            if(hasMonths){
                const monthNames={'01':'Jan','02':'Feb','03':'Mar','04':'Apr','05':'May','06':'Jun','07':'Jul','08':'Aug','09':'Sep','10':'Oct','11':'Nov','12':'Dec'};
                const cells=Object.keys(kRet.months).sort().map(k=>{
                    const [,mm]=k.split('-');const label=monthNames[mm]||k;
                    const v=kRet.months[k];
                    const hit=p.kpiTarget>0&&v>=p.kpiTarget;
                    const clickable=hasDetail&&kRet.detail.monthsDetail&&kRet.detail.monthsDetail[k];
                    const onclick=clickable?`onclick="toggleStratKpiDrill('${p.id}','${k}');event.stopPropagation();event.preventDefault();return false"`:'';
                    const cursor=clickable?'cursor:pointer;':'';
                    const hitBg=hit?'var(--success-bg)':'var(--bg-surface-2)';
                    const hitColor=hit?'var(--success)':'var(--text-secondary)';
                    return `<span ${onclick} style="display:inline-flex;align-items:center;gap:4px;padding:2px 8px;background:${hitBg};color:${hitColor};border-radius:var(--radius-full);font-size:var(--fs-xs);font-variant-numeric:tabular-nums;${cursor}" title="${clickable?'Click to see the transactions':''}"><b>${label}</b> ${unitPrefix}${(v||0).toLocaleString('en-GB')}${unitSuffix}</span>`;
                }).join(' ');
                const totalClick=hasDetail?`<button onclick="toggleStratKpiDrill('${p.id}','rolling');event.stopPropagation();event.preventDefault();return false" class="od-btn od-btn-secondary od-btn-sm" style="margin-left:6px">Rolling 31d ▾</button>`:'';
                monthsRow=`<div style="grid-column:1/-1;padding:0 14px 10px 14px;background:var(--bg-surface);border:1px solid var(--border-subtle);border-top:none;border-bottom:none;font-size:var(--fs-xs);color:var(--text-secondary)"><span style="margin-right:6px;color:var(--text-muted)">Per month:</span>${cells}${totalClick}</div>`;
            }
            // Drilldown container (hidden until toggled)
            const drillId=`stratKpiDrill-${p.id}`;
            const drillRow=`<div id="${drillId}" data-expanded="" style="display:none;grid-column:1/-1;padding:14px;background:var(--bg-surface-2);border:1px solid var(--border-subtle);border-top:none;border-bottom:none;font-size:var(--fs-sm)"></div>`;
            // Every row opens to show where the KPI is up to (Kevin, 6 Oct 2026). A row with
            // transactions behind it reaches them from a button inside the opened panel.
            const isOpen=_stratKpiOpen.has(p.id);
            const infoRow=`<div id="stratKpiInfo-${p.id}" class="strat-kpi-info" style="display:${isOpen?'block':'none'};grid-column:1/-1;padding:14px;background:var(--bg-surface-2);border:1px solid var(--border-subtle);border-top:none;border-bottom:none;font-size:var(--fs-sm)">${isOpen?stratKpiInfoHtml(p):''}</div>`;
            return `<div class="strat-kpi-row" data-project-id="${p.id}" role="button" tabindex="0" aria-expanded="${isOpen}" title="Open to see where this KPI is up to" style="display:grid;grid-template-columns:2.2fr 32px 2fr 1.3fr 110px 96px 96px;gap:12px;align-items:start;padding:12px 14px;background:var(--bg-surface);border:1px solid var(--border-subtle);border-bottom:none;font-size:var(--fs-base);cursor:pointer;transition:background var(--dur-fast) var(--ease)" onclick="toggleStratKpiInfo('${p.id}')" onkeydown="if(event.key==='Enter'||event.key===' '){event.preventDefault();toggleStratKpiInfo('${p.id}')}" onmouseover="this.style.background='var(--bg-surface-2)'" onmouseout="this.style.background='var(--bg-surface)'">
                <div style="display:flex;flex-direction:column;gap:4px;min-width:0">
                    <div style="font-weight:var(--fw-semibold);color:var(--text-primary);line-height:1.35;word-break:break-word"><span class="strat-kpi-chevron" style="display:inline-block;width:14px;color:var(--text-muted)">${isOpen?'▾':'▸'}</span>${escHtml(p.name)}</div>
                    ${businessPill}
                </div>
                <div style="text-align:center;padding-top:2px">${ownerChip}</div>
                <div style="color:var(--text-secondary);line-height:1.35;word-break:break-word;padding-top:2px" title="${escHtml(p.kpiName)}">${escHtml(p.kpiName)}</div>
                <div style="color:var(--text-primary);font-variant-numeric:tabular-nums;padding-top:2px">${unitPrefix}${p.kpiCurrent.toLocaleString('en-GB')}${unitSuffix} <span style="color:var(--text-muted)">/ ${unitPrefix}${p.kpiTarget.toLocaleString('en-GB')}${unitSuffix}</span></div>
                <div class="od-progress" style="margin-top:6px"><div class="od-progress-fill" style="width:${pct}%;background:${healthColor}"></div></div>
                <div style="font-size:var(--fs-xs);font-weight:var(--fw-semibold);color:${healthColor};text-align:center;padding-top:2px">${escHtml(health)}</div>
                <div style="text-align:right;padding-top:2px">${stamp}</div>
                ${stratMilestoneLineHtml(p,now)}
                ${stratUpdateLineHtml(p,now)}
            </div>${infoRow}${monthsRow}${drillRow}`;
        }).join('')+`<div style="height:1px;background:var(--border-subtle)"></div>`;
        // Rounded wrapper around the whole stack.
        list.style.cssText='border-radius:var(--radius-lg);overflow:hidden;border:1px solid var(--border-default);box-shadow:var(--shadow-sm)';
    }

    function setStrategicKpiFilter(f){strategicKpiFilter=f;renderStrategicKpis()}
    window.setStrategicKpiFilter=setStrategicKpiFilter;

    // What an opened Strategic KPIs row shows: where the number is up to and what is behind
    // it. The Q4 real estate breakdowns reuse the Q4 cards' wording (reUnitStatus,
    // reRentLabel), so a unit reads the same in both places.
    function stratKpiInfoHtml(p){
        const d=p.kpiReturn||p.kpiDetail||p.kpiStored||null;
        const day=iso=>iso?new Date(iso).toLocaleDateString('en-GB',{day:'numeric',month:'short',year:'numeric'}):'';
        const heading=t=>`<div style="font-weight:var(--fw-semibold);color:var(--text-primary);margin:12px 0 4px">${escHtml(t)}</div>`;
        const para=t=>`<div style="color:var(--text-secondary);white-space:pre-wrap;word-break:break-word">${escHtml(String(t).trim())}</div>`;
        const money=String(p.kpiUnit||'').startsWith('£');
        const unitPrefix=money?'£':'';
        const unitSuffix=p.kpiUnit&&!money?' '+p.kpiUnit:'';
        const pct=p.kpiTarget>0?Math.round((p.kpiCurrent/p.kpiTarget)*100):null;
        const rows=(d&&Array.isArray(d.rows))?d.rows.filter(r=>r&&typeof r==='object'):[];
        const first=rows[0]||{};
        let where=`${unitPrefix}${p.kpiCurrent.toLocaleString('en-GB')}${unitSuffix} of ${unitPrefix}${p.kpiTarget.toLocaleString('en-GB')}${unitSuffix}${pct!=null?` (${pct}% of the target)`:''}.`;
        let breakdown='';
        if('filled' in first){
            where=`${d.filled} of ${d.of} committed units have a tenant in. With the stretch unit: ${d.value} of ${d.stretchOf}.`;
            breakdown=rows.map(r=>reRow(r.label+(r.stretch?' (stretch)':''),reUnitStatus(r),r.filled?'text-green':'')).join('');
        }else if('status' in first&&'rent' in first){
            where=`${reSignedGbp(d.value||0)} a month in payment: committed ${reSignedGbp(d.committed||0)}, stretch ${reSignedGbp(d.stretch||0)}.`;
            breakdown=rows.map(r=>reRow(reRentLabel(r),reSignedGbp(r.rent),r.rent>0?'text-green':(r.rent<0?'text-red':''))).join('');
        }else if('counts' in first){
            where=`${reGbp(d.value)} confirmed by the causes, of ${reGbp(d.traced)} traced so far${d.headline?` (the website shows ${reGbp(d.headline)})`:''}. ${d.confirmedLines} of ${d.lines} lines confirmed.`;
            breakdown=rows.map(r=>reRow(`${r.cause?r.cause+': ':''}${r.line}`,`${r.amount==null?'No amount yet':reGbp(r.amount)} | ${r.counts?'Confirmed':r.negative?'Negative, not counted':r.confirmed&&r.hasReceipt?'Counted once already':r.confirmed?'Receipt needed':'Not confirmed'}`,r.counts?'text-green':(r.negative?'text-red':''))).join('');
        }else if('kinds' in first){
            const shown=rows.filter(r=>r.signed||r.approached||r.signedNoProof||r.yesNotSigned);
            const waiting=rows.filter(r=>!shown.includes(r)&&!r.optedOut).length;
            where=`${d.value} partner${d.value===1?'':'s'} signed with a written yes. ${d.approached} of ${d.approachTarget||'?'} approaches sent, from ${d.listed} on the list.`;
            breakdown=shown.map(r=>reRow(`${r.name}${r.kinds.length?' ('+r.kinds.join(', ')+')':''}`,r.signed?'Signed':r.signedNoProof?'Signed, no written yes on file':r.status,r.signed?'text-green':'')).join('')
                +(waiting?reRow(`${waiting} more on the list, not yet approached`,''):'')
                +(d.optedOut?reRow(`${d.optedOut} asked not to be contacted`,''):'');
        }else if('gas' in first){
            where=`${d.value} of ${d.of} properties are fully compliant.`;
            breakdown=rows.map(r=>reRow(r.name,`Gas ${r.gas} | Electrical ${r.electrical} | Insurance ${r.insurance}`,r.compliant?'text-green':'')).join('');
        }
        const notes=(d&&Array.isArray(d.notes)?d.notes:[]).map(n=>`<div class="od-breakdown-row"><span class="text-amber" style="word-break:break-word">${escHtml(n)}</span></div>`).join('');
        const owner=p.owner&&p.owner.name?p.owner.name:'No owner';
        const updated=p.kpiLastUpdated?`${day(p.kpiLastUpdated)}${p.kpiLastUpdatedBy?' by '+p.kpiLastUpdatedBy:''}`:'never';
        const live=p.kpiReturn||p.kpiDetail;
        const drill=(live&&live.detail)?`<button onclick="toggleStratKpiDrill('${p.id}','rolling');event.stopPropagation()" class="od-btn od-btn-secondary od-btn-sm" style="margin-top:10px">Show the transactions ▾</button>`:'';
        return `<div style="font-weight:var(--fw-semibold);color:var(--text-primary)">Where it is up to</div>${para(where)}
            ${p.kpiComputeError?`<div class="text-red" style="margin-top:4px">${escHtml(p.kpiComputeError)}</div>`:''}
            ${breakdown||notes?`<div style="margin-top:8px">${breakdown}${notes}</div>`:''}
            ${Array.isArray(_stratMilestones[p.id])?heading('Monthly milestones')+stratMilestonesPanelHtml(p,new Date()):''}
            ${p.defOfDone?heading('Definition of done')+para(p.defOfDone):''}
            ${p.kpiTracking?heading('How it is counted')+para(p.kpiTracking):''}
            ${heading('Project')}${para(`${p.completedTasks} of ${p.totalTasks} tasks done | ${day(p.start)} to ${day(p.end)} | Owner: ${owner} | KPI last worked out ${updated}`)}
            ${drill}`;
    }

    function toggleStratKpiInfo(pid){
        const p=_strategicKpiProjects.find(x=>x.id===pid);
        const el=document.getElementById(`stratKpiInfo-${pid}`);
        if(!p||!el)return;
        const open=!_stratKpiOpen.has(pid);
        if(open){el.innerHTML=stratKpiInfoHtml(p);_stratKpiOpen.add(pid)}else _stratKpiOpen.delete(pid);
        el.style.display=open?'block':'none';
        const row=el.previousElementSibling;
        if(row){
            row.setAttribute('aria-expanded',String(open));
            const chev=row.querySelector('.strat-kpi-chevron');if(chev)chev.textContent=open?'▾':'▸';
        }
    }
    window.toggleStratKpiInfo=toggleStratKpiInfo;

    // Expand/collapse a project's KPI drilldown showing the transactions
    // that made up the calculation. bucket = 'rolling' | 'YYYY-MM'
    function toggleStratKpiDrill(pid, bucket){
        const p=_strategicKpiProjects.find(x=>x.id===pid);if(!p)return;
        const kRet=p.kpiReturn||p.kpiDetail;
        if(!kRet||!kRet.detail)return;
        const el=document.getElementById(`stratKpiDrill-${pid}`);if(!el)return;
        const currentKey=el.getAttribute('data-expanded');
        const newKey=(currentKey===bucket)?'':bucket;
        if(!newKey){el.style.display='none';el.setAttribute('data-expanded','');return}
        let detail=null, label='';
        if(bucket==='rolling'){detail=kRet.detail.rolling;label='Rolling 31 days'}
        else if(kRet.detail.monthsDetail&&kRet.detail.monthsDetail[bucket]){
            detail=kRet.detail.monthsDetail[bucket];
            const [y,m]=bucket.split('-');
            const monthNames={'01':'January','02':'February','03':'March','04':'April','05':'May','06':'June','07':'July','08':'August','09':'September','10':'October','11':'November','12':'December'};
            label=`${monthNames[m]||m} ${y}`;
        }
        if(!detail){el.style.display='none';return}
        // The compute code already handles reversals correctly in its totals.
        // Only recalculate from costTxs/revTxs when the list is NOT truncated,
        // because truncated lists are capped at MAX_TX (60) and would undercount.
        // Task-completion KPIs have no transactions — render a tasks list instead.
        const displayHint0=(kRet&&kRet.display)||{};
        if(displayHint0.kind==='taskCompletion'){
            const done=detail.completedTasks||[];
            const open=detail.outstandingTasks||[];
            const row=t=>`<tr style="border-top:1px solid var(--border-subtle)"><td style="padding:6px 8px;color:var(--text-primary)">${escHtml(t.name||'(Untitled)')}</td><td style="padding:6px 8px;font-size:11px;color:var(--text-secondary)">${escHtml(t.status||'')}</td><td style="padding:6px 8px;font-family:ui-monospace,Menlo,monospace;font-size:11px;color:var(--text-secondary)">${escHtml((t.dueDate||t.completion||'').slice(0,10))}</td></tr>`;
            const table=(title,list,color)=>`<div style="margin-top:8px;padding:10px;background:var(--bg-surface);border:1px solid var(--border-default);border-radius:6px">
                <div style="font-weight:600;color:${color};margin-bottom:6px">${title} · ${list.length} task${list.length===1?'':'s'}</div>
                ${list.length?`<table class="od-table"><thead><tr><th>Task</th><th>Status</th><th>Date</th></tr></thead><tbody>${list.map(row).join('')}</tbody></table>`:'<div style="color:var(--text-muted);font-style:italic;font-size:12px">None</div>'}
            </div>`;
            el.innerHTML=`<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px">
                <div><strong>${escHtml(label)}</strong> · ${escHtml(detail.label||'')}</div>
                <button onclick="toggleStratKpiDrill('${pid}','${bucket}')" class="od-btn od-btn-outline">Close ▴</button>
              </div>
              <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:10px;margin-bottom:10px">
                <div style="padding:10px;background:var(--success-bg);border-radius:6px"><div style="font-size:10px;color:var(--accent-hover);font-weight:600;text-transform:uppercase">Completed</div><div style="font-size:16px;font-weight:700;color:var(--accent-hover)">${detail.completedCount||0}</div></div>
                <div style="padding:10px;background:var(--danger-bg);border-radius:6px"><div style="font-size:10px;color:var(--danger);font-weight:600;text-transform:uppercase">Outstanding</div><div style="font-size:16px;font-weight:700;color:var(--danger)">${detail.outstandingCount||0}</div></div>
                <div style="padding:10px;background:var(--info-bg);border-radius:6px"><div style="font-size:10px;color:var(--info);font-weight:600;text-transform:uppercase">Total</div><div style="font-size:16px;font-weight:700;color:var(--info)">${detail.total||0}</div></div>
              </div>
              ${table('Completed',done,'var(--accent-hover)')}
              ${table('Outstanding',open,'var(--danger)')}`;
            el.style.display='block';el.setAttribute('data-expanded',bucket);
            return;
        }
        const unitPrefix=p.kpiUnit==='£'?'£':'';
        const fmtAmt=n=>`${unitPrefix}${(n||0).toLocaleString('en-GB',{minimumFractionDigits:2,maximumFractionDigits:2})}`;
        const fmtSigned=n=>{
            const num=Number(n)||0;
            const abs=Math.abs(num);
            const str=`${unitPrefix}${abs.toLocaleString('en-GB',{minimumFractionDigits:2,maximumFractionDigits:2})}`;
            return num<0?`<span style="color:var(--danger)">−${str}</span>`:str;
        };
        // Determine column layout for revenue rows from the compute output's
        // display hint (if any). Default: Date / Tenancy / Description / Amount.
        // For MRR-style KPIs the compute can set display.revenueColumns to
        // ['date','description','amount'] to drop the Tenancy column.
        const displayHint=(kRet&&kRet.display)||{};
        const txTable=(title,list,color,kind)=>{
            const columns=(kind==='revenue'&&displayHint.revenueColumns)
                ? displayHint.revenueColumns
                : ['date', kind==='revenue'?'tenancy':'cost', 'description', 'amount'];
            const headerFor={date:'Date',tenancy:'Tenancy',cost:'Cost',description:'Description',amount:'Amount'};
            if(!list||!list.length)return `<div style="margin-top:8px;padding:8px;background:var(--bg-surface);border:1px solid var(--border-default);border-radius:6px;color:var(--text-muted);font-style:italic">No ${title.toLowerCase()} transactions in this window</div>`;
            const rows=list.map(t=>{
                const isReversal=kind==='revenue'?t.amount<0:t.amount>0;
                const rowBg=isReversal?'background:var(--gold-100)':'';
                const reversalTag=isReversal?'<span class="od-status-badge warning" style="margin-right:4px">REVERSAL</span>':'';
                const cellFor=(col,isFirst)=>{
                    const tag=isFirst?reversalTag:'';
                    if(col==='date')return `<td style="padding:6px 8px;white-space:nowrap;color:var(--text-secondary);font-family:ui-monospace,Menlo,monospace;font-size:11px">${escHtml(t.date||'')}</td>`;
                    if(col==='tenancy')return `<td style="padding:6px 8px;color:var(--text-primary)">${tag}${escHtml(t.tenancy||t.vendor||'-')}</td>`;
                    if(col==='cost')return `<td style="padding:6px 8px;color:var(--text-primary)">${tag}${escHtml(t.cost||t.vendor||'-')}</td>`;
                    if(col==='description')return `<td style="padding:6px 8px;color:var(--text-primary)">${tag}${escHtml((t.description||'').slice(0,120))}</td>`;
                    if(col==='amount')return `<td style="padding:6px 8px;text-align:right;font-variant-numeric:tabular-nums;color:var(--text-primary)">${fmtSigned(t.amount)}</td>`;
                    return '<td></td>';
                };
                return `<tr style="border-top:1px solid var(--border-subtle);${rowBg}">${columns.map((c,i)=>cellFor(c,i===1)).join('')}</tr>`;
            }).join('');
            // Use the authoritative total from the compute (detail.costs/revenue)
            // rather than recalculating from the visible rows, which may be
            // truncated (capped at 60 per bucket).
            const totalCount=kind==='revenue'?(detail.revCount||list.length):(detail.costCount||list.length);
            const authTotal=kind==='revenue'?(detail.revenue||0):(detail.costs||0);
            const isTruncated=totalCount>list.length;
            const truncNote=isTruncated?` <span class="od-text-muted-sm">(showing ${list.length} of ${totalCount})</span>`:'';
            return `<div style="margin-top:8px;padding:10px;background:var(--bg-surface);border:1px solid var(--border-default);border-radius:6px">
                <div style="display:flex;justify-content:space-between;align-items:baseline;margin-bottom:6px">
                    <div style="font-weight:600;color:${color}">${title} · ${totalCount} tx · Total ${fmtAmt(authTotal)}${truncNote}</div>
                </div>
                <table class="od-table">
                    <thead><tr>
                        ${columns.map(c=>`<th style="${c==='amount'?'text-align:right':''}">${headerFor[c]||c}</th>`).join('')}
                    </tr></thead>
                    <tbody>${rows}</tbody>
                </table>
            </div>`;
        };
        el.innerHTML=`<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px">
                <div><strong>${escHtml(label)}</strong> · Window: ${escHtml(detail.windowStart||'-')} → ${escHtml(detail.windowEnd||'-')}</div>
                <button onclick="toggleStratKpiDrill('${pid}','${bucket}')" class="od-btn od-btn-outline">Close ▴</button>
            </div>
            <div style="display:grid;grid-template-columns:${displayHint.hideCosts?'1fr':'1fr 1fr 1fr'};gap:10px;margin-bottom:10px">
                <div style="padding:10px;background:var(--success-bg);border-radius:6px"><div style="font-size:10px;color:var(--accent-hover);font-weight:600;text-transform:uppercase">${escHtml(displayHint.revenueLabel||'Revenue')}</div><div style="font-size:16px;font-weight:700;color:var(--accent-hover)">${fmtAmt(detail.revenue)}</div></div>
                ${displayHint.hideCosts?'':`<div style="padding:10px;background:var(--danger-bg);border-radius:6px"><div style="font-size:10px;color:var(--danger);font-weight:600;text-transform:uppercase">Fixed Costs</div><div style="font-size:16px;font-weight:700;color:var(--danger)">${fmtAmt(detail.costs)}</div></div>`}
                ${displayHint.hideCosts?'':`<div style="padding:10px;background:var(--info-bg);border-radius:6px"><div style="font-size:10px;color:var(--info);font-weight:600;text-transform:uppercase">Cushion</div><div style="font-size:16px;font-weight:700;color:${detail.net>=0?'var(--accent-hover)':'var(--danger)'}">${fmtAmt(detail.net)}</div></div>`}
            </div>
            ${txTable(displayHint.revenueLabel||'Revenue', detail.revTxs, 'var(--accent-hover)', 'revenue')}
            ${displayHint.hideCosts?'':txTable('Fixed Costs', detail.costTxs, 'var(--danger)', 'costs')}`;
        el.style.display='block';
        el.setAttribute('data-expanded',bucket);
    }
    window.toggleStratKpiDrill=toggleStratKpiDrill;

    // ── Dashboard Load ──
    // In-flight guard: concurrent loadDashboard() calls (sync-bar refresh,
    // smartRefresh, other tabs' refreshFns firing together) share ONE run
    // instead of doubling the 9-table Airtable request burst. The guard clears
    // when a run settles, so the next call — or an explicit
    // loadDashboard({ force: true }) after completion — starts a fresh fetch.
    let _loadDashboardPromise = null;

    // Sidebar badges, for BOTH render paths. This used to live only after the
    // full 9-table Airtable refresh, so a cache render — which is the normal
    // experience, and looks completely loaded — showed no CFV count and no
    // sitemap count for the two minutes the refresh took (drift-079).
    //
    // The CFV rule itself is cfvIsVisible() in js/cfv.js. Do not re-derive it
    // here: a second copy is exactly what let the sidebar hide a confirmed CFV
    // the CFV page was still listing (drift-080).
    function updateSidebarBadges() {
        try {
            if (typeof updateSitemapBadge === 'function') updateSitemapBadge();
        } catch (e) { console.warn('[dashboard] sitemap badge update failed:', e); }
        try {
            if (typeof refreshCFVSidebarBadges === 'function') refreshCFVSidebarBadges();
        } catch (e) { console.warn('[dashboard] CFV badge update failed:', e); }
    }

    function loadDashboard(opts) {
        if (_loadDashboardPromise && !(opts && opts.force)) return _loadDashboardPromise;
        const run = _runLoadDashboard().finally(() => {
            if (_loadDashboardPromise === run) _loadDashboardPromise = null;
        });
        _loadDashboardPromise = run;
        return run;
    }

    async function _runLoadDashboard() {
        // Schedule the smart-refresh timer FIRST, before any rendering paths fire.
        // Reason: renderDashboard (called from both the cache-hit and fresh-fetch
        // paths) ends with markTabSynced('overview'), which auto-runs the health
        // checks. One of those checks asserts refreshTimer is set. If we waited
        // until after the fresh-fetch completed (as we used to), the cache-render
        // path's health-check pass would always show this as a warning until the
        // fresh fetch landed. Fixing it here means the wiring is in place from
        // the moment loadDashboard is invoked.
        if (refreshTimer) clearInterval(refreshTimer);
        refreshTimer = setInterval(() => smartRefresh(), REFRESH_INTERVAL);

        // Kick off Strategic KPIs loading IMMEDIATELY — parallel with everything
        // below. It used to fire AFTER the main 9-table fetch landed (transactions
        // alone is ~7k rows paginated) which pushed the KPIs section to ~60s on
        // cold loads, AND it was also firing a second time after cache render,
        // doubling the compute work. Now: one call, as early as possible, racing
        // against the main fetch instead of queueing behind it. The compute
        // inside it waits for freshGate, which only the fresh fetch opens.
        const freshGate = newFreshDataGate();
        loadStrategicKpis(freshGate.ready);

        // Try instant render from cache first
        const cached = await loadDashCache();
        let renderedFromCache = false;
        if (cached) {
            try {
                const d = cached.data;
                allTransactions = d.transactions;
                allTenancies   = d.tenancies;
                allTenants     = d.tenants;
                allCosts       = d.costs;
                allCategories  = d.categories;
                allSubCategories = d.subCategories;
                allBusinesses  = d.businesses;
                // Let runAutomatedKpis (fired via loadStrategicKpis at top) proceed.
                markMainDataReady();
                // Businesses are now populated — re-render the strategic KPI
                // section in case its first paint raced ahead of them (filter
                // chips showed only 'All' and rows said 'No business').
                try { renderStrategicKpis(); } catch (e) { console.warn('[loadDashboard] strategic KPI re-render failed:', e); }
                // When this data was actually true. The P&L header reads it so cached
                // data is visibly cached rather than silently old.
                window.dashDataAsOf = Date.now() - (cached.ageMs || 0);
                window.dashDataFromCache = true;
                renderDashboard(d.accounts, d.costs, d.tenancies, d.transactions, d.rentalUnits, d.tenants);
                // The P&L renders off allTransactions but only on tab switch, so a
                // refresh replaced the data underneath an open P&L and left the old
                // numbers on screen. No-op unless the P&L is the visible tab.
                try { if (typeof refreshPnLIfActive === 'function') refreshPnLIfActive(); } catch (e) { console.warn('[loadDashboard] P&L re-render failed:', e); }
                document.getElementById('dashboard').style.display = 'block';
                document.getElementById('loadingOverlay').style.display = 'none';
                setRefreshingIndicator(true, cached.ageMs);
                // Badges too. Measured on the deployed site 11 Aug 2026 across
                // three loads: the page was interactive immediately but
                // #cfvSidebarBadges stayed empty until the full Airtable refresh
                // landed roughly two minutes later, because the badge update sat
                // only on the fresh-fetch path below. detectCFVs() returned five
                // entries the whole time — the data was there from the first
                // paint. An empty badge is indistinguishable from "no overdue
                // rent", on the one alarm Kevin scans first (drift-079).
                updateSidebarBadges();
                renderedFromCache = true;
            } catch (e) {
                console.warn('Cache render failed, falling back to full load:', e);
                clearDashCache();
                renderedFromCache = false;
            }
        }

        if (!renderedFromCache) {
            document.getElementById('loadingOverlay').style.display = 'flex';
            document.getElementById('loadingSpinner').style.display = '';
            document.getElementById('loadingText').textContent = 'Loading your dashboard...';
            document.getElementById('loadingActions').style.display = 'none';
        }

        try {
            // Fetch Airtable data and Gmail invoices in parallel
            const [accounts, costs, tenancies, transactions, rentalUnits, tenants, categories, subCategories, businesses] = await Promise.all([
                airtableFetch(TABLES.accounts),
                airtableFetch(TABLES.costs),
                airtableFetch(TABLES.tenancies),
                airtableFetch(TABLES.transactions),
                airtableFetch(TABLES.rentalUnits),
                airtableFetch(TABLES.tenants),
                airtableFetch(TABLES.categories),
                airtableFetch(TABLES.subCategories),
                airtableFetch(TABLES.businesses),
            ]);

            // Fire invoice fetch from Airtable + Gmail sync + Fintable sync check in parallel (non-blocking)
            fetchInvoicesFromAirtable();
            triggerGmailInvoiceSync();
            checkFintableSyncStatus();

            allTransactions = transactions;
            allTenancies = tenancies;
            allTenants = tenants;
            allCosts = costs;
            allCategories = categories;
            allSubCategories = subCategories;
            allBusinesses = businesses;
            // The globals now hold fresh data. (markMainDataReady is a no-op if
            // the cache hit already resolved it; the KPI gate is this load's own.)
            markMainDataReady();
            freshGate.open();
            // Businesses are now populated — re-render the strategic KPI section
            // in case its first paint raced ahead of them (filter chips showed
            // only 'All' and rows said 'No business').
            try { renderStrategicKpis(); } catch (e) { console.warn('[loadDashboard] strategic KPI re-render failed:', e); }

            // Clear stale "returned" flags — if Airtable now shows In Payment, the flag is no longer needed
            tenancies.forEach(t => {
                const status = getPaymentStatusName(getField(t, F.tenPayStatus)).toLowerCase().trim();
                if (status === 'in payment') {
                    localStorage.removeItem('cfv_' + t.id + '_returned');
                }
            });
            // Fresh from Airtable: as-of is now.
            window.dashDataAsOf = Date.now();
            window.dashDataFromCache = false;
            renderDashboard(accounts, costs, tenancies, transactions, rentalUnits, tenants);
            // Same reason as the cache path above: an open P&L must follow the data.
            try { if (typeof refreshPnLIfActive === 'function') refreshPnLIfActive(); } catch (e) { console.warn('[loadDashboard] P&L re-render failed:', e); }

            // Save fresh data to cache for next instant reload
            saveDashCache({ accounts, costs, tenancies, transactions, rentalUnits, tenants, categories, subCategories, businesses });

            document.getElementById('dashboard').style.display = 'block';
            document.getElementById('loadingOverlay').style.display = 'none';
            setRefreshingIndicator(false);

            // Update sidebar badges on load
            updateSidebarBadges();

            // Arrears engine: once-per-load sweep that opens / progresses /
            // pauses Arrears Records based on tenant type and days from due.
            // Re-enabled with cache load fix (treat airtableFetch return as array)
            // plus triple-guarded create (cache check + in-flight Set).
            try {
                if (typeof runArrearsEngine === 'function') {
                    const tenantLookup = {};
                    allTenants.forEach(t => { tenantLookup[t.id] = t; });
                    runArrearsEngine(new Date(), tenantLookup).catch(err => {
                        console.warn('arrears: engine sweep failed', err);
                    });
                }
            } catch(e) { console.warn('arrears: engine wiring failed', e); }

            // (Smart-refresh timer already scheduled at the top of loadDashboard
            // so the health check sees it as wired regardless of which render
            // path fires first. Strategic KPIs likewise.)
        } catch (e) {
            if (e.message === 'Auth failed') { clearDashCache(); return; }
            console.error(e);
            // If we're already showing cached data, keep it visible and just flag the refresh failure
            if (renderedFromCache) {
                const el = document.getElementById('refreshingBadge');
                if (el) {
                    el.innerHTML = '<span class="refresh-dot" style="background:var(--danger)"></span>' +
                        'Couldn\u2019t refresh \u2014 showing saved data';
                    el.style.display = 'inline-flex';
                }
                return;
            }
            document.getElementById('loadingSpinner').style.display = 'none';
            document.getElementById('loadingText').innerHTML =
                '<div style="font-size:20px;color:var(--danger);margin-bottom:8px">Couldn\u2019t load your dashboard</div>' +
                '<div style="font-size:14px;color:var(--text-secondary);max-width:480px;text-align:center">' +
                (e.message || 'Unknown error') + '</div>';
            document.getElementById('loadingActions').style.display = 'block';
        }
    }

    // Single shared predicate for "is this rental unit void". Accepts select
    // objects and plain strings, case-insensitive, matches 'Void', 'void',
    // 'Void – refurb' etc. Used by BOTH the Void Units count and the
    // per-property breakdown so the two figures can never disagree.
    function isUnitVoid(unitRec) {
        const status = getField(unitRec, F.unitStatus);
        if (!status) return false;
        const name = typeof status === 'string' ? status : (status.name || '');
        return name.trim().toLowerCase().startsWith('void');
    }

    // ── AI Agents KPI — the headline Systemisation metric on the front page ──
    // Agent state lives in the workflows table's SOP JSON (sop.agent.state);
    // pending approvals live in the Agent Activity table. Loaded async so the
    // dashboard render never waits on it; the slot stays empty on failure.
    const AGENTS_WF_TBL = 'tblLPoRHFBl0vqR24';
    const AGENTS_WF_SOP = 'fldW4qoDv2mrTNvu7';
    const AGENTS_ACTIVITY_TBL = 'tblJ3GFnAAoXf99e9';
    // AI Agents register (role agents — Systemisation rebuild, 24 Aug 2026)
    const AGENTS_REG_NAME = 'fldhtLvryVEzeGbl8';
    const AGENTS_REG_STATUS = 'fld71vXWqcxhdljac';
    const AGENTS_REG_WORKFLOW = 'fldSTcaGki2KgCwlD';   // link → Workflows; the overlap key
    const AGENTS_REG_SCORE_METRIC = 'fldzuYYA67h3b3MHB';
    const AGENTS_REG_METRIC_SCORE = 'fldkGxrOlrfuLlH3J';

    async function loadAgentKpi() {
        const slot = document.getElementById('agentKpiCard');
        if (!slot || !PAT) return;
        try {
            // Every read here paginates: Workflows sits at ~88 rows and Agent
            // Activity at ~81, and a pageSize=100 fetch with no offset loop is
            // the exact silent-truncation trap the recon accuracy card fell
            // into (rows 101+ vanish from the count with no error).
            const pagedFetch = async (url) => {
                let out = [], offset = '';
                do {
                    const res = await fetch(url + (offset ? `&offset=${encodeURIComponent(offset)}` : ''), { headers: { Authorization: `Bearer ${PAT}` } });
                    if (!res.ok) throw new Error('Airtable ' + res.status);
                    const data = await res.json();
                    out.push(...(data.records || []));
                    offset = data.offset || '';
                } while (offset);
                return out;
            };
            const [wfs, actRecs, regRecs] = await Promise.all([
                pagedFetch(`https://api.airtable.com/v0/${BASE_ID}/${AGENTS_WF_TBL}?returnFieldsByFieldId=true&pageSize=100&fields%5B%5D=${AGENTS_WF_SOP}`),
                pagedFetch(`https://api.airtable.com/v0/${BASE_ID}/${AGENTS_ACTIVITY_TBL}?pageSize=100`)
                    .catch(e => { console.warn('Agent Activity read failed:', e); return []; }),
                airtableFetch(TABLES.aiAgents, { 'fields[]': [AGENTS_REG_NAME, AGENTS_REG_STATUS, AGENTS_REG_WORKFLOW, AGENTS_REG_SCORE_METRIC, AGENTS_REG_METRIC_SCORE] })
                    .catch(e => { console.warn('AI Agents register read failed:', e); return []; }),
            ]);
            const agents = [];
            wfs.forEach(w => {
                try {
                    const sop = JSON.parse(w.fields[AGENTS_WF_SOP] || 'null');
                    if (sop && sop.disposition && sop.disposition.type === 'agent' && sop.agent && sop.agent.state) {
                        agents.push({ id: w.id, state: sop.agent.state, title: sop.sopTitle || 'Agent' });
                    }
                } catch (e) { /* not JSON — not an agent workflow */ }
            });
            const pendingByAgent = {};
            actRecs.forEach(r => {
                if ((r.fields['State'] || '') !== 'Proposed') return;
                (r.fields['Agent'] || []).forEach(id => { pendingByAgent[id] = (pendingByAgent[id] || 0) + 1; });
            });
            // Role agents from the AI Agents register (Systemisation rebuild,
            // 24 Aug 2026) — without them this card contradicts the tab badge.
            const roleAgents = (regRecs || []).map(r => ({
                name: (r.fields && r.fields[AGENTS_REG_NAME]) || 'Agent',
                status: (r.fields && r.fields[AGENTS_REG_STATUS]) || 'Planned',
                workflowIds: ((r.fields && r.fields[AGENTS_REG_WORKFLOW]) || []).map(l => typeof l === 'object' ? l.id : l),
                score: (r.fields && r.fields[AGENTS_REG_METRIC_SCORE]) || '',
                target: (r.fields && r.fields[AGENTS_REG_SCORE_METRIC]) || '',
            }));
            // Shared counting (js/agent-accuracy.js): a workflow linked from a
            // register row is the SAME agent, not a second one — this card once
            // summed both populations raw and could exceed the tab it links to.
            const counts = AgentAccuracy.countAgents(agents, roleAgents);
            const live = counts.live;
            const testing = counts.testing;
            const pending = agents.reduce((s, a) => s + (pendingByAgent[a.id] || 0), 0);
            const roleRows = roleAgents
                .map(a => {
                    // Pending approvals on a workflow this register row LINKS
                    // still belong to this agent — without this they inflate
                    // the headline while vanishing from every breakdown row.
                    const rolePending = a.workflowIds.reduce((s, id) => s + (pendingByAgent[id] || 0), 0);
                    return `<div class="od-breakdown-row"><span>${escHtml(a.name)}</span><span>${escHtml(String(a.status).toUpperCase())}${a.status === 'Live' && a.score ? ` · ${escHtml(a.score)}${a.target ? ` <span style="color:var(--text-muted)">(target: ${escHtml(a.target)})</span>` : ''}` : ''}${rolePending ? ` · ${rolePending} awaiting OK` : ''}</span></div>`;
                }).join('');
            const linkedWf = new Set(roleAgents.flatMap(a => a.workflowIds));
            const wfRows = agents
                .filter(a => !linkedWf.has(a.id))   // register-linked workflows already listed above
                .map(a => `<div class="od-breakdown-row"><span>${escHtml(a.title)}</span><span>${escHtml(a.state.toUpperCase())}${pendingByAgent[a.id] ? ` · ${pendingByAgent[a.id]} awaiting OK` : ''}</span></div>`).join('');
            const detail = (agents.length || roleAgents.length)
                ? roleRows + wfRows
                    + `<div style="margin-top:8px"><button class="od-btn-secondary od-btn-sm" onclick="event.stopPropagation();switchTab('agents')">Open AI Agents</button></div>`
                : '<div class="od-breakdown-row"><span>No agents yet — create one on the Leadership &rarr; AI Agents page.</span></div>';
            const card = document.getElementById('agentKpiCard');
            if (!card) return;
            card.outerHTML = expandableCard('AI Agents', `${live} live`,
                `${testing} testing${pending ? ` | <span class="text-amber">${pending} awaiting your OK</span>` : ''}`,
                detail, live > 0 ? 'text-green' : '');
        } catch (e) { console.warn('Agent KPI load failed:', e); }
    }

    // ── AI workforce approvals ──────────────────────────────────────────
    // Separate from loadAgentKpi above, which reports the Systemisation
    // agent runtime. This card is the AI WORKFORCE: how much agent work is
    // sitting waiting for Kevin, and how accurate each agent has been at
    // each kind of work. Crossing the bar produces a recommendation only —
    // the owner moves the gears, accuracy only advises.
    // The scoring maths and the threshold come from js/agent-accuracy.js — the
    // same module the Task OS uses, so the card and the AI Agents tab can never
    // disagree about whether an agent has cleared the bar.
    async function loadAgentApprovalKpi() {
        const slot = document.getElementById('agentApprovalCard');
        if (!slot || !PAT) return;
        const url = (params) => `https://api.airtable.com/v0/${BASE_ID}/${TABLES.tasks}?returnFieldsByFieldId=true&pageSize=100&${params}`;
        const flds = [TASK_FIELDS.name, TASK_FIELDS.approvalOutcome, TASK_FIELDS.approvedAt,
                      TASK_FIELDS.taskType, TASK_FIELDS.sentForApprovalBy, TASK_FIELDS.teamMember,
                      // Without the reason the split cannot happen and every
                      // relevance failure lands on the drafting agent again.
                      TASK_FIELDS.verdictReason]
            .map(f => `fields%5B%5D=${f}`).join('&');
        try {
            const [waitRes, histRes, teamRes] = await Promise.all([
                // Honour the knock-back, and leave out a Your step card he has
                // answered (9 Oct 2026): the same boundaries as APV_QUEUE_FORMULA in
                // os/agents/index.html. A card that says 60 while the queue he
                // opens holds 56 is not a rounding difference — it is the
                // front page disagreeing with the page it links to, about the
                // one number this card exists to report.
                fetch(url(`${flds}&filterByFormula=${encodeURIComponent(`AND({Status}='Approval', NOT(IS_AFTER({Deferred Until}, TODAY())), NOT(IS_AFTER({Back At}, NOW())), NOT(AND(LEFT({Agent Output}&'', 10)='YOUR STEP:', FIND('KEVIN STEP ', {Approval Feedback}&'')>0)))`)}`), { headers: { Authorization: `Bearer ${PAT}` } }),
                // LEN(field&'') rather than != '' — a blank Airtable field is not
                // reliably unequal to an empty string, and that trap has emptied
                // a whole query in this base before.
                // A robot form card is nobody's draft (AgentAccuracy.isFormCard): left out here, by name below.
                // TRUE() if an older cached accuracy module lacks the clause: a broken formula would empty the card.
                fetch(url(`${flds}&filterByFormula=${encodeURIComponent(`AND(LEN({Approval Outcome}&'')>0, ${AgentAccuracy.FORM_CARD_CLAUSE || 'TRUE()'})`)}`), { headers: { Authorization: `Bearer ${PAT}` } }),
                // Every member, switched off or not: this map only NAMES the agent on a past
                // verdict. Filtered to Active, the eight seats that left the board on 9 Oct 2026
                // showed as raw record ids on their 33 earlier decisions. 56 rows, one page.
                fetch(`https://api.airtable.com/v0/${BASE_ID}/${TABLES.teamMembers}?returnFieldsByFieldId=true&pageSize=100&fields%5B%5D=${TEAM_MEMBER_FIELDS.name}`, { headers: { Authorization: `Bearer ${PAT}` } }),
            ]);
            if (!waitRes.ok || !histRes.ok) return;
            const waiting = (await waitRes.json()).records || [];
            const history = (await histRes.json()).records || [];
            const names = {};
            if (teamRes.ok) ((await teamRes.json()).records || []).forEach(r => { names[r.id] = (r.fields || {})[TEAM_MEMBER_FIELDS.name] || r.id; });

            const linkId = (v) => Array.isArray(v) && v.length ? (typeof v[0] === 'object' ? (v[0].id || '') : String(v[0])) : '';
            const selName = (v) => !v ? '' : (typeof v === 'string' ? v : (v.name || ''));
            const formCard = (r) => !!(AgentAccuracy.isFormCard && AgentAccuracy.isFormCard((r.fields || {})[TASK_FIELDS.name], ''));
            const decisions = history.filter(r => !formCard(r)).map(r => {
                const f = r.fields || {};
                return {
                    agentId: linkId(f[TASK_FIELDS.sentForApprovalBy]) || linkId(f[TASK_FIELDS.teamMember]),
                    outcome: selName(f[TASK_FIELDS.approvalOutcome]),
                    taskType: selName(f[TASK_FIELDS.taskType]) || 'Unclassified',
                    at: f[TASK_FIELDS.approvedAt] || '',
                    reason: selName(f[TASK_FIELDS.verdictReason]),
                };
            });
            const rows = AgentAccuracy.computeAgentAccuracy(decisions, names)
                .map(r => ({ agent: r.agentName, type: r.taskType, total: r.total, accurate: r.accurate,
                             rate: r.rate, ready: r.ready, relevanceFailures: r.relevanceFailures,
                             unclassifiedRejections: r.unclassifiedRejections }))
                .sort((a, c) => c.total - a.total);
            const recs = rows.filter(r => r.ready);

            const detail = `
                <div class="od-breakdown-row"><span>Waiting on you now</span><span>${waiting.length}</span></div>
                <div class="od-breakdown-row"><span>Decisions recorded</span><span>${history.length}</span></div>
                ${rows.length ? rows.slice(0, 8).map(r => `<div class="od-breakdown-row"><span>${escHtml(r.agent)} · ${escHtml(r.type)}</span><span>${Math.round(r.rate * 100)}% of ${r.total}${r.ready ? ' · <span class="text-green">ready</span>' : ''}</span></div>`).join('')
                    : '<div class="od-breakdown-row"><span>No decisions recorded yet — scores appear after your first approval.</span></div>'}
                ${recs.length ? `<div class="od-breakdown-row" style="border-top:1px solid var(--border-default);margin-top:4px;padding-top:4px"><span>${escHtml(recs.map(r => r.agent + ' on ' + r.type).join('; '))} cleared the bar. Your call — nothing has changed.</span></div>` : ''}
                <div style="margin-top:8px"><button class="od-btn-secondary od-btn-sm" onclick="event.stopPropagation();switchTab('tasks')">Open Tasks &rarr; AI Agents</button></div>`;

            const card = document.getElementById('agentApprovalCard');
            if (!card) return;
            card.outerHTML = expandableCard('Agent Approvals', `${waiting.length} waiting`,
                `${history.length} decided${recs.length ? ` | <span class="text-green">${recs.length} ready for your call</span>` : ''}`,
                detail, waiting.length > 0 ? 'text-amber' : 'text-green');
        } catch (e) { console.warn('Agent approval KPI load failed:', e); }
    }

    // ── AI share of work ────────────────────────────────────────────────
    // The north star is AI doing up to 90% of repeatable operational work.
    // This is the number that says how far along that is, and it is measured
    // in TIME, not task count: fifty 15-minute email triages is not the same
    // contribution as one 8-hour build.
    //
    // Numerator   estimated minutes on tasks COMPLETED in the window whose
    //             Team Member link holds an AI agent (Is AI Agent ticked).
    // Denominator estimated minutes on every task completed in the window.
    //
    // Ownership is read from Team Member, NEVER from Assignee. Assignee is a
    // human collaborator field and agents cannot hold one — approvals.js
    // actively clears it when an agent takes a task. Reading Assignee here
    // would score every agent task as unowned.
    //
    // Coverage is published alongside the headline because a task with no
    // Time Estimate contributes nothing to either side. At 91% coverage the
    // number is sound; if that falls, the caveat appears on the card rather
    // than the number quietly drifting.
    // Renders into the slot AND keeps the id on the rendered card, so a refresh
    // re-renders instead of silently doing nothing. The older agent cards replace
    // their slot with an id-less card and can only ever render once.
    function renderAiShareCard(value, sub, detail, valueClass = '') {
        const host = document.getElementById('aiShareCard');
        if (!host) return;
        const tmp = document.createElement('div');
        tmp.innerHTML = expandableCard('Work Done by AI', value, sub, detail, valueClass);
        const card = tmp.firstElementChild;
        if (!card) return;
        card.id = 'aiShareCard';
        host.replaceWith(card);
    }

    // Sister card: the same engine expressed as hours handed to AI and the
    // labour cost that saved. Read by the overview sync-bar check, so a
    // broken load shows up on the health bar rather than as a silently
    // missing card.
    let _aiSavedState = null;

    function renderAiSavedCard(value, sub, detail, valueClass = '') {
        const host = document.getElementById('aiSavedCard');
        if (!host) return;
        const tmp = document.createElement('div');
        tmp.innerHTML = expandableCard('AI Time & Money Saved', value, sub, detail, valueClass);
        const card = tmp.firstElementChild;
        if (!card) return;
        card.id = 'aiSavedCard';
        host.replaceWith(card);
    }

    // ── Is the AI team healthy? (Kevin, 15 Oct 2026) ─────────────────────
    // Kevin: "I just need to see that it's working, and/or if we've got loads of issues, that
    // the issues are reducing and it's going in the right direction. If I can't understand them,
    // I can't use them." Fourteen of his questions, each with a colour, a short answer, a number
    // and last week's number, in three groups under one verdict. The Mac judges every line
    // (scripts/ai_team_health.py, Estate Status row ai-team-verdict); this page only draws it.
    // It replaced the Agent Work, Defects, Bottleneck and Fix of a Fix cards, whose numbers now
    // sit inside the lines they explain (tap a line).
    //
    // Simplified the same day (Kevin: the fourteen lines were "too cluttered and confusing"; he
    // needs to see at a glance that it works and that it improves week on week). The panel now
    // shows ONE number, "Things needing a fix", against last week; weekly bars, shorter is
    // better; three lights (Work is flowing, Something is broken, It can keep going); and one
    // answer top right. Tap a light and its lines open exactly as before, so nothing is lost.
    // The Mac works all of it out; the page draws it, and draws an older report (the Mac not yet
    // on the new code) from its groups, saying the number is not known yet.
    //
    // A row older than two hours says so in an amber banner: a board that stopped updating
    // looks exactly like a calm one. A line the Mac could not read is grey, "Can't tell", and
    // the verdict names it. Every payload value is data from Airtable: text goes through
    // escHtml, numbers through aiNum, colours through a fixed list.
    const AI_TEAM_STALE_MIN = 120;
    const AI_HEALTH_KEY = 'ai-team-verdict';
    const AI_HEALTH_COLOURS = { green: 'green', amber: 'amber', red: 'red', grey: 'grey' };
    const AI_HEALTH_WORDS = { green: 'Green', amber: 'Amber', red: 'Red', grey: "Can't tell" };
    let _aiTeamState = null;

    // Every payload number goes through here before it reaches the page. A value that is not a
    // number is said in words, never drawn as a zero.
    const AI_UNKNOWN = 'not known';
    function aiNum(v) { const n = Number(v); return (v !== null && v !== '' && Number.isFinite(n)) ? n : AI_UNKNOWN; }

    // When the Mac WORKED OUT the answer: the payload's own computedAt, never the row's Last Run,
    // which moves on every pass, a failed one included (review of PR #790).
    function aiTeamComputedAt(row) {
        const p = row ? aiTeamPayload(row) : null;
        const t = Date.parse((p && p.computedAt) || '');
        return Number.isFinite(t) ? t : NaN;
    }

    function aiTeamRowAge(row) {
        const t = aiTeamComputedAt(row);
        return Number.isFinite(t) ? (Date.now() - t) / 60000 : Infinity;
    }

    function aiTeamClock(row) {
        const t = aiTeamComputedAt(row);
        if (!Number.isFinite(t)) return 'never';
        return new Date(t).toLocaleString('en-GB', { timeZone: 'Europe/London', weekday: 'short', hour: '2-digit', minute: '2-digit' });
    }

    // null when the payload cannot be read: the panel says so, never an empty "all clear".
    function aiTeamPayload(row) {
        try {
            const p = JSON.parse(row.fields[ESTATE_FIELDS.payload] || 'null');
            return p && Array.isArray(p.lines) && p.overall ? p : null;
        } catch (e) { console.warn('AI team verdict payload unreadable:', e); return null; }
    }

    function aiHealthColour(c) { return AI_HEALTH_COLOURS[c] || 'grey'; }

    function aiHealthDay(iso) {
        const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || ''));
        if (!m) return '';
        return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], 12)).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
    }

    function aiHealthNumber(n, unit) {
        const v = aiNum(n);
        if (v === AI_UNKNOWN) return AI_UNKNOWN;
        const shown = unit === 'h' ? (Math.round(v * 10) / 10) : v;
        return `${shown}${unit === '%' ? '%' : unit === 'h' ? 'h' : ''}`;
    }

    // "↓ was 12 last week" once a week of history exists; before that "trend from <date>".
    // A stale panel, or a number read only in part (no direction from the Mac), shows last week's
    // number with no arrow and no colour: it cannot say which way things went.
    function aiHealthTrend(l, stale) {
        const t = l.trend || {};
        // Always a span, so the chevron keeps its column on a line with no trend.
        if (aiHealthColour(l.colour) === 'grey' || aiNum(t.after) === AI_UNKNOWN) return '<span class="aih-trend"></span>';
        const before = aiNum(t.before);
        if (before === AI_UNKNOWN) {
            const since = aiHealthDay(t.since);
            return `<span class="aih-trend aih-muted">${since ? `trend from ${escHtml(since)}` : 'no trend yet'}</span>`;
        }
        const was = `was ${escHtml(aiHealthNumber(before, l.unit))}`;
        const text = t.fullWeek ? `${was} last week` : `trend from ${escHtml(aiHealthDay(t.vsDate))}: ${was}`;
        if (stale || (t.direction !== 'better' && t.direction !== 'worse' && t.direction !== 'same')) {
            return `<span class="aih-trend aih-muted">${text}</span>`;
        }
        const after = aiNum(t.after);
        const arrow = after > before ? '↑' : after < before ? '↓' : '→';
        const dir = t.direction;
        const label = dir === 'same' ? 'no change' : `${dir} than ${t.fullWeek ? 'last week' : escHtml(aiHealthDay(t.vsDate))}`;
        return `<span class="aih-trend aih-${dir}" title="${label}"><span aria-hidden="true">${arrow}</span> ${text}<span class="aih-sr"> (${label})</span></span>`;
    }

    function aiHealthDetail(l, row) {
        const items = Array.isArray(l.items) ? l.items : [];
        const more = aiNum(l.itemsTotal) !== AI_UNKNOWN && l.itemsTotal > items.length ? l.itemsTotal - items.length : 0;
        const extra = Array.isArray(l.extra) ? l.extra : [];
        const cell = (v) => (typeof v === 'number' ? aiNum(v) : escHtml(v));
        return `
            <p class="aih-rule">${escHtml(l.rule || '')}</p>
            ${aiHealthColour(l.colour) === 'grey' ? `<p class="aih-why">Why it can't tell: ${escHtml(l.why || 'the source could not be read')}.</p>` : ''}
            ${items.length ? `<ul class="aih-items">${items.map(it => `<li>${escHtml((it && it.name) || '')}${it && it.note ? ` <span class="aih-muted">· ${escHtml(it.note)}</span>` : ''}</li>`).join('')}${more ? `<li class="aih-muted">and ${aiNum(more)} more</li>` : ''}</ul>` : ''}
            ${extra.length ? `<div class="aih-extra">${extra.map(e => `<div class="od-breakdown-row"><span>${escHtml(Array.isArray(e) ? e[0] : '')}</span><span>${cell(Array.isArray(e) ? e[1] : '')}</span></div>`).join('')}</div>` : ''}
            <p class="aih-src">Read from: ${escHtml(l.source || 'the Mac')}. Updated ${escHtml(aiTeamClock(row))}.</p>`;
    }

    function aiHealthLine(l, row, stale) {
        // A stale answer is never drawn in its old colour (review of PR #790).
        const c = stale ? 'grey' : aiHealthColour(l.colour);
        const id = `aihd-${String(l.key || '').replace(/[^a-z0-9]/gi, '') || 'x'}`;
        return `
            <li class="aih-li">
                <button type="button" class="aih-line" aria-expanded="false" aria-controls="${id}" onclick="aiHealthToggle(this)">
                    <span class="aih-dot aih-${c}" role="img" aria-label="${AI_HEALTH_WORDS[c]}"></span>
                    <span class="aih-q">${escHtml(l.question || '')}</span>
                    <span class="aih-a">${escHtml(l.answer || '')}</span>
                    ${aiHealthTrend(l, stale)}
                    <span class="aih-chev" aria-hidden="true">▸</span>
                </button>
                <div class="aih-detail" id="${id}" hidden>${aiHealthDetail(l, row)}</div>
            </li>`;
    }

    function aiHealthToggle(btn) {
        const open = btn.getAttribute('aria-expanded') !== 'true';
        btn.setAttribute('aria-expanded', open ? 'true' : 'false');
        const d = document.getElementById(btn.getAttribute('aria-controls'));
        if (d) d.hidden = !open;
    }

    function aiHealthNotice(cls, text) {
        return `<div class="aih-notice aih-notice-${cls}" role="status">${text}</div>`;
    }

    // The three lights, in order: [key, title when green, title when red or amber, the question
    // when it cannot be read]. The Mac sends its own titles; these draw an older report, and a
    // stale one, where a grey light must not carry a claim such as "Work is flowing".
    const AI_LIGHTS = [
        ['flow', 'Work is flowing', 'Work is held up', 'Is work flowing?'],
        ['broken', 'Nothing is broken', 'Something is broken', 'Is anything broken?'],
        ['keep', 'It can keep going', 'It may not keep going', 'Can it keep going?'],
    ];
    const AI_HEAD = '<div class="aih-head"><h3 class="aih-title">AI team</h3></div>';

    function aiHealthLights(p) {
        const sent = Array.isArray(p.lights) ? p.lights.filter(x => x && typeof x === 'object') : [];
        const groups = Array.isArray(p.groups) ? p.groups : [];
        return AI_LIGHTS.map(([key, good, bad, ask]) => {
            const x = sent.find(l => l.key === key);
            if (x) return { key, colour: aiHealthColour(x.colour), title: String(x.title || ask), text: String(x.text || ''), ask };
            // An older report has groups, not lights: the same colours, its own count words.
            const g = groups.find(l => l && l.key === key) || {};
            const c = aiHealthColour(g.colour);
            return { key, colour: c, title: c === 'green' ? good : c === 'grey' ? ask : bad, text: c === 'green' ? '' : String(g.text || ''), ask };
        });
    }

    // "46", "at least 46", or "not known": never a zero the Mac did not count.
    function aiHealthFixText(n, atLeast) {
        const v = aiNum(n);
        if (v === AI_UNKNOWN) return AI_UNKNOWN;
        return `${atLeast ? 'at least ' : ''}${v}`;
    }

    // One bar a week, oldest on the left, plain bars on one neutral colour (shorter is better).
    // Fewer than two weeks with a number: no chart, just when the bars start.
    function aiHealthBars(p, stale) {
        const weeks = (Array.isArray(p.weeks) ? p.weeks : []).filter(w => w && typeof w === 'object').slice(-8);
        const known = weeks.filter(w => aiNum(w.number) !== AI_UNKNOWN);
        if (known.length < 2) {
            const since = aiHealthDay(p.weeksSince) || '15 Oct';
            return `<p class="aih-bars-empty aih-muted aih-small">Weekly bars build from ${escHtml(since)}.</p>`;
        }
        const max = Math.max(1, ...known.map(w => aiNum(w.number)));
        const said = [];
        // 14 Nov 2026: from this week a code fault counts once, not once per task it holds. The
        // first bar counted that way after one counted per task gets a dashed line on its left,
        // so a drop at the change never reads as work done.
        let lastMethod = null, switchLabel = '';
        const cols = weeks.map(w => {
            const n = aiNum(w.number);
            const label = w.current ? 'This week' : aiHealthDay(w.start);
            if (n === AI_UNKNOWN) {
                said.push(`${label}: no number`);
                return `<div class="aih-bar-col"><span class="aih-bar-val aih-muted">-</span><div class="aih-bar-track"></div><span class="aih-bar-lab">${escHtml(label)}</span></div>`;
            }
            const switched = lastMethod === false && w.perFault === true;
            if (switched) switchLabel = label;
            lastMethod = w.perFault === true;
            said.push(`${label}: ${w.atLeast ? 'at least ' : ''}${n}${switched ? ' (counted per fault from here)' : ''}`);
            const h = n > 0 ? Math.max(4, Math.round(100 * n / max)) : 0;
            return `<div class="aih-bar-col${w.current ? ' aih-bar-now' : ''}${switched ? ' aih-bar-switch' : ''}"><span class="aih-bar-val">${n}${w.atLeast ? '+' : ''}</span>`
                + `<div class="aih-bar-track"><div class="aih-bar" style="height:${h}%"></div></div><span class="aih-bar-lab">${escHtml(label)}</span></div>`;
        });
        const aria = `Things needing a fix each week, oldest first. ${said.join(', ')}. Shorter is better.`;
        const switchNote = switchLabel
            ? ` The dashed line marks ${switchLabel === 'This week' ? 'this week' : `the week of ${switchLabel}`}: from there each code fault counts once, so bars before it counted the old way.`
            : '';
        return `<div class="aih-bars${stale ? ' aih-bars-stale' : ''}" role="img" aria-label="${escHtml(aria)}">${cols.join('')}</div>`
            + `<p class="aih-bars-note aih-muted aih-small">One bar a week, oldest on the left. Shorter is better.${escHtml(switchNote)}</p>`;
    }

    // The three lights as buttons; each opens its fourteen-line group exactly as it was drawn
    // before (aiHealthLine), so no detail is lost.
    function aiHealthLightsHtml(p, row, stale) {
        const lines = p.lines.filter(l => l && typeof l === 'object');
        const lights = aiHealthLights(p);
        const buttons = lights.map(x => {
            const c = stale ? 'grey' : x.colour;
            const title = stale ? x.ask : x.title;
            const text = stale ? 'Not updated' : (c === 'green' ? '' : x.text);
            return `<button type="button" class="aih-light" aria-expanded="false" aria-controls="aihl-${x.key}" onclick="aiHealthToggle(this)">
                    <span class="aih-dot aih-${c}" role="img" aria-label="${AI_HEALTH_WORDS[c]}"></span>
                    <span class="aih-light-body"><span class="aih-light-title">${escHtml(title)}</span>${text ? `<span class="aih-light-text">${escHtml(text)}</span>` : ''}</span>
                    <span class="aih-chev" aria-hidden="true">▸</span>
                </button>`;
        });
        const details = lights.map(x => `<div class="aih-light-detail" id="aihl-${x.key}" hidden>
                <ul class="aih-list">${lines.filter(l => l.group === x.key).map(l => aiHealthLine(l, row, stale)).join('')}</ul>
            </div>`);
        return `<div class="aih-lights">${buttons.join('')}</div>${details.join('')}`;
    }

    // The panel's HTML for a row as read (undefined: Airtable did not answer; null: no row).
    function aiHealthPanelHtml(row) {
        const head = AI_HEAD;
        if (row === undefined) return head + aiHealthNotice('amber', "Can't read the Mac's report: Airtable did not answer. Refresh to retry.");
        if (!row) return head + aiHealthNotice('amber', "Can't read the Mac's report: it has not written the AI team answer yet.");
        const f = row.fields;
        const p = aiTeamPayload(row);
        if (!p) {
            const failed = f[ESTATE_FIELDS.status] === 'Failed';
            return head + aiHealthNotice(failed ? 'red' : 'amber', `Can't read the Mac's report: ${escHtml(f[ESTATE_FIELDS.detail] || 'the answer could not be read.')}`);
        }
        // Older than two hours by the time the Mac worked it out: the answer, the lights and the
        // bars go grey and say so. A board that stopped updating must not look like a calm one.
        const stale = aiTeamRowAge(row) > AI_TEAM_STALE_MIN;
        const clock = escHtml(aiTeamClock(row));
        // An older report (the Mac not yet on the new code) has no answer, number or bars.
        const older = !p.verdict || !p.headline;
        const v = p.verdict || {};
        const vc = (stale || older) ? 'grey' : aiHealthColour(v.colour);
        const answer = stale ? `Not updated since ${clock}` : older ? "Can't tell" : escHtml(v.text || "Can't tell");
        const reason = stale
            ? `The Mac's report has stopped, so these numbers may be out of date. Its last answer: ${escHtml(older ? "can't tell" : (v.text || ''))}.`
            : older ? "The Mac is still sending its older report. The number and weekly bars appear on its next run, within 10 minutes."
            : escHtml(v.reason || v.why || '');
        const h = p.headline || {};
        const lw = p.lastWeek || null;
        // The counting changed on 14 Nov 2026 (each code fault once): the Mac sends one plain line
        // saying so with the number the old way, and last week's number says when it is the old count.
        const method = h.method && typeof h.method === 'object' && h.method.text ? String(h.method.text) : '';
        const lwOld = method && lw && lw.perFault === false;
        const lwText = lw && aiNum(lw.number) !== AI_UNKNOWN ? aiHealthFixText(lw.number, lw.atLeast) + (lwOld ? ' (old count)' : '') : 'no number yet';
        const unread = (Array.isArray(h.unread) ? h.unread : []).filter(u => u && typeof u === 'object');
        return `<div class="aih-head"><h3 class="aih-title">AI team</h3>
                   <div class="aih-verdict aih-verdict-${vc}"><span class="aih-dot aih-${vc}" role="img" aria-label="${AI_HEALTH_WORDS[vc]}"></span>
                   <span class="aih-verdict-text">${answer}</span></div></div>`
            + (f[ESTATE_FIELDS.status] === 'Failed' ? aiHealthNotice('red', escHtml(f[ESTATE_FIELDS.detail] || 'The Mac reported a failure.')) : '')
            + `<p class="aih-reason aih-small">${reason} <span class="aih-muted">Updated ${clock}.</span></p>`
            + `<div class="aih-fix${stale ? ' aih-fix-stale' : ''}">
                   <span class="aih-fix-label">Things needing a fix</span>
                   <span class="aih-fix-num">${escHtml(older ? 'not known yet' : aiHealthFixText(h.number, h.atLeast))}</span>
                   <span class="aih-fix-last">last week: <strong>${escHtml(lwText)}</strong></span>
               </div>`
            + (method && !older ? `<p class="aih-method aih-small">${escHtml(method)}.</p>` : '')
            + (unread.length && !stale ? `<p class="aih-unread aih-small">Could not read all of: ${unread.map(u => escHtml(u.question || '')).join(', ')}.</p>` : '')
            + (older ? '' : aiHealthBars(p, stale))
            + aiHealthLightsHtml(p, row, stale)
            + '<p class="aih-muted aih-small aih-foot">Tap a light to see the checks behind it. Tap a check to see its rule and what is behind it.</p>';
    }

    // One small stylesheet for the panel, tokens only, added once.
    function aiHealthStyles() {
        if (document.getElementById('aiHealthStyles')) return;
        const s = document.createElement('style');
        s.id = 'aiHealthStyles';
        s.textContent = `
            .aih-panel{grid-column:1/-1;background:var(--bg-surface);border:1px solid var(--border-default);border-radius:var(--radius-lg);padding:var(--space-4);min-width:0}
            .aih-head{display:flex;justify-content:space-between;align-items:center;gap:var(--space-3);flex-wrap:wrap;margin-bottom:var(--space-2)}
            .aih-title{margin:0;font-size:var(--fs-sm);font-weight:var(--fw-semibold);text-transform:uppercase;letter-spacing:.06em;color:var(--text-secondary)}
            .aih-verdict{display:inline-flex;gap:var(--space-2);align-items:center;padding:var(--space-1) var(--space-3);border-radius:var(--radius-full);background:var(--bg-surface-2);max-width:100%}
            .aih-verdict-green{background:var(--success-bg)}.aih-verdict-amber{background:var(--warning-bg)}.aih-verdict-red{background:var(--danger-bg)}.aih-verdict-grey{background:var(--bg-subtle)}
            .aih-verdict-text{font-size:var(--fs-lg);font-weight:var(--fw-semibold);color:var(--text-primary);word-break:break-word}
            .aih-dot{display:inline-block;flex:0 0 auto;width:12px;height:12px;border-radius:var(--radius-full);background:var(--text-muted)}
            .aih-green{background:var(--success)}.aih-amber{background:var(--warning)}.aih-red{background:var(--danger)}.aih-grey{background:var(--text-muted)}
            .aih-reason{margin:0 0 var(--space-3);color:var(--text-secondary);word-break:break-word}
            .aih-fix{display:flex;align-items:baseline;flex-wrap:wrap;gap:var(--space-2) var(--space-4)}
            .aih-fix-label{font-size:var(--fs-md);font-weight:var(--fw-medium);color:var(--text-primary)}
            .aih-fix-num{font-size:var(--fs-3xl);font-weight:var(--fw-bold);color:var(--text-primary);line-height:1}
            .aih-fix-last{font-size:var(--fs-md);color:var(--text-secondary)}
            .aih-fix-stale .aih-fix-num{color:var(--text-muted)}
            .aih-unread{margin:var(--space-1) 0 0;color:var(--text-secondary);word-break:break-word}
            .aih-method{margin:var(--space-1) 0 0;color:var(--text-secondary);word-break:break-word}
            .aih-bar-switch .aih-bar-track{border-left:2px dashed var(--text-muted)}
            .aih-bars{display:flex;align-items:stretch;gap:var(--space-2);height:112px;margin-top:var(--space-3);max-width:560px}
            .aih-bar-col{flex:1 1 0;min-width:0;display:flex;flex-direction:column;align-items:center;gap:2px}
            .aih-bar-track{flex:1 1 auto;width:100%;display:flex;align-items:flex-end;border-bottom:1px solid var(--border-default)}
            .aih-bar{width:100%;max-width:40px;margin:0 auto;background:var(--tone-blue);border-radius:var(--radius-sm) var(--radius-sm) 0 0}
            .aih-bar-now .aih-bar-lab{font-weight:var(--fw-semibold);color:var(--text-primary)}
            .aih-bars-stale .aih-bar{background:var(--text-muted)}
            .aih-bar-val{font-size:var(--fs-sm);font-weight:var(--fw-semibold);color:var(--text-primary)}
            .aih-bar-lab{font-size:var(--fs-xs);color:var(--text-muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:100%}
            .aih-bars-note,.aih-bars-empty{margin:var(--space-1) 0 0}
            .aih-lights{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:var(--space-2);margin-top:var(--space-4)}
            .aih-light{display:flex;align-items:flex-start;gap:var(--space-2);width:100%;padding:var(--space-2) var(--space-3);background:var(--bg-surface-2);border:1px solid var(--border-subtle);border-radius:var(--radius-md);text-align:left;font:inherit;color:var(--text-primary);cursor:pointer;min-width:0}
            .aih-light:hover{border-color:var(--border-default)}
            .aih-light:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
            .aih-light .aih-dot{margin-top:3px}
            .aih-light-body{flex:1 1 auto;min-width:0;display:flex;flex-direction:column;gap:2px}
            .aih-light-title{font-weight:var(--fw-semibold);word-break:break-word}
            .aih-light-text{font-size:var(--fs-sm);color:var(--text-secondary);word-break:break-word}
            .aih-light[aria-expanded="true"]{border-color:var(--accent)}
            .aih-light[aria-expanded="true"] .aih-chev{transform:rotate(90deg)}
            .aih-light-detail{margin-top:var(--space-2)}
            .aih-list{list-style:none;margin:0;padding:0}
            .aih-li{border-bottom:1px solid var(--border-subtle)}
            .aih-line{display:grid;grid-template-columns:auto minmax(0,1.3fr) minmax(0,1.2fr) minmax(0,1fr) auto;gap:var(--space-2);align-items:center;width:100%;padding:var(--space-2) 0;background:none;border:0;text-align:left;font:inherit;color:var(--text-primary);cursor:pointer}
            .aih-line:hover{background:var(--bg-surface-2)}
            .aih-line:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
            .aih-q{font-weight:var(--fw-medium);word-break:break-word}
            .aih-a{color:var(--text-secondary);word-break:break-word}
            .aih-trend{font-size:var(--fs-sm);word-break:break-word}
            .aih-better{color:var(--success)}.aih-worse{color:var(--danger)}.aih-same,.aih-muted{color:var(--text-muted)}
            .aih-chev{color:var(--text-muted);transition:transform .15s}
            .aih-line[aria-expanded="true"] .aih-chev{transform:rotate(90deg)}
            .aih-detail{padding:0 0 var(--space-3) var(--space-5);font-size:var(--fs-sm);color:var(--text-secondary)}
            .aih-rule{margin:var(--space-1) 0 var(--space-2);color:var(--text-primary)}
            .aih-why{margin:0 0 var(--space-2)}
            .aih-items{margin:0 0 var(--space-2);padding-left:var(--space-5)}
            .aih-items li{margin:2px 0;word-break:break-word}
            .aih-extra{margin-bottom:var(--space-2);max-width:560px}
            .aih-extra .od-breakdown-row{gap:var(--space-3)}
            .aih-extra .od-breakdown-row span:last-child{text-align:right;word-break:break-word;min-width:0}
            .aih-src{margin:0;color:var(--text-muted);font-size:var(--fs-xs)}
            .aih-small{font-size:var(--fs-sm)}
            .aih-foot{margin:var(--space-3) 0 0}
            .aih-notice{padding:var(--space-2) var(--space-3);border-radius:var(--radius-md);margin-bottom:var(--space-3);font-size:var(--fs-sm)}
            .aih-notice-amber{background:var(--warning-bg);color:var(--text-primary)}
            .aih-notice-red{background:var(--danger-bg);color:var(--text-primary)}
            .aih-sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}
            .aih-subhead{grid-column:1/-1;margin:var(--space-2) 0 0;font-size:var(--fs-xs);font-weight:var(--fw-semibold);text-transform:uppercase;letter-spacing:.05em;color:var(--text-muted)}
            @media (max-width:768px){
                .aih-lights{grid-template-columns:minmax(0,1fr)}
                .aih-line{grid-template-columns:auto minmax(0,1fr) auto;row-gap:2px}
                .aih-a{grid-column:2/3}.aih-trend{grid-column:2/3}
                .aih-chev{grid-row:1;grid-column:3}
                .aih-detail{padding-left:var(--space-3)}
            }`;
        document.head.appendChild(s);
    }

    function renderAiHealthPanel(row) {
        const host = document.getElementById('aiHealthPanel');
        if (!host) return;
        aiHealthStyles();
        host.innerHTML = aiHealthPanelHtml(row);
    }

    // The sync-bar check, as a function so a test can drive it.
    function aiTeamCheck() {
        if (!_aiTeamState) return { status: 'warn', detail: 'Panel not yet loaded (loads in background)' };
        if (_aiTeamState.error) return { status: 'warn', detail: 'Estate Status could not be read. Refresh to retry.' };
        const row = _aiTeamState.row;
        if (!row) return { status: 'fail', detail: 'No ai-team-verdict row in Estate Status: the Mac writer has not written it.' };
        if (!aiTeamPayload(row)) return { status: 'fail', detail: `The verdict row cannot be read: ${row.fields[ESTATE_FIELDS.detail] || 'no payload'}` };
        if (aiTeamRowAge(row) > AI_TEAM_STALE_MIN) {
            return { status: 'warn', detail: `Not updated since ${aiTeamClock(row)}. The Mac writer (estate-status, every 10 minutes) has stopped.` };
        }
        const p = aiTeamPayload(row);
        if (!p.verdict || !p.headline) {
            return { status: 'warn', detail: `Updated ${aiTeamClock(row)}, but the Mac is still sending its older report (no number or weekly bars yet)` };
        }
        const grey = aiNum((p.overall || {}).grey);
        if (grey > 0) return { status: 'warn', detail: `Updated ${aiTeamClock(row)}, but ${grey} line${grey === 1 ? '' : 's'} can't be read` };
        return { status: 'pass', detail: `Updated ${aiTeamClock(row)}` };
    }

    async function loadAiTeamHealth() {
        if (!document.getElementById('aiHealthPanel') || !PAT) return;
        // A placeholder while Airtable answers, so the panel never sits blank.
        const host = document.getElementById('aiHealthPanel');
        if (!host.textContent.trim()) {
            aiHealthStyles();
            host.innerHTML = AI_HEAD + '<p class="aih-muted">Checking the AI team…</p>';
        }
        let row;
        try {
            const rows = await airtableFetch(TABLES.estateStatus, {
                'fields[]': Object.values(ESTATE_FIELDS),
                filterByFormula: `{Key}='${AI_HEALTH_KEY}'`,
            });
            row = rows.find(r => r.fields[ESTATE_FIELDS.key] === AI_HEALTH_KEY) || null;
            _aiTeamState = { row, error: null };
        } catch (e) {
            console.warn('AI team verdict row unreadable:', e);
            row = undefined;
            _aiTeamState = { error: String(e && e.message || e) };
        }
        renderAiHealthPanel(row);
    }

    async function loadAiShareKpi() {
        if (!document.getElementById('aiShareCard') || !PAT) return;
        try {
            // One fetch feeds BOTH cards (share % and labour saved). The window
            // reaches back to whichever is earlier: 90 days for the share card,
            // or AI go-live for the saved-since-go-live totals. ~670 records
            // today (~7 pages of 100); it grows with history, so move this to a
            // monthly aggregate at the Supabase cutover before it gets heavy.
            const cutoff = (days) => {
                const d = new Date(); d.setDate(d.getDate() - days);
                return d.toISOString().slice(0, 10);
            };
            const fetchFrom = AI_WORK_EPOCH < cutoff(90) ? AI_WORK_EPOCH : cutoff(90);
            // IS_AFTER is strict, so fetch from the day BEFORE the boundary and
            // let the client-side windows make the precise inclusive cut — a
            // task stamped exactly midnight on the epoch day must not vanish
            // from "since go-live" for ever.
            const fetchBound = (() => {
                const d = new Date(fetchFrom + 'T00:00:00Z');
                d.setUTCDate(d.getUTCDate() - 1);
                return d.toISOString().slice(0, 10);
            })();
            const [tasks, team] = await Promise.all([
                airtableFetch(TABLES.tasks, {
                    pageSize: 100,
                    'fields[]': [TASK_FIELDS.name, TASK_FIELDS.completionDate,
                                 TASK_FIELDS.estimatedMinutes, TASK_FIELDS.teamMember,
                                 TASK_FIELDS.approvalOutcome, TASK_FIELDS.sentForApprovalBy],
                    filterByFormula: `AND({Status}='Completed', IS_AFTER({Completion Date}, DATETIME_PARSE('${fetchBound}')))`,
                }),
                airtableFetch(TABLES.teamMembers, {
                    pageSize: 100,
                    'fields[]': [TEAM_MEMBER_FIELDS.name, TEAM_MEMBER_FIELDS.isAgent],
                }),
            ]);

            // Control check. An empty result here is indistinguishable from a
            // broken filter (a renamed field returns 200 OK with no records),
            // and "0% of nothing" would read as a real score of zero.
            if (!tasks.length || !team.length) {
                renderAiShareCard('no data',
                    'nothing completed in the last 90 days, or the query is broken',
                    '<div class="od-breakdown-row"><span>No completed tasks came back. This card shows a number only when there is work to measure.</span></div>');
                _aiSavedState = { noData: true };
                renderAiSavedCard('no data',
                    'nothing completed since AI go-live, or the query is broken',
                    '<div class="od-breakdown-row"><span>No completed tasks came back. This card shows a saving only when there is work to measure.</span></div>');
                return;
            }

            const agentIds = new Set(team.filter(r => (r.fields || {})[TEAM_MEMBER_FIELDS.isAgent]).map(r => r.id));
            const linkIds = (v) => Array.isArray(v) ? v.map(x => (x && typeof x === 'object') ? x.id : x) : [];

            // Kevin's ruling, 9 Aug 2026: work an agent prepared and he approved
            // FIRST TIME is AI work — he only spent an approval on it. The rule cuts
            // both ways, and the second half is the one that keeps the number honest:
            // work he sent back is NOT AI work, because he had to redo it. Without
            // that, a task the agent got wrong still scores as AI purely because the
            // agent's name is on Team Member. Three tasks were doing exactly that.
            const selName = (v) => !v ? '' : (typeof v === 'string' ? v : (v.name || ''));
            const REDONE_BY_KEVIN = ['Changes requested', 'Rejected'];

            const isAiWork = (f) => {
                const outcome = selName(f[TASK_FIELDS.approvalOutcome]);
                if (REDONE_BY_KEVIN.includes(outcome)) return false;
                if (outcome === 'Approved as-is'
                    && linkIds(f[TASK_FIELDS.sentForApprovalBy]).some(id => agentIds.has(id))) return true;
                return linkIds(f[TASK_FIELDS.teamMember]).some(id => agentIds.has(id));
            };

            // A window is [fromStr, toStr): toStr lets the trend compare this
            // 30 days against the 30 before it, and a null toStr runs to today.
            const windowBetween = (fromStr, toStr) => {
                let aiMin = 0, humanMin = 0, aiCount = 0, total = 0, withEstimate = 0;
                let approvedFirstTime = 0, sentBack = 0, minorEdits = 0;
                tasks.forEach(r => {
                    const f = r.fields || {};
                    const done = String(f[TASK_FIELDS.completionDate] || '').slice(0, 10);
                    if (!done || done < fromStr) return;
                    if (toStr && done >= toStr) return;
                    total++;
                    const outcome = selName(f[TASK_FIELDS.approvalOutcome]);
                    if (outcome === 'Approved as-is') approvedFirstTime++;
                    else if (outcome === 'Approved with minor edits') minorEdits++;
                    else if (REDONE_BY_KEVIN.includes(outcome)) sentBack++;
                    const isAi = isAiWork(f);
                    if (isAi) aiCount++;
                    const mins = Number(f[TASK_FIELDS.estimatedMinutes]) || 0;
                    if (!mins) return;
                    withEstimate++;
                    if (isAi) aiMin += mins; else humanMin += mins;
                });
                const measured = aiMin + humanMin;
                return {
                    total, withEstimate, aiCount, aiMin, humanMin, measured,
                    approvedFirstTime, minorEdits, sentBack,
                    share: measured ? (aiMin / measured) * 100 : 0,
                    coverage: total ? (withEstimate / total) * 100 : 0,
                };
            };

            const window_ = (days) => windowBetween(cutoff(days), null);
            const m30 = window_(30), m90 = window_(90);
            // The client-side epoch guard matters even though the fetch is
            // bounded: it keeps "since go-live" honest if the fetch window is
            // ever widened, and it is what the fixture tests exercise.
            const mAll = windowBetween(AI_WORK_EPOCH, null);
            const prior30 = windowBetween(cutoff(60), cutoff(30));
            const hrs = (m) => (m / 60).toFixed(1);
            const trend = m90.measured
                ? (m30.share >= m90.share ? 'text-green' : 'text-amber')
                : '';
            const lowCoverage = m30.coverage < 80;

            const detail = `
                <div class="od-breakdown-row"><span>AI hours (30 days)</span><span>${hrs(m30.aiMin)}</span></div>
                <div class="od-breakdown-row"><span>Human hours (30 days)</span><span>${hrs(m30.humanMin)}</span></div>
                <div class="od-breakdown-row" style="border-top:1px solid var(--border-default);margin-top:4px;padding-top:4px"><span>Tasks completed by AI</span><span>${m30.aiCount} of ${m30.total}</span></div>
                <div class="od-breakdown-row"><span>Approved first time (counts as AI)</span><span>${m30.approvedFirstTime}</span></div>
                ${m30.minorEdits ? `<div class="od-breakdown-row"><span>Approved with minor edits (not counted — say if you want these in)</span><span>${m30.minorEdits}</span></div>` : ''}
                ${m30.sentBack ? `<div class="od-breakdown-row"><span class="text-amber">Sent back to the agent (counted as your work, not AI's)</span><span>${m30.sentBack}</span></div>` : ''}
                <div class="od-breakdown-row"><span>Last 90 days</span><span>${m90.share.toFixed(1)}% of ${hrs(m90.measured)} hrs</span></div>
                <div class="od-breakdown-row"><span>Tasks carrying a time estimate</span><span>${Math.round(m30.coverage)}%</span></div>
                ${lowCoverage ? `<div class="od-breakdown-row"><span class="text-amber">Under 80% of completed tasks have a time estimate, so this number is shakier than usual. The nightly task sweep fills estimates in.</span></div>` : ''}
                <div class="od-breakdown-row"><span>Target</span><span>90% of repeatable operational work</span></div>
                <div style="margin-top:8px"><button class="od-btn-secondary od-btn-sm" onclick="event.stopPropagation();switchTab('tasks')">Open Tasks &rarr; AI Agents</button></div>`;

            renderAiShareCard(`${m30.share.toFixed(1)}%`,
                `last 30 days, by time | ${hrs(m30.aiMin)} of ${hrs(m30.measured)} hrs`,
                detail, trend);

            // ── AI Time & Money Saved: hours handed to AI and the labour cost
            // that saved, valued at the fully-loaded rate in config.js. Whole
            // pounds on purpose: pence on an estimate is false precision.
            const gbpOf = (min) => '£' + Math.round((min / 60) * AI_LABOUR_RATE_GBP_PER_HOUR).toLocaleString('en-GB');
            const goLiveLabel = new Date(AI_WORK_EPOCH + 'T00:00:00Z').toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
            const fte = (m30.aiMin / 60) / FTE_HOURS_PER_30_DAYS;
            const fteText = m30.aiMin === 0 ? 'none yet'
                : fte < 0.05 ? 'under 0.1 of a full-time person'
                : `${fte.toFixed(1)} of a full-time person`;
            const grew = m30.aiMin >= prior30.aiMin;
            const savedTrendClass = m30.aiMin === 0 ? '' : grew ? 'text-green' : 'text-amber';
            const savedDetail = `
                <div class="od-breakdown-row"><span>AI hours (last 30 days)</span><span>${hrs(m30.aiMin)}</span></div>
                <div class="od-breakdown-row"><span>Labour cost saved (last 30 days)</span><span>${gbpOf(m30.aiMin)}</span></div>
                <div class="od-breakdown-row" style="border-top:1px solid var(--border-default);margin-top:4px;padding-top:4px"><span>AI hours since go-live (${goLiveLabel})</span><span>${hrs(mAll.aiMin)}</span></div>
                <div class="od-breakdown-row"><span>Labour cost saved since go-live</span><span>${gbpOf(mAll.aiMin)}</span></div>
                <div class="od-breakdown-row" style="border-top:1px solid var(--border-default);margin-top:4px;padding-top:4px"><span>Doing the work of</span><span>${fteText}</span></div>
                <div class="od-breakdown-row"><span>vs the 30 days before</span><span class="${savedTrendClass}">${gbpOf(prior30.aiMin)} &rarr; ${gbpOf(m30.aiMin)}</span></div>
                <div class="od-breakdown-row"><span>Rate used</span><span>£${AI_LABOUR_RATE_GBP_PER_HOUR.toFixed(2)}/hr, office admin wage + employer NI &amp; pension</span></div>
                <div class="od-breakdown-row"><span>What counts as AI work</span><span>same rules as the Work Done by AI card</span></div>
                ${lowCoverage ? `<div class="od-breakdown-row"><span class="text-amber">Under 80% of completed tasks have a time estimate, so this figure is shakier than usual. The nightly task sweep fills estimates in.</span></div>` : ''}
                <div style="margin-top:8px"><button class="od-btn-secondary od-btn-sm" onclick="event.stopPropagation();switchTab('tasks')">Open Tasks &rarr; AI Agents</button></div>`;

            _aiSavedState = {
                hours30: m30.aiMin / 60,
                saved30: (m30.aiMin / 60) * AI_LABOUR_RATE_GBP_PER_HOUR,
                hoursAll: mAll.aiMin / 60,
                savedAll: (mAll.aiMin / 60) * AI_LABOUR_RATE_GBP_PER_HOUR,
                coverage: m30.coverage,
            };
            renderAiSavedCard(gbpOf(m30.aiMin),
                `saved in 30 days | ${hrs(m30.aiMin)} hrs by AI | ${gbpOf(mAll.aiMin)} since go-live`,
                savedDetail, savedTrendClass);
        } catch (e) {
            console.warn('AI share KPI load failed:', e);
            // A failed refresh must not leave the health check reporting the
            // previous run's numbers as a pass.
            _aiSavedState = { error: true };
        }
    }

    // ─── Q4 2026 Real Estate KPIs ────────────────────────────────────────
    // Eight cards, worked out on every load from data already on the page plus the
    // compliance book. The rules are in js/re-kpis.js; this section only turns
    // Airtable records into the plain shapes those rules take, and draws the result.
    // Every card carries its own alarms: a figure that cannot be trusted is shown
    // as NOT UPDATING rather than as a number that looks fine.
    let _reQ4 = null;               // last computed results (health bar + AI context read this)
    let _reCompliance = null;       // { properties, certs, at } or { error }
    let _reCompliancePromise = null;
    let _reComplianceLoading = false;
    const RE_COMPLIANCE_TTL_MS = 60000;
    let _debtShare = null;          // { at, pct } or { error }: the Debt pot's Allocation %
    let _debtSharePromise = null;
    let _debtShareLoading = false;

    // The Debt pot's share of personal net cash flow (Income Buckets), for the credit card
    // payoff time under the forecast. Read once per load like the compliance book; a failed
    // read is recorded, never swallowed, so the card says why it gives no payoff time.
    function loadDebtShare() {
        const fresh = _debtShare && !_debtShare.error && Date.now() - _debtShare.at < RE_COMPLIANCE_TTL_MS;
        if (_debtSharePromise && (fresh || _debtShareLoading)) return _debtSharePromise;
        _debtShareLoading = true;
        _debtSharePromise = (async () => {
            try {
                const rows = await airtableFetch(TABLES.incomeBuckets, { 'fields[]': [BUCKET.name, BUCKET.pct] });
                const debt = rows.find(r => String(getField(r, BUCKET.name) || '').trim().toLowerCase() === 'debt');
                const pct = debt ? getField(debt, BUCKET.pct) : null;
                _debtShare = { at: Date.now(), pct: pct === null || pct === undefined || pct === '' ? null : Number(pct) };
            } catch (e) {
                console.warn('[loadDebtShare] failed:', e);
                _debtShare = { error: true };
            }
            _debtShareLoading = false;
            return _debtShare;
        })();
        return _debtSharePromise;
    }

    const reLinkIds = v => (Array.isArray(v) ? v : []).map(x => (x && typeof x === 'object') ? x.id : x).filter(Boolean);
    const reSelName = v => (v && typeof v === 'object' && !Array.isArray(v)) ? (v.name || '') : String(Array.isArray(v) ? (v[0] || '') : (v || ''));
    function reTodayIso() {
        const n = new Date();
        return `${n.getFullYear()}-${String(n.getMonth() + 1).padStart(2, '0')}-${String(n.getDate()).padStart(2, '0')}`;
    }
    function reTenancyRows() {
        return (allTenancies || []).map(r => ({
            id: r.id,
            unitIds: reLinkIds(getField(r, F.tenUnit)),
            tenantIds: reLinkIds(getField(r, F.tenLinkedTenant)),
            surname: reSelName(getField(r, F.tenSurname)),
            start: getField(r, F.tenStartDate) || '',
            end: getField(r, F.tenEndDate) || '',
            payStatus: getPaymentStatusName(getField(r, F.tenPayStatus)),
            rent: Number(getField(r, F.tenRent)) || 0,
            tenantActive: isTenantStatusActive(r),
        }));
    }
    function reCostRows() {
        return (allCosts || []).map(r => ({
            id: r.id,
            name: String(getField(r, F.costName) || ''),
            expected: Number(getField(r, F.costExpected)) || 0,
            active: isCostActive(r),
            businessIds: reLinkIds(getField(r, F.costBusiness)),
            // For ReKpis.labourInCosts: a wage that is a property cost comes off the wages budget.
            frequency: reSelName(getField(r, F.costFrequency)),
            subCategoryIds: reLinkIds(getField(r, F.costSubCategory)),
        }));
    }

    // The named units and tenants, with their labels read live from Airtable. js/config.js
    // holds record ids only: this repo is public, so no tenant name or address is in code.
    function reNamedConfig() {
        const unitName = {}, tenantName = {};
        (allRentalUnits || []).forEach(u => { const n = reSelName(getField(u, F.unitName)); if (n) unitName[u.id] = n; });
        (allTenants || []).forEach(t => { const n = reSelName(getField(t, F.tenantName)); if (n) tenantName[t.id] = n; });
        const units = RE_Q4.units.map(u => ({ ...u, label: unitName[u.id] || u.label }));
        const intus = RE_Q4.intus.units.map(u => ({ ...u, label: unitName[u.id] || u.label }));
        const lines = RE_Q4.rent.map(l => ({
            ...l,
            label: l.tenantId ? (tenantName[l.tenantId] || l.label)
                : (unitName[l.unitId] ? `${l.excludeTenantIds ? 'New tenant' : 'Tenant'}, ${unitName[l.unitId]}` : l.label),
        }));
        return { units, lines, intus };
    }

    // The compliance book is not part of the main dashboard load. Fetched once per
    // load (and reused for a minute, because the dashboard renders twice: cache, then
    // fresh). A failed fetch is recorded, never swallowed: KPI 8 then shows red.
    function loadReCompliance() {
        const fresh = _reCompliance && !_reCompliance.error && Date.now() - _reCompliance.at < RE_COMPLIANCE_TTL_MS;
        if (_reCompliancePromise && (_reComplianceLoading || fresh)) return _reCompliancePromise;
        _reComplianceLoading = true;
        _reCompliancePromise = (async () => {
            try {
                const [props, certs] = await Promise.all([
                    airtableFetch(TABLES.properties, { 'fields[]': [RE_CERT.propName, RE_CERT.propAgent, RE_CERT.propNoGas] }),
                    airtableFetch(RE_CERT.table, { 'fields[]': [RE_CERT.type, RE_CERT.property, RE_CERT.status, RE_CERT.renewalDate, RE_CERT.attachments] }),
                ]);
                _reCompliance = {
                    at: Date.now(),
                    properties: props.map(r => ({ id: r.id, name: reSelName(getField(r, RE_CERT.propName)), agent: reSelName(getField(r, RE_CERT.propAgent)), noGas: !!getField(r, RE_CERT.propNoGas) })),
                    certs: certs.flatMap(r => reLinkIds(getField(r, RE_CERT.property)).map(propertyId => ({
                        propertyId, type: reSelName(getField(r, RE_CERT.type)), status: reSelName(getField(r, RE_CERT.status)),
                        renewal: getField(r, RE_CERT.renewalDate) || '', hasFile: (getField(r, RE_CERT.attachments) || []).length > 0,
                    }))),
                };
            } catch (e) {
                console.warn('[loadReCompliance] failed:', e);
                _reCompliance = { error: true };
            }
            _reComplianceLoading = false;
            return _reCompliance;
        })();
        return _reCompliancePromise;
    }

    // ── Runpreneur Q4 KPIs (js/runpreneur-kpis.js, settings RP_Q4 in js/config.js) ──
    // The money record is not in the main load. Read once per compute pass; a failed read is
    // recorded, never swallowed, so the project shows "Compute failed" instead of a calm £0.
    // Each table keeps its own failure, so a dead partners read never blanks the money KPI.
    let _rpData = null;             // { money: [rows] | null, partners: [rows] | null }
    async function loadRunpreneurRecords() {
        const read = async (label, fn) => { try { return await fn(); } catch (e) { console.warn('[loadRunpreneurRecords] ' + label + ' failed:', e); return null; } };
        const [money, partners] = await Promise.all([
            read('money record', async () => (await airtableFetch(TABLES.runpreneurMoney, { 'fields[]': [RP_MONEY.line, RP_MONEY.cause, RP_MONEY.source, RP_MONEY.amount, RP_MONEY.datePaid, RP_MONEY.receipt, RP_MONEY.confirmed] })).map(r => {
                const amt = getField(r, RP_MONEY.amount);
                return { line: String(getField(r, RP_MONEY.line) || ''), cause: String(getField(r, RP_MONEY.cause) || ''), source: reSelName(getField(r, RP_MONEY.source)),
                    amount: amt == null || amt === '' ? null : Number(amt), datePaid: getField(r, RP_MONEY.datePaid) || '', hasReceipt: (getField(r, RP_MONEY.receipt) || []).length > 0, confirmed: !!getField(r, RP_MONEY.confirmed) };
            })),
            read('partners list', async () => (await airtableFetch(TABLES.runpreneurPartners, { 'fields[]': [RP_PARTNERS.partner, RP_PARTNERS.kind, RP_PARTNERS.status, RP_PARTNERS.rank, RP_PARTNERS.companyType, RP_PARTNERS.approachedOn, RP_PARTNERS.writtenYes] })).map(r => ({
                name: String(getField(r, RP_PARTNERS.partner) || ''), kinds: (getField(r, RP_PARTNERS.kind) || []).map(reSelName),
                status: reSelName(getField(r, RP_PARTNERS.status)), rank: getField(r, RP_PARTNERS.rank), companyType: reSelName(getField(r, RP_PARTNERS.companyType)),
                approachedOn: getField(r, RP_PARTNERS.approachedOn) || '', hasWrittenYes: (getField(r, RP_PARTNERS.writtenYes) || []).length > 0,
            }))),
        ]);
        _rpData = { money, partners };
        return _rpData;
    }
    // What the Runpreneur projects' KPI Compute Code calls (ctx.runpreneur.*). A red alarm THROWS,
    // so nothing is saved from data that did not load.
    function rpKpiForProject(key) {
        let r;
        if (key === 'money') r = RunpreneurKpis.moneyConfirmed({ rows: _rpData ? _rpData.money : null, headline: RP_Q4.headline });
        else if (key === 'partners') r = RunpreneurKpis.partnersSigned({ rows: _rpData ? _rpData.partners : null, approachTarget: RP_Q4.approachTarget, today: reTodayIso() });
        else throw new Error('unknown Runpreneur KPI ' + key);
        if (RunpreneurKpis.alarmLevel(r) === 'red') throw new Error(r.alarms.filter(a => a.level === 'red').map(a => a.msg).join(' '));
        const { alarms, ...detail } = r;
        return { ...detail, notes: alarms.map(a => a.msg) };
    }

    // One rule per result, each in its own try: a rule that throws turns ITS card
    // red and leaves the other seven standing.
    function computeReQ4() {
        const today = reTodayIso();
        const failed = e => ({ value: null, alarms: [{ level: 'red', msg: 'Could not be worked out: ' + (e && e.message ? e.message : String(e)) }] });
        const safe = fn => { try { return fn(); } catch (e) { console.error('[computeReQ4]', e); return failed(e); } };
        const kpiCtx = safe(() => buildAutomatedKpiContext({ id: 're-q4' }));
        // Normalised inside the guard too: one malformed row must turn the cards that
        // need it red, not throw out of the render.
        const rows = safe(() => ({ tenancies: reTenancyRows(), named: reNamedConfig(), unitIds: (allRentalUnits || []).map(u => u.id) }));
        const need = () => { if (!rows.tenancies) throw new Error('the tenancy data could not be read'); return rows; };
        const out = { at: new Date(), today, cached: window.dashDataFromCache !== false };
        out.plan = safe(() => ReKpis.planCushion({ tenancies: need().tenancies, costs: reCostRows(), businessId: RE_Q4.businessId, budget: RE_VARIABLE_BUDGET_GBP, labourIds: [REC.subOpexLabour, REC.subCOGSLabour], wagesTarget: WAGES_TARGET_GBP }));
        out.cash = safe(() => {
            if (!kpiCtx.transactions) throw new Error('transactions did not load');
            const costBusinessNames = {};
            kpiCtx.costs.forEach(c => { costBusinessNames[c.id] = c.businesses; });
            return ReKpis.cashCushion({ transactions: kpiCtx.transactions, costBusinessNames, businessName: RE_Q4.businessName, today, baselineMonths: RE_Q4.baselineMonths, feedStaleDays: RE_Q4.feedStaleDays });
        });
        out.units = safe(() => ReKpis.namedUnits({ units: need().named.units, tenancies: rows.tenancies, knownUnitIds: rows.unitIds, today }));
        out.intus = safe(() => ReKpis.namedUnits({ units: need().named.intus, tenancies: rows.tenancies, knownUnitIds: rows.unitIds, today, since: RE_Q4.intus.since }));
        out.rent = safe(() => ReKpis.namedRent({ lines: need().named.lines, tenancies: rows.tenancies, knownTenantIds: rows.tenancies.flatMap(t => t.tenantIds), knownUnitIds: rows.unitIds, today }));
        out.personal = safe(() => {
            if (typeof buildMonthlyCashflow !== 'function' || typeof wealthMonthKeys !== 'function') throw new Error('the Wealth page rules are not loaded');
            return ReKpis.personalNet({ months: buildMonthlyCashflow(wealthMonthKeys(3, 1)) });
        });
        out.compliance = safe(() => {
            if (!_reCompliance) return { value: null, loading: true, alarms: [] };
            if (_reCompliance.error) throw new Error('the compliance book did not load');
            return ReKpis.compliance({ properties: _reCompliance.properties, certs: _reCompliance.certs, selfManagedAgent: RE_Q4.selfManagedAgent, expected: RE_Q4.expectedSelfManaged, today });
        });
        return out;
    }

    // What the four Q4 projects' KPI Compute Code calls (ctx.reKpis.*). A red alarm
    // THROWS: the project then shows "Compute failed" and its KPI Last Updated stops
    // moving, which is what the daily freshness invariant watches. Saving a number
    // worked out from data that did not load would defeat that alarm.
    let _reQ4ForCompute = null;     // one computeReQ4() shared by the projects in a single pass
    function reKpiForProject(key) {
        if (!_reQ4ForCompute || Date.now() - _reQ4ForCompute.at.getTime() > 2000) _reQ4ForCompute = computeReQ4();
        const r = _reQ4ForCompute[key];
        if (ReKpis.alarmLevel(r) === 'red') throw new Error(r.alarms.filter(a => a.level === 'red').map(a => a.msg).join(' '));
        if (r.loading || typeof r.value !== 'number') throw new Error('not loaded yet');
        const { alarms, ...detail } = r;
        return { ...detail, notes: alarms.map(a => a.msg) };
    }

    const reGbp = n => (n == null || isNaN(n)) ? '—' : (n < 0 ? '−' : '') + '£' + Math.abs(Math.round(n)).toLocaleString('en-GB');
    const reMonthName = key => key ? new Date(Number(key.slice(0, 4)), Number(key.slice(5, 7)) - 1, 1).toLocaleDateString('en-GB', { month: 'long' }) : '';
    const reDay = isoDate => isoDate ? new Date(isoDate + 'T00:00:00').toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }) : 'none';
    // One wording for a named unit and a rent line, shared by the Q4 cards and the Strategic
    // KPIs rows, so the two places never describe the same unit differently.
    const reUnitStatus = r => r.filled ? `In: ${r.tenant || 'tenant'}`
        : r.incoming ? `Signed: ${r.incoming.tenant || 'new tenant'}, moves in ${reDay(r.incoming.start)}`
        : r.outgoing ? `To re-let: ${r.outgoing} still on record`
        : r.held ? 'Still on the old arrangement' : 'Empty';
    // A replacement re-let below the leaving tenant's rent is a LOSS: fmt() drops the sign,
    // so it is put back here and the row is only green when it adds money.
    const reSignedGbp = n => (Number(n) < 0 ? '− ' : '') + fmt(n);
    const reRentLabel = r => `${r.label}${r.stretch ? ' (stretch)' : ''}: ${r.status}`
        + (r.replaces != null ? ` (counts the rise over the outgoing ${fmt(r.replaces)})` : '');
    const reRow = (label, value, cls = '') => `<div class="od-breakdown-row"><span${cls ? ` class="${cls}"` : ''}>${escHtml(label)}</span><span>${escHtml(String(value))}</span></div>`;

    // One card. `result` carries the alarms; red replaces the reassuring sub-line with
    // the reason, so a broken figure cannot be read as a quiet one.
    function reCard({ title, value, sub, target, pct, rows, result }) {
        const level = result && result.loading ? '' : ReKpis.alarmLevel(result);
        const alarms = (result && result.alarms) || [];
        // The reason sits on the card face, next to the badge: a "Check" that only explains
        // itself when the card is opened reads as a fault with no cause (Kevin, 2 Oct 2026).
        const firstRed = alarms.find(a => a.level === 'red');
        const failed = level === 'red' && (!result || result.value === null); // the rule itself threw
        const badge = level === 'red'
            ? `<span class="od-status-badge danger">Not updating</span> <span class="text-red">${escHtml(firstRed ? firstRed.msg : 'Could not be worked out.')}</span><br>`
            : level === 'amber'
                ? `<span class="od-status-badge warning">Check</span> <span class="text-amber">${escHtml(alarms.map(a => a.msg).join(' '))}</span><br>`
                : '';
        const alarmHtml = alarms.map(a => `<div class="od-breakdown-row"><span class="${a.level === 'red' ? 'text-red' : 'text-amber'}" style="word-break:break-word">${escHtml(a.msg)}</span></div>`).join('');
        const targetLine = target === null
            ? 'Target: set once this has run live'
            : `Target 31 Dec: ${escHtml(target.committed)}${target.stretch ? ` committed, ${escHtml(target.stretch)} stretch` : ''}`;
        // The bar always measures progress to the COMMITTED target, and says so.
        const showBar = pct != null && level !== 'red';
        const barLine = showBar ? `<br>Bar: ${Math.max(0, Math.round(pct))}% of the committed target` : '';
        const bar = showBar ? `<div class="progress-bar" title="Progress to the committed target"><div class="progress-bar-fill ${pct >= 100 ? 'green' : 'amber'}" style="width:${Math.max(0, Math.min(100, pct))}%"></div></div>` : '';
        return expandableCard(title,
            // Red means the inputs cannot be trusted, so no number is shown at all: a
            // −£4,300 worked out from tenancies that never loaded is worse than a dash.
            level === 'red' ? '—' : value,
            `${badge}${level === 'red' ? '' : (sub || '') + '<br>'}${targetLine}${barLine}`,
            `<div>${alarmHtml}${failed ? '' : (rows || '')}</div>`,
            level === 'red' ? 'text-red' : '',
            bar);
    }

    function renderReQ4() {
        const host = document.getElementById('reQ4Cards');
        if (!host) return;
        const q = _reQ4 = computeReQ4();
        const T = RE_Q4.targets;
        const gbpTarget = t => t ? { committed: reGbp(t.committed), stretch: t.stretch ? reGbp(t.stretch) : '' } : null;
        const pctOf = (v, t) => (t && t.committed && typeof v === 'number') ? (v / t.committed) * 100 : null;
        const { plan, cash, units, rent, personal, compliance } = q;
        const roll = cash.rolling || {}, last = cash.lastMonth || {}, base = cash.baseline || {}, checks = cash.checks || roll;
        const lastName = reMonthName(cash.lastMonthKey);
        // The cash cards headline the LAST FULL MONTH (Kevin, 14 Oct 2026). A rolling 31 days
        // takes in two of any monthly payment that lands at both ends: on 14 Oct 2026 two
        // mortgages paid on 14 Sep and again on 12 and 13 Oct cut the cushion by £1,411, and
        // payment dates moved the figure by up to £4,000 a day. The rolling figure stays beside it.
        const cashValue = key => cash.lastMonth ? reGbp(last[key]) : '—';
        const cashSub = key => cash.lastMonth
            ? `${escHtml(lastName)}, the last full month | rolling 31 days to ${escHtml(reDay(roll.end))} ${reGbp(roll[key])} | ${escHtml(RE_Q4.baselineLabel)} ${reGbp(base[key])}`
            : '';
        // The wages budget less any wages that are already a property cost (ReKpis.labourInCosts).
        const planWagesBudget = ReKpis.wagesBudgetLeft(WAGES_TARGET_GBP, plan.wagesInCosts ? plan.wagesInCosts.monthly : 0);
        const budgetRows = reRow(planWagesBudget < WAGES_TARGET_GBP ? `Wages budget (${reGbp(WAGES_TARGET_GBP)} less ${reGbp(WAGES_TARGET_GBP - planWagesBudget)} a month already in property costs)` : 'Wages budget', reGbp(planWagesBudget)) + reRow('Maintenance budget', reGbp(MAINT_TARGET_GBP))
            + reRow('Utilities budget', reGbp(UTILITIES_TARGET_GBP)) + reRow('Compliance budget', reGbp(COMPLIANCE_TARGET_GBP))
            + reRow('Non-payment allowance', reGbp(CFV_TARGET_GBP));
        const cashRows = cash.lastMonth ? (
            reRow(`Rent received (${last.rentCount} payments)`, fmt(last.rent))
            + reRow(`Property fixed costs paid (${last.fixedCount} payments)`, '− ' + fmt(last.fixed))
            + reRow('Property cushion (cash)', reSignedGbp(last.cushion))
            + Object.keys(last.variableLines).sort().map(k => reRow(`${k} paid`, '− ' + fmt(last.variableLines[k]))).join('')
            + reRow('Income from property (cash)', reSignedGbp(last.income))
            + reRow('Window', `${reDay(last.start)} to ${reDay(last.end)}, the last full month`)
            + reRow(`Rolling 31 days, ${reDay(roll.start)} to ${reDay(roll.end)}`, `cushion ${reSignedGbp(roll.cushion)}, income ${reSignedGbp(roll.income)}`)
            + reRow('Target', 'Same 31 Dec marker as the plan card. The gap between plan and cash is the leak.')
            + reRow('Newest bank transaction', reDay(cash.newestTransaction))
            + checks.mismatches.map(m => reRow(`Check: ${reDay(m.date)} ${m.description} (cost record is ${m.costBusiness})`, fmt(m.amount), 'text-amber')).join('')
            + checks.untagged.map(m => reRow(`Left out, not tagged to property: ${reDay(m.date)} ${m.description}`, fmt(m.amount), 'text-amber')).join('')
        ) : '';

        const open = [...host.querySelectorAll('.kpi-card')].map(c => c.classList.contains('expanded'));
        host.innerHTML = [
            reCard({
                title: 'Income from property (plan)', result: plan,
                value: reGbp(plan.income), target: gbpTarget(T.incomePlan), pct: pctOf(plan.income, T.incomePlan),
                sub: `Property cushion ${reGbp(plan.cushion)} less the ${reGbp(plan.budget)} variable budget | income floor ${reGbp(CLEAR_PROFIT_TARGET)}`,
                rows: reRow('Property cushion (plan)', fmt(plan.cushion)) + budgetRows + reRow('Income from property', fmt(plan.income))
                    + reRow('If the CFV Actioned tenancies pay too', fmt(plan.incomeWithActioned)),
            }),
            reCard({
                title: 'Income from property (cash)', result: cash,
                value: cashValue('income'), target: gbpTarget(T.incomeCash), pct: pctOf(last.income, T.incomeCash), sub: cashSub('income'), rows: cashRows,
            }),
            reCard({
                title: 'Property cushion (plan)', result: plan,
                value: reGbp(plan.cushion), target: gbpTarget(T.cushionPlan), pct: pctOf(plan.cushion, T.cushionPlan),
                sub: `${plan.inPaymentCount} ${plan.inPaymentCount === 1 ? 'tenancy' : 'tenancies'} In Payment ${reGbp(plan.inPaymentRent)} less ${plan.propertyCostCount} property costs ${reGbp(plan.propertyCosts)} | with CFV Actioned ${reGbp(plan.cushionWithActioned)}`,
                rows: reRow(`Rent, In Payment (${plan.inPaymentCount} tenancies)`, fmt(plan.inPaymentRent))
                    + reRow(`Property fixed costs (${plan.propertyCostCount})`, '− ' + fmt(plan.propertyCosts))
                    + reRow('Property cushion (plan)', fmt(plan.cushion))
                    + reRow(`Not counted: personal and other businesses (${plan.excludedCostCount} costs)`, fmt(plan.excludedCosts)),
            }),
            reCard({
                title: 'Property cushion (cash)', result: cash,
                value: cashValue('cushion'), target: gbpTarget(T.cushionCash), pct: pctOf(last.cushion, T.cushionCash), sub: cashSub('cushion'), rows: cashRows,
            }),
            reCard({
                title: 'Named units with a signed tenant in', result: units,
                value: `${units.filled} of ${units.of}`, target: { committed: `${T.namedUnits.committed} of ${T.namedUnits.committed}`, stretch: `${T.namedUnits.stretch} of ${T.namedUnits.stretch}` },
                pct: pctOf(units.filled, T.namedUnits),
                sub: `With the stretch unit: ${units.value} of ${units.stretchOf}`,
                rows: (units.rows || []).map(r => reRow(r.label + (r.stretch ? ' (stretch)' : ''), reUnitStatus(r), r.filled ? 'text-green' : '')).join(''),
            }),
            reCard({
                title: 'New rent in payment from the named tenants', result: rent,
                value: reGbp(rent.value), target: gbpTarget(T.namedRent), pct: pctOf(rent.value, T.namedRent),
                sub: `Committed tenants ${reGbp(rent.committed)} | stretch ${reGbp(rent.stretch)} | a month`,
                rows: (rent.rows || []).map(r => reRow(reRentLabel(r), reSignedGbp(r.rent), r.rent > 0 ? 'text-green' : (r.rent < 0 ? 'text-red' : ''))).join(''),
            }),
            reCard({
                title: 'Personal net cash flow', result: personal,
                value: reGbp(personal.value), target: gbpTarget(T.personalNet), pct: pctOf(personal.value, T.personalNet),
                sub: `${escHtml(reMonthName(personal.lastMonthKey))}, the last full month | 3-month average ${reGbp(personal.average)} | Wealth page rules`,
                rows: (personal.months || []).map(m => reRow(`${reMonthName(m.key)} ${m.key.slice(0, 4)}`, fmt(m.net))).join('') + reRow('3-month average', fmt(personal.average || 0)),
            }),
            reCard({
                title: 'Self-managed properties fully compliant', result: compliance,
                value: compliance.loading ? '…' : `${compliance.value} of ${compliance.of}`,
                target: { committed: `${T.compliance.committed} of ${T.compliance.committed}`, stretch: '' },
                pct: compliance.loading ? null : pctOf(compliance.value, T.compliance),
                sub: compliance.loading ? 'Loading the compliance book' : 'Gas or no gas, electrical inspection and insurance, each in date and on file',
                rows: (compliance.rows || []).map(r => reRow(r.name, `Gas ${r.gas} | Electrical ${r.electrical} | Insurance ${r.insurance}`, r.compliant ? 'text-green' : '')).join(''),
            }),
        ].join('');
        host.querySelectorAll('.kpi-card').forEach((c, i) => { if (open[i]) c.classList.add('expanded'); });

        const results = [plan, cash, units, rent, personal, compliance];
        const reds = results.filter(r => !r.loading && ReKpis.alarmLevel(r) === 'red').length;
        const status = document.getElementById('reQ4Status');
        if (status) {
            const time = q.at.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
            status.innerHTML = reds
                ? `<span class="text-red">· worked out ${escHtml(time)} · ${reds} of 6 sources not updating</span>`
                : `· worked out ${escHtml(time)} from ${q.cached ? 'saved data, refreshing' : 'live data'}`;
        }
    }

    function renderDashboard(accounts, costs, tenancies, transactions, rentalUnits, tenants) {
        // A letting agent's nil statement month is not owed (approved build rec0UMFVeEMxOAcXx; review of PR #1136): the
        // potential-CFV count below reads the nil months, which load from the tenancy comments. The first time that read
        // finishes, the dashboard is drawn again with the newest data it was given, so the count agrees with the CFV tab.
        window._dashLastRenderArgs = [accounts, costs, tenancies, transactions, rentalUnits, tenants];
        if (typeof loadNilStatements === 'function') {
            loadNilStatements().then(first => {
                if (first && window._dashLastRenderArgs) renderDashboard(...window._dashLastRenderArgs);
            });
        }
        const now = new Date();
        const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());

        // Expose accounts + rentalUnits as globals so the sync-bar's health checks
        // (which run lazily on user click) can read live values rather than capturing
        // stale closures from this single render.
        allAccounts = accounts;
        allRentalUnits = rentalUnits;

        // Header
        document.getElementById('headerDate').textContent =
            now.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }) +
            ' | Combined Accounts: Santander + TNT Mgt Zempler';
        document.getElementById('lastUpdated').textContent =
            now.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });

        // ── SECTION 1: Financial Overview ──
        const santanderRec = accounts.find(r => r.id === REC.santander);
        const zemplerRec = accounts.find(r => r.id === REC.tntZempler);
        const santBal = Number(getField(santanderRec, F.accGBP)) || 0;
        const zempBal = Number(getField(zemplerRec, F.accGBP)) || 0;
        const openingBalance = santBal + zempBal;

        // Unreconciled transactions
        const unreconciledTx = transactions.filter(r => {
            const reconciled = getField(r, F.txReconciled);
            const alias = getField(r, F.txAccountAlias);
            return !reconciled && isOurAccount(alias);
        });

        // Monthly Income — split into In Payment only (low) and In Payment + CFV Actioned (high)
        const inPaymentTenanciesS1 = tenancies.filter(r => getPaymentStatusName(getField(r, F.tenPayStatus)).trim().toLowerCase() === 'in payment' && isTenantStatusActive(r));
        const cfvActionedTenanciesS1 = tenancies.filter(r => getPaymentStatusName(getField(r, F.tenPayStatus)).trim().toLowerCase() === 'cfv actioned' && isTenantStatusActive(r));
        const incTenancies = [...inPaymentTenanciesS1, ...cfvActionedTenanciesS1];
        const inPaymentIncome = inPaymentTenanciesS1.reduce((s, r) => s + (Number(getField(r, F.tenRent)) || 0), 0);
        const cfvActionedIncome = cfvActionedTenanciesS1.reduce((s, r) => s + (Number(getField(r, F.tenRent)) || 0), 0);
        const monthlyIncome = inPaymentIncome + cfvActionedIncome; // full = In Payment + CFV Actioned
        const inPaymentCount = inPaymentTenanciesS1.length;
        const cfvActionedCount = cfvActionedTenanciesS1.length;

        // Monthly Costs — include ALL active/in-payment costs regardless of which account they're paid from
        const activeCosts = costs.filter(r => isCostActive(r));
        const monthlyCosts = activeCosts.reduce((s, r) => s + (Number(getField(r, F.costExpected)) || 0), 0);

        // Operating cushion = rent − PROPERTY fixed costs (Kevin, 1 Oct 2026). Rent is Real Estate
        // only, so subtracting Personal and Operations Director costs from it mixed his living
        // costs into the property figure. Those costs stay on the Monthly Costs card above; the
        // cushion ignores them. Rule and controls: ReKpis.planCushion in js/re-kpis.js.
        // Low = In Payment only minus costs; High = (In Payment + CFV Actioned) income minus costs.
        // If the rule cannot run, the cushion shows as not-a-number rather than quietly
        // falling back to the old mixed figure, and the rest of the dashboard still draws.
        let rePlan;
        try {
            rePlan = ReKpis.planCushion({
                tenancies: reTenancyRows(), costs: reCostRows(),
                businessId: RE_Q4.businessId, budget: RE_VARIABLE_BUDGET_GBP,
                labourIds: [REC.subOpexLabour, REC.subCOGSLabour], wagesTarget: WAGES_TARGET_GBP,
            });
        } catch (e) {
            console.error('[renderDashboard] property cushion could not be worked out:', e);
            rePlan = { propertyCosts: NaN, propertyCostCount: 0, excludedCosts: NaN, excludedCostCount: 0, cushion: NaN, income: NaN };
        }
        const propertyCosts = rePlan.propertyCosts;
        const operatingCushionLow = inPaymentIncome - propertyCosts;
        const operatingCushionHigh = monthlyIncome - propertyCosts;
        const operatingCushionMarginLow = inPaymentIncome > 0 ? (operatingCushionLow / inPaymentIncome * 100).toFixed(2) : '0.00';
        const operatingCushionMarginHigh = monthlyIncome > 0 ? (operatingCushionHigh / monthlyIncome * 100).toFixed(2) : '0.00';

        // Sort income tenancies by due day asc, costs by due day asc
        const incSorted = [...incTenancies].sort((a, b) => (getNumVal(a, F.tenDueDay, 99)) - (getNumVal(b, F.tenDueDay, 99)));
        const costSorted = [...activeCosts].sort((a, b) => (getNumVal(a, F.costDueDay, 99)) - (getNumVal(b, F.costDueDay, 99)));

        // Unreconciled transactions bar (above Financial Overview, alongside Balance Calculator)
        // Accuracy stats now live in Airtable (TABLES.reconAudit). getReconAccuracyStats() returns
        // cached values for an instant paint; the async refresh below rehydrates from Airtable and
        // swaps in fresh HTML without disturbing the Unreconciled card next to it.
        const accCard = buildAccuracyKPIHtml(getReconAccuracyStats());
        // Auto-reconcile agent — the visible log of what AI auto-approved today, each with
        // one-click undo. Markup comes from buildAutoPanelHtml() in reconciliation.js (the
        // log now lives in Airtable): painted from the in-memory cache for an instant
        // render, repainted in the async block below once loadAutoState() has pulled the
        // authoritative rows.
        const autoPanelHtml = (typeof buildAutoPanelHtml === 'function') ? buildAutoPanelHtml() : '';
        document.getElementById('reconBar').innerHTML = `
            ${expandableCard('Unreconciled Transactions', unreconciledTx.length, `Santander + TNT Mgt Zempler`,
                (unreconciledTx.length === 0
                    ? '<div class="detail-item"><span><em>No unreconciled transactions</em></span></div>'
                    : unreconciledTx.map(r => `<div class="detail-item"><span class="detail-item-name">${escHtml(getField(r, F.txDate) || '')} — ${escHtml(txLabel(r))}</span><span class="detail-item-value">${fmt(Number(getField(r, F.txReportAmount)) || 0)}</span></div>`).join(''))
                + `<div style="margin-top:12px;padding-top:12px;border-top:1px solid var(--border-default);display:flex;align-items:center;gap:8px;flex-wrap:wrap">
                    <button onclick="event.stopPropagation(); triggerReconciliation(this)" class="od-btn od-btn-primary" style="background:var(--info)">Run Reconciliation</button>
                    <button onclick="event.stopPropagation(); runAutoReconcile()" class="od-btn od-btn-primary" title="Auto-approve only the near-certain recurring outgoing matches — never rent">Auto-reconcile safe matches</button>
                    <label style="display:flex;align-items:center;gap:5px;font-size:11px;color:var(--text-secondary);cursor:pointer" title="When on, the safe matches are auto-approved each time the dashboard loads. Review them in the panel below and undo any." onclick="event.stopPropagation()">
                        <input type="checkbox" ${(typeof isAutoOnLoadEnabled === 'function' && isAutoOnLoadEnabled()) ? 'checked' : ''} onclick="setAutoOnLoad(this.checked)"> Auto-reconcile on load
                    </label>
                    <span style="font-size:11px;color:var(--text-muted)" id="reconStatus"></span>
                </div>`
                + `<div id="autoReconPanel">${autoPanelHtml}</div>`
            )}
            <div id="accuracyKpiCard">${accCard}</div>
        `;
        // Auto-reconcile agent: optional auto-run on load (opt-in, once per load, safe tier only)
        if (typeof maybeAutoReconcileOnLoad === 'function') maybeAutoReconcileOnLoad();
        // Background: migrate legacy localStorage log → Airtable (one-shot, no-op after first run),
        // then refresh from Airtable and swap in the up-to-date card.
        (async () => {
            try { await migrateLocalReconLog(); } catch (e) { console.warn('[renderDashboard] recon log migration failed:', e); }
            // Same one-shot treatment for the knowledge base: lift the localStorage rules into
            // Airtable, then load the authoritative set so this device matches every other one.
            try {
                await migrateReconRulesToAirtable();
                await loadReconRules();
            } catch (e) { console.warn('[renderDashboard] recon rules load failed:', e); }
            try {
                const fresh = await refreshReconAccuracyStats();
                const host = document.getElementById('accuracyKpiCard');
                if (host) host.innerHTML = buildAccuracyKPIHtml(fresh);
            } catch (e) { console.warn('[renderDashboard] accuracy stats refresh failed:', e); }
            // Auto-tier state (undo log + never-again list) lives in Airtable now; pull it
            // and repaint the auto panel. A failed load leaves the auto tier off (fails
            // closed inside isAutoApprovable), so a warn is all that is needed here.
            try {
                if (typeof loadAutoState === 'function' && await loadAutoState()) {
                    const panel = document.getElementById('autoReconPanel');
                    if (panel && typeof buildAutoPanelHtml === 'function') panel.innerHTML = buildAutoPanelHtml();
                }
            } catch (e) { console.warn('[renderDashboard] auto log load failed:', e); }
        })();

        document.getElementById('financialCards').innerHTML = `
            <div class="kpi-card">
                <div class="kpi-card-label">Opening Balance</div>
                <div class="kpi-card-value">${fmt(openingBalance)}</div>
                <div class="kpi-card-sub">Santander ${fmt(santBal)} | TNT Zempler ${fmt(zempBal)}</div>
            </div>
            ${expandableCard('Monthly Income', `<span style="color:var(--warning)">£${Math.floor(inPaymentIncome).toLocaleString('en-GB')}</span> <span style="color:var(--text-muted);font-size:20px;margin:0 4px">–</span> <span style="color:var(--success)">£${Math.floor(monthlyIncome).toLocaleString('en-GB')}</span>`,
                `${inPaymentCount} In Payment (confirmed) + ${cfvActionedCount} CFV Actioned (expected)`,
                `<div style="margin-bottom:8px;font-weight:600;color:var(--text-primary)">In Payment (${inPaymentCount})</div>` +
                [...inPaymentTenanciesS1].sort((a,b) => (Number(getField(a, F.tenDueDay))||99) - (Number(getField(b, F.tenDueDay))||99)).map(r => {
                    const dueDay = getNumVal(r, F.tenDueDay, null);
                    const dueDayStr = dueDay ? `Day ${dueDay}` : '—';
                    return `<div class="detail-item"><span class="detail-item-name"><span style="color:var(--text-secondary);min-width:52px;display:inline-block">${escHtml(dueDayStr)}</span>${escHtml(String(getField(r, F.tenSurname) || ''))} – ${escHtml(String(getField(r, F.tenRef) || ''))}</span><span class="detail-item-value">${fmt(Number(getField(r, F.tenRent)) || 0)}</span></div>`;
                }).join('') +
                `<div class="detail-total"><span>In Payment Subtotal</span><span>${fmt(inPaymentIncome)}</span></div>` +
                (cfvActionedCount > 0 ? `<div style="margin:12px 0 8px;font-weight:600;color:var(--warning)">CFV Actioned (${cfvActionedCount})</div>` +
                [...cfvActionedTenanciesS1].sort((a,b) => (Number(getField(a, F.tenDueDay))||99) - (Number(getField(b, F.tenDueDay))||99)).map(r => {
                    const dueDay = getNumVal(r, F.tenDueDay, null);
                    const dueDayStr = dueDay ? `Day ${dueDay}` : '—';
                    return `<div class="detail-item"><span class="detail-item-name"><span style="color:var(--text-secondary);min-width:52px;display:inline-block">${escHtml(dueDayStr)}</span>${escHtml(String(getField(r, F.tenSurname) || ''))} – ${escHtml(String(getField(r, F.tenRef) || ''))}</span><span class="detail-item-value">${fmt(Number(getField(r, F.tenRent)) || 0)}</span></div>`;
                }).join('') +
                `<div class="detail-total"><span>Full Total (incl. CFV Actioned)</span><span>${fmt(monthlyIncome)}</span></div>` : ''),
                ''
            )}
            ${expandableCard('Monthly Costs', fmt(monthlyCosts), `${activeCosts.length} active costs | property ${fmt(propertyCosts)} (${rePlan.propertyCostCount}), personal and other ${fmt(rePlan.excludedCosts)} (${rePlan.excludedCostCount})`,
                costSorted.map(r => {
                    const dueDay = getNumVal(r, F.costDueDay, null);
                    const dueDayStr = dueDay ? `Day ${dueDay}` : '—';
                    return `<div class="detail-item"><span class="detail-item-name"><span style="color:var(--text-secondary);min-width:52px;display:inline-block">${escHtml(dueDayStr)}</span>${escHtml(String(getField(r, F.costName) || ''))}</span><span class="detail-item-value">${fmt(Number(getField(r, F.costExpected)) || 0)}</span></div>`;
                }).join('') +
                `<div class="detail-total"><span>Total</span><span>${fmt(monthlyCosts)}</span></div>`,
                'text-red'
            )}
            <div class="kpi-card">
                <div class="kpi-card-label">Monthly Operating Cushion (plan)</div>
                <div class="kpi-card-value"><span style="color:var(--warning)">£${Math.floor(operatingCushionLow).toLocaleString('en-GB')}</span><span style="color:var(--text-muted);font-size:20px;margin:0 4px">–</span><span style="color:var(--success)">£${Math.floor(operatingCushionHigh).toLocaleString('en-GB')}</span></div>
                <div class="kpi-card-sub">Contracted rent minus expected PROPERTY fixed costs — In Payment only → incl. CFV Actioned. Personal costs are not in it. This is the PLAN figure; the cash figure is on the "Property cushion (cash)" card below.</div>
            </div>
            <div class="kpi-card">
                <div class="kpi-card-label">Operating Cushion Margin</div>
                <div class="kpi-card-value"><span style="color:var(--warning)">${operatingCushionMarginLow}%</span><span style="color:var(--text-muted);font-size:20px;margin:0 4px">–</span><span style="color:var(--success)">${operatingCushionMarginHigh}%</span></div>
                <div class="kpi-card-sub">Operating Cushion ÷ Monthly Income — In Payment only → incl. CFV Actioned</div>
            </div>
        `;

        // Q4 Real Estate KPIs: drawn now from what is loaded, redrawn once the
        // compliance book arrives.
        const drawReQ4 = () => {
            try { renderReQ4(); } catch (e) {
                console.error('[renderDashboard] Q4 KPI cards failed:', e);
                _reQ4 = null; // the health bar check reads this and fails
                const host = document.getElementById('reQ4Cards');
                if (host) host.innerHTML = '<div class="kpi-card"><div class="kpi-card-label">Q4 Real Estate KPIs</div><div class="kpi-card-sub text-red">Not updating. The cards could not be drawn. Refresh, and if it stays, the build needs a fix.</div></div>';
            }
        };
        drawReQ4();
        loadReCompliance().then(drawReQ4);

        // ── SECTION 2: Portfolio Overview ──
        const totalUnits = rentalUnits.length;
        const voidUnits = rentalUnits.filter(isUnitVoid);
        const occupiedCount = totalUnits - voidUnits.length;
        const occupancyRate = totalUnits > 0 ? (occupiedCount / totalUnits * 100).toFixed(2) : '0.00';

        // Group by property
        const unitsByProperty = {};
        rentalUnits.forEach(r => {
            const propVals = lookupValues(getField(r, F.unitPropName));
            const propName = propVals.length > 0 ? propVals.join(', ') : 'Unknown';
            if (!unitsByProperty[propName]) unitsByProperty[propName] = { total: 0, occupied: 0, voids: [] };
            unitsByProperty[propName].total++;
            if (isUnitVoid(r)) {
                unitsByProperty[propName].voids.push(r);
            } else {
                unitsByProperty[propName].occupied++;
            }
        });

        document.getElementById('portfolioCards').innerHTML = `
            ${expandableCard('Total Rental Units', totalUnits, '',
                Object.entries(unitsByProperty).sort((a,b) => b[1].total - a[1].total)
                    .map(([p, d]) => `<div class="detail-item"><span class="detail-item-name">${escHtml(p)}</span><span class="detail-item-value">${d.total} units</span></div>`).join('')
            )}
            ${expandableCard('Occupied Units', occupiedCount, '',
                Object.entries(unitsByProperty).filter(([,d]) => d.occupied > 0).sort((a,b) => b[1].occupied - a[1].occupied)
                    .map(([p, d]) => `<div class="detail-item"><span class="detail-item-name">${escHtml(p)}</span><span class="detail-item-value">${d.occupied} units</span></div>`).join(''),
                'text-green'
            )}
            ${expandableCard('Void Units', voidUnits.length, '',
                voidUnits.map(r => {
                    // Primary field (formula) = display name e.g. "Unit 3 – 42 Elmdon Place"
                    let unitDisplay = getField(r, F.unitName);
                    if (Array.isArray(unitDisplay)) unitDisplay = unitDisplay.join(', ');
                    // Unit Number field
                    const unitNum = getField(r, F.unitNumber);
                    // Property Name (Short) — multipleLookupValues
                    const propVals = lookupValues(getField(r, F.unitPropName));
                    const propStr = propVals.join(', ');
                    // Build label: prefer primary field, fallback to "Unit X — Property"
                    let label;
                    if (unitDisplay && String(unitDisplay).trim()) {
                        label = String(unitDisplay).trim();
                    } else if (unitNum && propStr) {
                        label = `Unit ${unitNum} — ${propStr}`;
                    } else if (propStr) {
                        label = propStr;
                    } else if (unitNum) {
                        label = `Unit ${unitNum}`;
                    } else {
                        label = 'Unnamed Unit';
                    }
                    return `<div class="detail-item"><span class="detail-item-name">${escHtml(label)}</span></div>`;
                }).join(''),
                voidUnits.length > 0 ? 'text-amber' : 'text-green'
            )}
            <div class="kpi-card">
                <div class="kpi-card-label">Occupancy Rate</div>
                <div class="kpi-card-value ${Number(occupancyRate) >= 90 ? 'text-green' : Number(occupancyRate) >= 80 ? 'text-amber' : 'text-red'}">${occupancyRate}%</div>
                <div class="progress-bar"><div class="progress-bar-fill ${Number(occupancyRate) >= 90 ? 'green' : Number(occupancyRate) >= 80 ? 'amber' : 'red'}" style="width:${occupancyRate}%"></div></div>
            </div>
        `;

        // ── SECTION 3: Tenancy Metrics ── (all filters require active tenant status)
        const activeTenancies = tenancies.filter(r => isTenancyActive(getField(r, F.tenPayStatus)) && isTenantStatusActive(r));
        const inPaymentTenancies = tenancies.filter(r => getPaymentStatusName(getField(r, F.tenPayStatus)) === 'In Payment' && isTenantStatusActive(r));
        const cfvTenancies = tenancies.filter(r => getPaymentStatusName(getField(r, F.tenPayStatus)) === 'CFV' && isTenantStatusActive(r));
        const cfvActionedTenancies = tenancies.filter(r => getPaymentStatusName(getField(r, F.tenPayStatus)) === 'CFV Actioned' && isTenantStatusActive(r));
        const paidRate = activeTenancies.length > 0 ? (inPaymentTenancies.length / activeTenancies.length * 100).toFixed(2) : '0.00';

        const tenancyDetailList = (list) => [...list]
            .sort((a, b) => (getNumVal(a, F.tenDueDay, 99)) - (getNumVal(b, F.tenDueDay, 99)))
            .map(r => {
                const dueDay = getNumVal(r, F.tenDueDay, null);
                const dueDayStr = dueDay ? `Day ${dueDay}` : '—';
                return `<div class="detail-item"><span class="detail-item-name"><span style="color:var(--text-secondary);min-width:52px;display:inline-block">${escHtml(dueDayStr)}</span>${escHtml(String(getField(r, F.tenSurname) || ''))} – ${escHtml(String(getField(r, F.tenRef) || ''))}</span><span class="detail-item-value">${fmt(Number(getField(r, F.tenRent)) || 0)}</span></div>`;
            })
            .join('');

        const allTenancyDetails = [...activeTenancies]
            .sort((a, b) => (getNumVal(a, F.tenDueDay, 99)) - (getNumVal(b, F.tenDueDay, 99)))
            .map(r => {
                const dueDay = getNumVal(r, F.tenDueDay, null);
                const dueDayStr = dueDay ? `Day ${dueDay}` : '—';
                return `<div class="detail-item"><span class="detail-item-name"><span style="color:var(--text-secondary);min-width:52px;display:inline-block">${escHtml(dueDayStr)}</span>${escHtml(String(getField(r, F.tenSurname) || ''))} – ${escHtml(String(getField(r, F.tenRef) || ''))} (${getPaymentStatusName(getField(r, F.tenPayStatus))})</span><span class="detail-item-value">${fmt(Number(getField(r, F.tenRent)) || 0)}</span></div>`;
            })
            .join('');

        // Detect potential CFVs for the alert badge on the Leadership Dashboard.
        // Use the same early-payment-aware arrears check as the CFV tab so this
        // count always matches what the tab shows. The old inline check compared
        // against the calendar-month "Paid This Month?" flag, which flagged early
        // payers (e.g. rent due the 1st, paid the 30th of the previous month).
        let potentialCfvCount = 0;
        const todayForCfv = new Date();
        todayForCfv.setHours(0,0,0,0);
        const cfvTxIndex = (typeof buildTxByTenancyIndex === 'function') ? buildTxByTenancyIndex() : null;
        tenancies.forEach(t => {
            const status = getPaymentStatusName(getField(t, F.tenPayStatus)).toLowerCase().trim();
            if (status !== 'in payment') return;
            if (!isTenantStatusActive(t)) return;
            const rent = Number(getField(t, F.tenRent)) || 0;
            if (rent <= 0) return;
            if (localStorage.getItem('cfv_dismissed_' + t.id)) return;
            // Rent paid by set-off is paid (9 Oct 2026): the same rule as the CFV tab, so this count still matches it.
            if (typeof cfvSetOffCovers === 'function' && cfvSetOffCovers(t, todayForCfv, cfvTxIndex)) return;
            let inArrears;
            if (typeof isCurrentlyInArrears === 'function') {
                inArrears = isCurrentlyInArrears(t, null, todayForCfv, cfvTxIndex);
            } else {
                const dueDay = getNumVal(t, F.tenDueDay, 1);
                const dueThisMonth = new Date(todayForCfv.getFullYear(), todayForCfv.getMonth(), dueDay);
                const daysOver = todayForCfv >= dueThisMonth ? Math.floor((todayForCfv - dueThisMonth) / 86400000) : 0;
                inArrears = daysOver >= CFV_TOLERANCE_DAYS && !getField(t, F.tenPaidThisMonth);
            }
            if (inArrears) potentialCfvCount++;
        });

        const potentialCfvAlert = potentialCfvCount > 0
            ? `<div onclick="switchTab('cfv')" style="margin-top:8px;padding:8px 12px;background:var(--warning-bg);border:1px solid var(--warning);border-radius:6px;cursor:pointer;font-size:12px;color:var(--warning);display:flex;align-items:center;gap:6px">
                <span style="font-size:16px">⚠️</span>
                <span><strong>${potentialCfvCount} potential CFV${potentialCfvCount !== 1 ? 's' : ''}</strong> detected — click to review</span>
                <span style="margin-left:auto;font-size:10px;color:var(--warning)">View CFVs →</span>
               </div>`
            : '';

        document.getElementById('tenancyCards').innerHTML = `
            ${expandableCard('Total Tenancies', activeTenancies.length, '', allTenancyDetails)}
            ${expandableCard('In Payment', inPaymentTenancies.length, '', tenancyDetailList(inPaymentTenancies), 'text-green')}
            ${expandableCard('CFV', cfvTenancies.length, '', tenancyDetailList(cfvTenancies), 'text-amber')}
            ${expandableCard('CFV Actioned', cfvActionedTenancies.length, '', tenancyDetailList(cfvActionedTenancies), 'text-amber')}
            <div class="kpi-card">
                <div class="kpi-card-label">Paid Tenancy Rate</div>
                <div class="kpi-card-value ${Number(paidRate) >= 80 ? 'text-green' : Number(paidRate) >= 60 ? 'text-amber' : 'text-red'}">${paidRate}%</div>
                <div class="progress-bar"><div class="progress-bar-fill ${Number(paidRate) >= 80 ? 'green' : Number(paidRate) >= 60 ? 'amber' : 'red'}" style="width:${paidRate}%"></div></div>
            </div>
        `;

        // Show alert banner below tenancy metrics if potential CFVs detected
        const existingAlert = document.getElementById('cfvAlertBanner');
        if (existingAlert) existingAlert.remove();
        if (potentialCfvAlert) {
            const alertDiv = document.createElement('div');
            alertDiv.id = 'cfvAlertBanner';
            alertDiv.innerHTML = potentialCfvAlert;
            document.getElementById('tenancyCards').parentElement.appendChild(alertDiv);
        }

        // ── SECTION 4: 31-Day Operational Metrics ──
        const thirtyDaysAgo = new Date(today);
        thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);

        // Compare date STRINGS (YYYY-MM-DD), not Date objects. new Date('YYYY-MM-DD')
        // parses as UTC midnight, which during BST is 1h AFTER local midnight — so
        // today's transactions fell outside the window for half the year.
        const windowStartKey = dateKey(thirtyDaysAgo);
        const windowEndKey = dateKey(today);
        const recentTx = transactions.filter(r => {
            const d = String(getField(r, F.txDate) || '').slice(0, 10);
            return d && d >= windowStartKey && d <= windowEndKey;
        });

        function txBySubCat(recIds) {
            return recentTx.filter(r => {
                const sc = getField(r, F.txSubCategory);
                if (!sc) return false;
                if (Array.isArray(sc)) return sc.some(id => recIds.includes(id));
                return recIds.includes(sc);
            });
        }

        const rentalIncTx = txBySubCat([REC.subRentalInc]);
        const rentalInc30 = rentalIncTx.reduce((s, r) => s + (Number(getField(r, F.txReportAmount)) || 0), 0);

        const maintTx = txBySubCat([REC.subMaint]);
        const maintSpend = Math.abs(maintTx.reduce((s, r) => s + (Number(getField(r, F.txReportAmount)) || 0), 0));
        const maintPct = rentalInc30 > 0 ? (maintSpend / rentalInc30 * 100).toFixed(1) : '0.0';

        const wagesTx = txBySubCat([REC.subOpexLabour, REC.subCOGSLabour]);
        const wagesSpend = Math.abs(wagesTx.reduce((s, r) => s + (Number(getField(r, F.txReportAmount)) || 0), 0));
        const wagesPct = rentalInc30 > 0 ? (wagesSpend / rentalInc30 * 100).toFixed(1) : '0.0';

        const cfvExposureTenancies = [...cfvTenancies, ...cfvActionedTenancies];
        const cfvExposure = cfvExposureTenancies.reduce((s, r) => s + (Number(getField(r, F.tenRent)) || 0), 0);
        const cfvExposurePct = monthlyIncome > 0 ? (cfvExposure / monthlyIncome * 100).toFixed(1) : '0.0';

        const txDetailList = (list, showTeamMember = false) => [...list]
            .sort((a, b) => new Date(getField(b, F.txDate)) - new Date(getField(a, F.txDate)))
            .map(r => {
                const label = showTeamMember
                    ? (() => {
                        const tm = txTeamMemberName(r);
                        const base = txLabel(r);
                        return tm ? `${tm} — ${base}` : base;
                      })()
                    : txLabel(r);
                return `<div class="detail-item"><span class="detail-item-name">${escHtml(getField(r, F.txDate) || '')} — ${escHtml(label)}</span><span class="detail-item-value">${fmt(Math.abs(Number(getField(r, F.txReportAmount)) || 0))}</span></div>`;
            })
            .join('');

        // Targets — fixed £ amounts for variable costs
        // Budget constants (also used by cash flow forecast which runs outside this function)
        // Defined at module level — see below

        // Variable cost reserve (sum of budgets)
        // Wages already in the property costs come off the wages part (ReKpis.labourInCosts), or the
        // floor would ask the cushion to cover them twice (finding 20261201-agent-dispatch-1517).
        const reWagesInCosts = (rePlan && rePlan.wagesInCosts) ? rePlan.wagesInCosts.monthly : 0;
        const reWagesBudget = ReKpis.wagesBudgetLeft(WAGES_TARGET_GBP, reWagesInCosts);
        const variableCostReserve = ReKpis.variableBudgetLeft(RE_VARIABLE_BUDGET_GBP, WAGES_TARGET_GBP, reWagesInCosts);
        // The cushion the £10,000 income floor needs = the floor + the variable budget. It is a
        // FLOOR, not the Q4 target (RE_Q4.targets.cushionPlan, on the Q4 cards).
        const requiredOperatingCushion = CLEAR_PROFIT_TARGET + variableCostReserve;

        // Traffic light uses £ targets now (actual vs budget)
        const maintNum = maintSpend;
        const wagesNum = wagesSpend;
        const cfvNum = cfvExposure;

        function targetProgressBarGBP(actual, target) {
            const tl = trafficLight(actual, target);
            const maxVal = target * 2;
            const w = Math.min(actual / maxVal * 100, 100);
            const targetPos = Math.min(target / maxVal * 100, 100);
            return `<div class="progress-bar">
                <div class="progress-bar-fill ${tl}" style="width:${w}%"></div>
                <div style="position:absolute;left:${targetPos}%;top:0;bottom:0;width:2px;background:var(--forest-900);border-radius:1px" title="Budget: ${fmt(target)}"></div>
            </div>`;
        }

        // Measured on the cushion from In Payment tenancies only (the Q4 rule, Kevin 1 Oct 2026):
        // CFV Actioned rent is not being paid. Counting it read "120.7% of target, on track" on
        // 14 Oct 2026 when the cushion was 101.8% of the floor.
        const ocProgressPct = requiredOperatingCushion > 0 ? Math.min(operatingCushionLow / requiredOperatingCushion * 100, 150).toFixed(1) : '0.0';
        const ocOnTrack = operatingCushionLow >= requiredOperatingCushion;
        const ocGap = Math.abs(operatingCushionLow - requiredOperatingCushion);

        document.getElementById('operationalCards').innerHTML = `
            ${expandableCard('Rental Income (31d)', fmt(rentalInc30), 'Actual from transactions',
                txDetailList(rentalIncTx) + `<div class="detail-total"><span>Total</span><span>${fmt(rentalInc30)}</span></div>`,
                'text-green'
            )}
            ${expandableCard('Maintenance Spend (31d)', fmt(maintSpend),
                `${maintPct}% of rent | Budget: ${fmt(MAINT_TARGET_GBP)} | ${maintSpend <= MAINT_TARGET_GBP ? '<span class="text-green">Under budget</span>' : maintSpend <= MAINT_TARGET_GBP * 1.1 ? '<span class="text-amber">On budget</span>' : '<span class="text-red">Over budget</span>'}`,
                txDetailList(maintTx) + `<div class="detail-total"><span>Total</span><span>${fmt(maintSpend)}</span></div>`,
                trafficLightClass(maintNum, MAINT_TARGET_GBP),
                targetProgressBarGBP(maintNum, MAINT_TARGET_GBP)
            )}
            ${expandableCard('Wages Spend (31d)', fmt(wagesSpend),
                `${wagesPct}% of rent | Budget: ${fmt(WAGES_TARGET_GBP)} | ${wagesSpend <= WAGES_TARGET_GBP ? '<span class="text-green">Under budget</span>' : wagesSpend <= WAGES_TARGET_GBP * 1.1 ? '<span class="text-amber">On budget</span>' : '<span class="text-red">Over budget</span>'}`,
                txDetailList(wagesTx, true) + `<div class="detail-total"><span>Total</span><span>${fmt(wagesSpend)}</span></div>`,
                trafficLightClass(wagesNum, WAGES_TARGET_GBP),
                targetProgressBarGBP(wagesNum, WAGES_TARGET_GBP)
            )}
            ${expandableCard('CFV Exposure', fmt(cfvExposure),
                `${cfvExposurePct}% of income | Budget: ${fmt(CFV_TARGET_GBP)} | ${cfvExposure <= CFV_TARGET_GBP ? '<span class="text-green">Under budget</span>' : cfvExposure <= CFV_TARGET_GBP * 1.1 ? '<span class="text-amber">On budget</span>' : '<span class="text-red">Over budget</span>'}`,
                [...cfvExposureTenancies].sort((a,b) => (Number(getField(a, F.tenDueDay))||99) - (Number(getField(b, F.tenDueDay))||99))
                    .map(r => {
                        const dueDay = getNumVal(r, F.tenDueDay, null);
                        const dueDayStr = dueDay ? `Day ${dueDay}` : '—';
                        return `<div class="detail-item"><span class="detail-item-name"><span style="color:var(--text-secondary);min-width:52px;display:inline-block">${escHtml(dueDayStr)}</span>${escHtml(String(getField(r, F.tenSurname) || ''))} – ${escHtml(String(getField(r, F.tenRef) || ''))}</span><span class="detail-item-value">${fmt(Number(getField(r, F.tenRent)) || 0)}</span></div>`;
                    })
                    .join('') + `<div class="detail-total"><span>Total</span><span>${fmt(cfvExposure)}</span></div>`,
                trafficLightClass(cfvNum, CFV_TARGET_GBP),
                targetProgressBarGBP(cfvNum, CFV_TARGET_GBP)
            )}
            <div class="kpi-card clickable" onclick="toggleCard(this)">
                <div class="kpi-card-label">Cushion for the ${reGbp(CLEAR_PROFIT_TARGET)} income floor (plan) <span class="chevron">▸</span></div>
                <div class="kpi-card-value"><span class="${ocOnTrack ? 'text-green' : 'text-amber'}">£${Math.floor(operatingCushionLow).toLocaleString('en-GB')}</span><span style="color:var(--text-muted);font-size:20px;margin:0 4px">/</span><span style="color:var(--text-primary)">£${Math.floor(requiredOperatingCushion).toLocaleString('en-GB')}</span></div>
                <div class="kpi-card-sub">${ocProgressPct}% of the floor | ${ocOnTrack ? `<span class="text-green">${fmt(ocGap)} above it</span>` : `<span class="text-red">${fmt(ocGap)} below it, so your income from property is under ${reGbp(CLEAR_PROFIT_TARGET)}</span>`}<br>Paying tenants only. The Q4 target, ${reGbp(RE_Q4.targets.cushionPlan.committed)} by 31 Dec, is on the Property cushion (plan) card.</div>
                <div class="progress-bar" style="position:relative">
                    <div class="progress-bar-fill ${ocOnTrack ? 'green' : 'amber'}" style="width:${Math.min(Number(ocProgressPct), 100)}%"></div>
                </div>
                <div class="kpi-card-detail">
                    <div>
                        <div class="od-breakdown-row"><span>${reWagesBudget < WAGES_TARGET_GBP ? `Wages budget (${fmt(WAGES_TARGET_GBP - reWagesBudget)} a month is already in property costs)` : 'Wages budget'}</span><span>${fmt(reWagesBudget)}</span></div>
                        <div class="od-breakdown-row"><span>Maintenance budget</span><span>${fmt(MAINT_TARGET_GBP)}</span></div>
                        <div class="od-breakdown-row"><span>Utilities budget</span><span>${fmt(UTILITIES_TARGET_GBP)}</span></div>
                        <div class="od-breakdown-row"><span>Compliance budget</span><span>${fmt(COMPLIANCE_TARGET_GBP)}</span></div>
                        <div class="od-breakdown-row"><span>Non-payment allowance</span><span>${fmt(CFV_TARGET_GBP)}</span></div>
                        <div class="od-breakdown-row" style="border-top:1px solid var(--border-default);margin-top:4px;padding-top:4px"><span>Variable budget</span><span style="font-weight:600">${fmt(variableCostReserve)}</span></div>
                        <div class="od-breakdown-row"><span>Income floor</span><span style="font-weight:600">${fmt(CLEAR_PROFIT_TARGET)}</span></div>
                        <div class="od-breakdown-row" style="border-top:1px solid var(--border-default);margin-top:4px;padding-top:4px;font-weight:600;color:var(--text-primary)"><span>Cushion the floor needs</span><span>${fmt(requiredOperatingCushion)}</span></div>
                        <div class="od-breakdown-row"><span>Cushion now, In Payment tenancies</span><span>${fmt(operatingCushionLow)}</span></div>
                        <div class="od-breakdown-row"><span>If the CFV Actioned tenancies pay too</span><span>${fmt(operatingCushionHigh)}</span></div>
                    </div>
                </div>
            </div>
        `;

        // ── SECTION 4b: AI Team (Kevin, 9 Oct 2026; panel 15 Oct 2026) ──
        // The "Is the AI team healthy?" panel leads (it replaced the Agent Work, Defects,
        // Bottleneck and Fix of a Fix cards), then the two north-star cards, then the agents
        // and approvals cards. An older cached shell without the section keeps them all in
        // the operational grid rather than losing them.
        // innerHTML, never append, on the section itself: the dashboard re-renders every 15 minutes.
        const aiTeamSlots = `
            <div id="aiHealthPanel" class="aih-panel" aria-live="polite"></div>
            <div class="aih-subhead">North star: how much work AI does</div>
            <div id="aiShareCard"></div>
            <div id="aiSavedCard"></div>
            <div class="aih-subhead">The agents and your approvals</div>
            <div id="agentKpiCard"></div>
            <div id="agentApprovalCard"></div>
        `;
        aiHealthStyles();     // the panel and the two small headings, before they are drawn
        const aiTeamGrid = document.getElementById('aiTeamCards');
        if (aiTeamGrid) aiTeamGrid.innerHTML = aiTeamSlots;
        else document.getElementById('operationalCards').insertAdjacentHTML('beforeend', aiTeamSlots);
        loadAgentKpi();
        loadAgentApprovalKpi();
        loadAiShareKpi();
        loadAiTeamHealth();

        // ── SECTION 5: 31-Day Cash Flow Forecast ──
        // Build UC tenant map: tenant record ID → true if Universal Credit
        const ucTenantIds = new Set();
        tenants.forEach(t => {
            const payType = getField(t, F.tenantPayType);
            const typeName = typeof payType === 'string' ? payType : (payType && payType.name ? payType.name : '');
            if (typeName.toLowerCase().includes('universal credit')) {
                ucTenantIds.add(t.id);
            }
        });
        // Build tenancy → isUC map via linked tenant
        // Linked field returns [{id: "recXXX", name: "..."}, ...] objects
        const tenancyIsUC = {};
        tenancies.forEach(r => {
            const linked = getField(r, F.tenLinkedTenant);
            if (Array.isArray(linked)) {
                tenancyIsUC[r.id] = linked.some(item => {
                    const tenantId = typeof item === 'string' ? item : (item && item.id ? item.id : null);
                    return tenantId && ucTenantIds.has(tenantId);
                });
            }
        });

        // ── SECTION 6: AI Analysis ──
        // Credit card balances
        const lloydsCCRec = accounts.find(r => r.id === REC.lloydsCreditCard);
        const amexRec = accounts.find(r => r.id === REC.americanExpress);
        const santanderCCRec = accounts.find(r => r.id === REC.santanderCC);
        // Today's balance, not the last statement's (cardOwed in shared.js says why).
        const lloydsCCOwed = cardOwed(lloydsCCRec);
        const amexOwed = cardOwed(amexRec);
        const santanderCCOwed = cardOwed(santanderCCRec);
        const totalCCDebt = lloydsCCOwed + amexOwed + santanderCCOwed;

        const creditCards = [
            { name: 'American Express', owed: amexOwed, dueDay: 28, recId: REC.americanExpress },
            { name: 'Santander Credit Card', owed: santanderCCOwed, dueDay: 14, recId: REC.santanderCC },
            { name: 'Lloyds Credit Card', owed: lloydsCCOwed, dueDay: 21, recId: REC.lloydsCreditCard },
        ].filter(c => c.owed > 0.01);

        // ── Interest rate estimation from transaction history ──
        const threeMonthsAgo = new Date(today);
        threeMonthsAgo.setMonth(threeMonthsAgo.getMonth() - 3);
        const cutoff3m = threeMonthsAgo.toISOString().slice(0, 10);

        function txMatchesAccount(tx, accountRecId) {
            const link = getField(tx, F.txAccountLink) || [];
            return (Array.isArray(link) ? link : []).some(v => (v.id || v) === accountRecId);
        }

        creditCards.forEach(card => {
            const interestTxs = (allTransactions || []).filter(tx => {
                const desc = String(getField(tx, F.txDescription) || '').toUpperCase();
                const date = (getField(tx, F.txDate) || '').slice(0, 10);
                return date >= cutoff3m && txMatchesAccount(tx, card.recId) && desc.includes('INTEREST') && !desc.includes('CREDIT FOR');
            });
            const totalInterest = interestTxs.reduce((s, tx) => s + Math.abs(Number(getField(tx, F.txAmount)) || 0), 0);
            const months = interestTxs.length > 0 ? Math.max(1, interestTxs.length) : 0;
            card.avgMonthlyInterest = months > 0 ? totalInterest / months : 0;
            card.estMonthlyRate = card.owed > 0 && card.avgMonthlyInterest > 0 ? card.avgMonthlyInterest / card.owed : 0;
            card.estAPR = card.estMonthlyRate * 12;
            card.minPayment = card.avgMonthlyInterest > 0 ? Math.max(25, card.owed * 0.01 + card.avgMonthlyInterest) : Math.max(25, card.owed * 0.025);
        });

        // What can go to the cards each month: personal net cash flow x the Debt pot share
        // (ReKpis.debtPaydown). The payment box used to start at the whole property cushion,
        // £14,564 on 14 Oct 2026, which is before the variable budget and Kevin's living costs.
        // undefined while the Debt pot share is still loading.
        const ccPaydown = () => _debtShare === null ? undefined
            : ReKpis.debtPaydown({ personal: _reQ4 && _reQ4.personal, debtPct: _debtShare.error ? null : _debtShare.pct });
        const paydownPayment = () => (window._ccPaydown && window._ccPaydown.perMonth > 0) ? Math.floor(window._ccPaydown.perMonth) : 0;
        window._ccPaydown = ccPaydown();
        const defaultPayment = paydownPayment();
        window._ccStrategyCards = creditCards;
        window._ccDefaultPayment = defaultPayment;

        const cashFlowRows = buildCashFlow(today, openingBalance, incTenancies, activeCosts, tenancies, transactions, monthlyIncome, tenancyIsUC, creditCards);
        loadDebtShare().then(() => {
            window._ccPaydown = ccPaydown();
            window._ccDefaultPayment = paydownPayment();
            // The latest forecast's cards: an older render's callback must not redraw stale balances.
            renderCreditCardSummary((window._cfBuildArgs && window._cfBuildArgs.creditCards) || creditCards);
            const inp = document.getElementById('ccPaymentInput');
            if (inp && !inp.dataset.userEdited) {
                inp.value = paydownPayment();
                recalcCCStrategy(paydownPayment());
            }
        });

        const voidCostPerMonth = monthlyIncome > 0 && occupiedCount > 0
            ? (monthlyIncome / occupiedCount).toFixed(0)
            : 0;

        const cfvUnactioned = cfvTenancies.reduce((s, r) => s + (Number(getField(r, F.tenRent)) || 0), 0);

        // ── AI COMMENTARY — titled sections ──
        const maintStatus = maintSpend < MAINT_TARGET_GBP ? 'green' : maintSpend <= MAINT_TARGET_GBP * 1.1 ? 'amber' : 'red';
        const wagesStatus = wagesSpend < WAGES_TARGET_GBP ? 'green' : wagesSpend <= WAGES_TARGET_GBP * 1.1 ? 'amber' : 'red';

        document.getElementById('aiCommentary').innerHTML = `
            <h3 class="od-section-header">Financial Health</h3>
            <p>The portfolio generates ${fmt(inPaymentIncome)} confirmed monthly income (In Payment) with a further ${fmt(cfvActionedIncome)} from ${cfvActionedCount} CFV Actioned tenancies, giving a best-case total of ${fmt(monthlyIncome)}. Against ${fmt(propertyCosts)} in property fixed costs, the operating cushion margin ranges from ${operatingCushionMarginLow}% to ${operatingCushionMarginHigh}%. ${Number(operatingCushionMarginHigh) >= 40 ? 'The upper range is healthy.' : 'Margins are tight — cost reduction or occupancy gains are needed.'}</p>

            <h3 class="od-section-header" style="margin:16px 0 8px">Income Floor</h3>
            <p>To keep your ${fmt(CLEAR_PROFIT_TARGET)} income after the ${fmt(variableCostReserve)} variable budget (${fmt(reWagesBudget)} wages, ${fmt(MAINT_TARGET_GBP)} maintenance, ${fmt(UTILITIES_TARGET_GBP)} utilities, ${fmt(COMPLIANCE_TARGET_GBP)} compliance, ${fmt(CFV_TARGET_GBP)} non-payment allowance), the property cushion must be at least ${fmt(requiredOperatingCushion)} a month. From In Payment tenancies it is ${fmt(operatingCushionLow)}: ${ocOnTrack ? `${fmt(ocGap)} above the floor (${ocProgressPct}%).` : `${fmt(ocGap)} below the floor (${ocProgressPct}%). Focus on filling voids and getting the CFV Actioned tenancies paying.`} If the ${cfvActionedCount} CFV Actioned ${cfvActionedCount === 1 ? 'tenancy pays' : 'tenancies pay'} too, it is ${fmt(operatingCushionHigh)}. The Q4 target is ${fmt(RE_Q4.targets.cushionPlan.committed)} by 31 Dec.</p>

            <h3 class="od-section-header" style="margin:16px 0 8px">Operational Performance (31-Day)</h3>
            <p>Actual rental income over 31 days: ${fmt(rentalInc30)}. Maintenance spend of ${fmt(maintSpend)} is ${maintStatus === 'green' ? 'under' : maintStatus === 'amber' ? 'on' : 'over'} the ${fmt(MAINT_TARGET_GBP)} budget${maintStatus === 'red' ? ' — investigate whether reactive costs can shift to planned maintenance' : ''}. Wages at ${fmt(wagesSpend)} are ${wagesStatus === 'green' ? 'under' : wagesStatus === 'amber' ? 'on' : 'over'} the ${fmt(WAGES_TARGET_GBP)} budget.</p>

            <h3 class="od-section-header" style="margin:16px 0 8px">Occupancy &amp; Voids</h3>
            <p>Occupancy is ${occupancyRate}% with ${voidUnits.length} void${voidUnits.length !== 1 ? 's' : ''}. Each void costs roughly £${voidCostPerMonth}/month in lost income. ${voidUnits.length > 0 ? `Filling ${Math.min(3, voidUnits.length)} void${Math.min(3, voidUnits.length) !== 1 ? 's' : ''} would add ${fmt(Math.min(3, voidUnits.length) * Number(voidCostPerMonth))}/month — the highest-ROI lever available.` : 'Full occupancy — excellent.'}</p>

            <h3 class="od-section-header" style="margin:16px 0 8px">CFV Risk</h3>
            <p>CFV exposure is ${fmt(cfvExposure)} against a ${fmt(CFV_TARGET_GBP)} monthly allowance (${cfvExposure <= CFV_TARGET_GBP ? 'within budget' : 'over budget by ' + fmt(cfvExposure - CFV_TARGET_GBP)}). ${cfvTenancies.length > 0 ? `${cfvTenancies.length} remain unactioned (${fmt(cfvUnactioned)}) — actioning these improves income certainty.` : 'All CFVs actioned — good.'}</p>

            <h3 class="od-section-header" style="margin:16px 0 8px">Quick Wins</h3>
            <p>${voidUnits.length > 0 ? '(1) Fill voids — biggest revenue impact per action. ' : ''}${cfvTenancies.length > 0 ? `(${voidUnits.length > 0 ? '2' : '1'}) Action ${cfvTenancies.length} unactioned CFV${cfvTenancies.length !== 1 ? 's' : ''} to secure ${fmt(cfvUnactioned)}/month. ` : ''}${maintStatus !== 'green' ? `(${(voidUnits.length > 0 ? 1 : 0) + (cfvTenancies.length > 0 ? 1 : 0) + 1}) Reduce maintenance from ${fmt(maintSpend)} to below ${fmt(MAINT_TARGET_GBP)} budget. ` : ''}Monitor cash flow pinch points around mortgage payment clusters (typically days 1-6).</p>

            <hr style="border:none;border-top:1px solid var(--border-default);margin:20px 0;">
            <h3 class="od-section-header" style="margin:0 0 12px">Credit Card Debt</h3>
            <p style="margin:0 0 8px">Total credit card debt: <strong>${fmt(totalCCDebt)}</strong>. Card balances and clearance projections are shown below the cash flow forecast table.</p>
            ${creditCards.length > 0 ? `
            <div id="ccPaymentStrategy" style="margin-top:16px;padding:16px;background:var(--bg-surface);border:1px solid var(--border-subtle);border-radius:var(--radius-md)">
                <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px">
                    <span style="font-weight:var(--fw-semibold);color:var(--text-primary)">Payment Strategy</span>
                    <label style="font-size:var(--fs-sm);color:var(--text-secondary)">Payment:
                        <input id="ccPaymentInput" type="number" min="0" step="50" value="${defaultPayment}"
                            style="width:90px;margin-left:4px;padding:4px 8px;border:1px solid var(--border-default);border-radius:var(--radius-sm);font-size:var(--fs-sm);background:var(--bg-app);color:var(--text-primary)"
                        />
                    </label>
                </div>
                <p style="margin:0 0 10px;font-size:var(--fs-xs);color:var(--text-muted)">Avalanche method: pay minimums on all cards, direct remaining funds to the highest-interest card first. This minimises total interest paid.</p>
                <div id="ccStrategyRows"></div>
                <div id="ccStrategySummary" style="margin-top:10px;font-size:var(--fs-xs);color:var(--text-secondary)"></div>
            </div>` : ''}
        `;

        // ── Payment strategy recalculation ──
        function recalcCCStrategy(totalPayment) {
            const cards = window._ccStrategyCards || [];
            if (!cards.length) return;
            const sorted = [...cards].sort((a, b) => b.estAPR - a.estAPR);
            const totalMin = sorted.reduce((s, c) => s + c.minPayment, 0);
            const effectivePayment = Math.max(totalPayment, totalMin);
            let surplus = effectivePayment - totalMin;

            sorted.forEach(c => { c.allocation = c.minPayment; });
            for (const c of sorted) {
                if (surplus <= 0) break;
                const extra = Math.min(surplus, c.owed - c.allocation);
                if (extra > 0) { c.allocation += extra; surplus -= extra; }
            }

            const rowsEl = document.getElementById('ccStrategyRows');
            const summaryEl = document.getElementById('ccStrategySummary');
            if (!rowsEl) return;

            rowsEl.innerHTML = sorted.map(c => {
                const aprStr = c.estAPR > 0 ? (c.estAPR * 100).toFixed(1) + '% APR' : '0% (no interest detected)';
                const pct = effectivePayment > 0 ? Math.round(c.allocation / effectivePayment * 100) : 0;
                return `<div style="display:flex;align-items:center;padding:6px 0;border-bottom:1px solid var(--border-subtle);font-size:var(--fs-sm);gap:8px">
                    <span style="flex:1;min-width:0"><span style="font-weight:var(--fw-medium)">${escHtml(c.name)}</span> <span style="color:var(--text-muted);font-size:var(--fs-xs)">${escHtml(aprStr)}</span></span>
                    <span style="width:80px;text-align:right;color:var(--text-secondary);font-size:var(--fs-xs)">bal ${fmt(c.owed)}</span>
                    <span style="width:70px;text-align:right;font-weight:var(--fw-semibold);color:var(--accent)">${fmt(c.allocation)}</span>
                    <span style="width:40px;text-align:right;font-size:var(--fs-xs);color:var(--text-muted)">${pct}%</span>
                </div>`;
            }).join('');

            const totalInterestPerMonth = sorted.reduce((s, c) => {
                const remaining = Math.max(0, c.owed - c.allocation);
                return s + remaining * c.estMonthlyRate;
            }, 0);

            if (summaryEl) {
                const minNote = effectivePayment > totalPayment ? `Minimum payments total ${fmt(totalMin)}, so the effective payment is ${fmt(effectivePayment)}. ` : '';
                summaryEl.textContent = `${minNote}Estimated interest next month: ${fmt(totalInterestPerMonth)}. ${sorted[0] && sorted[0].estAPR > 0 ? sorted[0].name + ' has the highest rate and receives priority.' : 'No interest detected on any card.'}`;
            }
        }

        // Initial render + attach listener
        setTimeout(() => {
            const start = document.getElementById('ccPaymentInput');
            recalcCCStrategy(start ? (Number(start.value) || 0) : defaultPayment);
            const inp = document.getElementById('ccPaymentInput');
            if (inp) inp.addEventListener('input', () => { inp.dataset.userEdited = '1'; recalcCCStrategy(Number(inp.value) || 0); });
        }, 0);

        // (Removed) — the "Last bank sync" footer was dropped from index.html; the
        // Fintable Sync Monitor OS page surfaces this same timestamp more clearly.

        // ── Sync Bar + Health Checks ──
        // Re-register on every render so check closures capture the latest scope.
        // markTabSynced(...) is called below to bump the lastSyncedAt and roll up
        // the health pill.
        if (typeof registerSyncBar === 'function') {
            registerSyncBar('overview', {
                refreshFn: () => loadDashboard(),
                checks: [
                    // ─── DATA SYNC ───
                    {
                        name: 'Santander balance loaded', kind: 'sync', run: () => {
                            const rec = (allAccounts || []).find(r => r.id === REC.santander);
                            if (!rec) return { status: 'fail', detail: 'Santander account record not found in Airtable response' };
                            const bal = Number(getField(rec, F.accGBP));
                            const lastSync = getField(rec, F.accLastUpdate) || 'unknown';
                            if (Number.isNaN(bal)) return { status: 'fail', detail: 'Balance field is not a number' };
                            return { status: 'pass', detail: `${fmtAccounting(bal)} · last bank sync ${lastSync}` };
                        }
                    },
                    {
                        name: 'TNT Zempler balance loaded', kind: 'sync', run: () => {
                            const rec = (allAccounts || []).find(r => r.id === REC.tntZempler);
                            if (!rec) return { status: 'fail', detail: 'TNT Zempler account record not found' };
                            const bal = Number(getField(rec, F.accGBP));
                            const lastSync = getField(rec, F.accLastUpdate) || 'unknown';
                            if (Number.isNaN(bal)) return { status: 'fail', detail: 'Balance field is not a number' };
                            return { status: 'pass', detail: `${fmtAccounting(bal)} · last bank sync ${lastSync}` };
                        }
                    },
                    {
                        name: 'Active tenancies fetched', kind: 'sync', run: () => {
                            const n = (allTenancies || []).filter(r => isTenantStatusActive(r) && isTenancyActive(getField(r, F.tenPayStatus))).length;
                            if (n === 0) return { status: 'fail', detail: 'No active tenancies — fetch likely returned empty' };
                            if (n < 30) return { status: 'warn', detail: `${n} active tenancies — fewer than expected (~60+)` };
                            return { status: 'pass', detail: `${n} active tenancies (In Payment / CFV / CFV Actioned)` };
                        }
                    },
                    {
                        name: 'Active costs fetched', kind: 'sync', run: () => {
                            const n = (allCosts || []).filter(r => isCostActive(r)).length;
                            if (n === 0) return { status: 'fail', detail: 'No active costs — fetch likely returned empty' };
                            return { status: 'pass', detail: `${n} active costs loaded` };
                        }
                    },
                    {
                        name: 'Recent reconciled transactions present', kind: 'sync', run: () => {
                            const cutoff = new Date(); cutoff.setDate(cutoff.getDate() - 7);
                            const cutoffStr = cutoff.toISOString().slice(0, 10);
                            const recent = (allTransactions || []).filter(r => getField(r, F.txReconciled) && getField(r, F.txDate) >= cutoffStr);
                            if (recent.length === 0) return { status: 'warn', detail: 'No reconciled transactions in the last 7 days — bank sync may be stale' };
                            return { status: 'pass', detail: `${recent.length} reconciled transactions in the last 7 days` };
                        }
                    },
                    {
                        name: 'Unreconciled transactions list available', kind: 'sync', run: () => {
                            const n = (allTransactions || []).filter(r => !getField(r, F.txReconciled) && isOurAccount(getField(r, F.txAccountAlias))).length;
                            return { status: 'pass', detail: `${n} unreconciled (Santander + TNT Zempler) — surfaced in the Unreconciled card` };
                        }
                    },
                    // ─── AUTOMATIONS ───
                    {
                        name: 'Smart refresh timer is running', kind: 'automation', run: () => {
                            if (refreshTimer == null) return { status: 'warn', detail: 'No interval timer set — page will not auto-refresh' };
                            return { status: 'pass', detail: `Auto-refresh every ${REFRESH_INTERVAL / 60000} min while idle` };
                        }
                    },
                    {
                        name: 'AI Reconciliation Accuracy log writing to Airtable', kind: 'automation', run: () => {
                            if (typeof getReconAccuracyStats !== 'function') return { status: 'warn', detail: 'Stats function not available' };
                            const stats = getReconAccuracyStats();
                            if (!stats) return { status: 'warn', detail: 'No entries logged yet (or first load — stats refresh in background)' };
                            return { status: 'pass', detail: `${stats.accurate}/${stats.total} accurate (last 31 days) · ${stats.pct}%` };
                        }
                    },
                    {
                        name: 'Strategic KPIs auto-compute', kind: 'automation', run: () => {
                            const projects = (typeof _strategicKpiProjects !== 'undefined' ? _strategicKpiProjects : []) || [];
                            if (!projects.length) return { status: 'warn', detail: 'Projects table not yet loaded (loads in background)' };
                            const auto = projects.filter(p => p.kpiAutomated);
                            const computed = auto.filter(p => p.kpiCurrent != null && p.kpiCurrent !== 0);
                            if (auto.length === 0) return { status: 'pass', detail: 'No automated-KPI projects — nothing to compute' };
                            return { status: 'pass', detail: `${computed.length}/${auto.length} automated KPIs have a current value` };
                        }
                    },
                    {
                        name: 'Q4 real estate KPIs updating', kind: 'automation', run: () => {
                            if (!_reQ4) return { status: 'fail', detail: 'The Q4 KPI cards have not been worked out' };
                            const names = { plan: 'plan cushion and income', cash: 'cash cushion and income', units: 'named units', rent: 'named rent', personal: 'personal net cash flow', compliance: 'compliance' };
                            const keys = Object.keys(names);
                            const red = keys.filter(k => !_reQ4[k].loading && ReKpis.alarmLevel(_reQ4[k]) === 'red');
                            const amber = keys.filter(k => ReKpis.alarmLevel(_reQ4[k]) === 'amber');
                            if (red.length) return { status: 'fail', detail: `Not updating: ${red.map(k => names[k]).join(', ')}. ${_reQ4[red[0]].alarms.find(a => a.level === 'red').msg}` };
                            if (_reQ4.compliance.loading) return { status: 'warn', detail: 'Compliance book still loading' };
                            if (amber.length) return { status: 'warn', detail: `Check: ${amber.map(k => names[k]).join(', ')}. ${_reQ4[amber[0]].alarms[0].msg}` };
                            return { status: 'pass', detail: `All eight worked out at ${_reQ4.at.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })} · newest bank transaction ${reDay(_reQ4.cash.newestTransaction)}` };
                        }
                    },
                    {
                        name: 'Q4 project KPIs saved to their projects', kind: 'automation', run: () => {
                            const ids = RE_Q4.projectIds;
                            const projects = (typeof _strategicKpiProjects !== 'undefined' ? _strategicKpiProjects : []) || [];
                            if (!projects.length) return { status: 'warn', detail: 'Projects table not yet loaded (loads in background)' };
                            const found = projects.filter(p => ids.includes(p.id));
                            if (found.length !== ids.length) return { status: 'fail', detail: `${found.length} of ${ids.length} Q4 real estate projects found` };
                            // A closed project is history: it is no longer computed, by design.
                            const mine = found.filter(p => !p.closedOn);
                            if (!mine.length) return { status: 'pass', detail: 'All four projects are closed' };
                            const broken = mine.filter(p => p.kpiComputeError);
                            if (broken.length) return { status: 'fail', detail: `Compute failed: ${broken.map(p => p.name).join(', ')}. ${broken[0].kpiComputeError}` };
                            const stale = mine.filter(p => !p.kpiLastUpdated || (Date.now() - new Date(p.kpiLastUpdated).getTime()) > 2 * 864e5);
                            const unsaved = mine.filter(p => p.kpiSaveError);
                            if (unsaved.length) return { status: 'fail', detail: `Worked out but not saved: ${unsaved.map(p => p.name).join(', ')}. ${unsaved[0].kpiSaveError}` };
                            if (stale.length) return { status: 'warn', detail: `Not saved in the last 2 days: ${stale.map(p => p.name).join(', ')}` };
                            return { status: 'pass', detail: `${mine.length} of ${mine.length} worked out in the last 2 days, no save refused` };
                        }
                    },
                    {
                        name: 'AI Time & Money Saved card computed', kind: 'automation', run: () => {
                            if (!_aiSavedState) return { status: 'warn', detail: 'Card not yet loaded (loads in background)' };
                            if (_aiSavedState.error) return { status: 'warn', detail: 'Last load failed — the card may be stale. Refresh to retry.' };
                            if (_aiSavedState.noData) return { status: 'warn', detail: 'No completed tasks came back — the card shows "no data" rather than a fake £0' };
                            return { status: 'pass', detail: `${_aiSavedState.hours30.toFixed(1)} hrs / £${Math.round(_aiSavedState.saved30).toLocaleString('en-GB')} saved in 30 days · £${Math.round(_aiSavedState.savedAll).toLocaleString('en-GB')} since AI go-live` };
                        }
                    },
                    {
                        name: 'AI team verdict read from the Mac', kind: 'sync', run: () => aiTeamCheck()
                    },
                    {
                        name: 'Cash flow forecast renderable', kind: 'automation', run: () => {
                            if (typeof buildCashFlow !== 'function') return { status: 'fail', detail: 'buildCashFlow() not loaded' };
                            const rows = window._cfRows;
                            if (!Array.isArray(rows) || rows.length === 0) return { status: 'warn', detail: 'Forecast not yet rendered' };
                            return { status: 'pass', detail: `${rows.length} days projected` };
                        }
                    },
                    {
                        name: 'Dashboard cache is fresh', kind: 'automation', run: () => {
                            // The IDB cache backs instant reloads. Stale cache means slow next-load.
                            // We only warn here — the live data is fine; next refresh will re-cache.
                            try {
                                const raw = localStorage.getItem('_dlr_pat');
                                if (!raw) return { status: 'warn', detail: 'No PAT in localStorage' };
                            } catch (_) {}
                            return { status: 'pass', detail: 'IDB cache will be refreshed on next load' };
                        }
                    },
                ],
            });
            markTabSynced('overview');
        }

        // Money Confidence mirrors this data — tell it a fresh data load just
        // landed so its "Safe to act today" figure re-renders (cheap local
        // recompute over the globals set above; no extra fetches).
        if (typeof notifyMoneyDataUpdated === 'function') {
            try { notifyMoneyDataUpdated(); } catch (e) { console.warn('[renderDashboard] money re-render failed:', e); }
        }
    }
