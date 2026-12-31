// Kevin hears about every new bill the day it lands, a split payment is one
// payment, and Roy's asks are matched to the lump that paid them (Kevin,
// 30 Nov 2026, approved build recBrrXo4Q8GmyEJH).
//
//   1. A NEW BILL WITH NO DOOR. A gas invoice was read off a portal and written
//      inside a certificate task. No payment card, so no row, so nobody told Kevin
//      for six days. The daily job now names every new row, every approved card
//      held for its Friday, and any task naming an invoice amount no row holds.
//   2. ONE PAYMENT, TWO HALVES. A £225 bill paid in one transfer was split for the
//      books into 112.50 and 112.50, so the bill matched neither and stayed owed.
//   3. LUMPED ASKS. Kevin pays several of Roy's asks in one Joelin transfer.
//
// Drives the real functions in scripts/payment-run.py. PAYMENT_RUN_PY points the
// cases at another copy for a back-test. Invented bills only: the repo is public.
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PY = process.env.PAYMENT_RUN_PY || join(ROOT, 'scripts', 'payment-run.py');
const read = (p) => readFileSync(join(ROOT, p), 'utf8');

const HARNESS = String.raw`
import importlib.util, json, sys
from datetime import datetime, timedelta
spec = importlib.util.spec_from_file_location("pr", sys.argv[1])
pr = importlib.util.module_from_spec(spec)
spec.loader.exec_module(pr)
out = {}
def case(fn):
    try:
        out[fn.__name__] = {"ok": True, "value": fn()}
    except (Exception, SystemExit) as exc:
        out[fn.__name__] = {"ok": False, "error": "%s: %s" % (type(exc).__name__, exc)}
    return fn

NOW = datetime(2026, 12, 1, 6, 30, tzinfo=pr.LONDON)
def bill(i, day, amount, payee, created="2026-11-01T09:00:00.000Z", **extra):
    return {"id": i, "createdTime": created,
            "fields": dict({"Status": "Unpaid", "Amount": amount, "Email Date": day, "Payee": payee}, **extra)}
def tx(i, day, gbp, name, part=None):
    f = {"**Date": day, "**GBP": gbp, "*Name": name, "Account Alias (from **Account)": ["TNT Mgt Zempler"]}
    if part is not None:
        f["Split Override Amount"] = part
    return {"id": i, "fields": f}
def pairs(plan):
    return [[r["id"], t["id"]] for r, t in plan]

PARENT = tx("txP", "2026-11-24", -225, "Oakbright Clean Ltd 5 Larch 55 Elm (Split 1 of 2)", -112.5)
CHILD = tx("txC", "2026-11-24", -112.5, "Oakbright Clean Ltd 5 Larch 55 Elm (Split 2 of 2)")
WHOLE = bill("recWhole", "2026-11-20", 225, "Oakbright Clean Ltd")
HALF = bill("recHalf", "2026-11-21", 112.5, "Oakbright Clean Ltd")
index = pr.index_by_amount

@case
def whole_bill_settles_on_split_parent():
    return pairs(pr.plan_settle([WHOLE], index([PARENT, CHILD]))[0])
@case
def parts_still_come_first():
    # Two halves owed: the parts pay them, and the whole pays nothing on top.
    halves = [HALF, bill("recHalf2", "2026-11-21", 112.5, "Oakbright Clean Ltd")]
    return sorted(r for r, _t in pairs(pr.plan_settle(halves + [WHOLE], index([PARENT, CHILD]))[0]))
@case
def next_morning_the_other_half_is_spent():
    # The row links the parent only. The child must not close a second bill.
    done = bill("recWhole", "2026-11-20", 225, "Oakbright Clean Ltd", Status="Paid", **{"Matched Transaction": ["txP"]})
    paid, probable = pr.plan_settle([done, HALF], index([PARENT, CHILD]))
    return [pairs(paid), pairs(probable)]
@case
def whole_needs_the_payee():
    stranger = bill("recStranger", "2026-11-20", 225, "Mapleford Roofing")
    paid, probable = pr.plan_settle([stranger], index([PARENT, CHILD]))
    return [pairs(paid), pairs(probable), pr.match_transaction(stranger, index([PARENT, CHILD]))]
@case
def hand_paid_whole_links_and_spends_the_parts():
    hand = bill("recWhole", "2026-11-20", 225, "Oakbright Clean Ltd", Status="Paid", **{"Paid Date": "2026-11-24"})
    links, paid, _p = pr.plan_all([hand, HALF], index([PARENT, CHILD]), "2026-11-01")
    return [pairs(links), pairs(paid)]
@case
def the_note_names_the_whole_amount():
    paid, probable = pr.plan_settle([WHOLE], index([PARENT, CHILD]))
    return pr.settle_updates(paid, probable)[0]["fields"]["Notes"]

# ── Roy ──
def mail(i, day, body, subject="Money please", sender="Roy Lavin <roy@example.com>", thread=None):
    at = datetime.fromisoformat(day + "T10:00:00").replace(tzinfo=pr.LONDON)
    return {"id": i, "threadId": thread or "th" + i, "internalDate": int(at.timestamp() * 1000), "body": body,
            "headers": {"from": sender, "subject": subject}}
def roy(messages, txs, records=(), cards=()):
    since = "2026-11-01"
    return pr.match_roy(pr.roy_asks(messages, list(records), list(cards), since), pr.joelin_payments(txs, since))
def sums(result):
    return {"matched": [[p["id"], sorted(a["amount"] for a in asks)] for p, asks in result["matched"]],
            "ambiguous": [[p["id"], len(ways)] for p, ways in result["ambiguous"]],
            "unexplained": [p["id"] for p in result["unexplained"]],
            "unmatched": sorted(a["amount"] for a in result["unmatched"])}
LUMP150 = [tx("tx150", "2026-11-24", -150, "Joelin Ltd Larch 18 Oak (Split 1 of 2)", -75),
           tx("tx150b", "2026-11-24", -75, "Joelin Ltd Larch 18 Oak (Split 2 of 2)")]
LUMP120 = [tx("tx120", "2026-11-26", -120, "Joelin Ltd 6 Ash Larch (Split 1 of 2)", -100),
           tx("tx120b", "2026-11-26", -20, "Joelin Ltd 6 Ash Larch (Split 2 of 2)")]

@case
def lumps_match_sums_and_140_is_left():
    msgs = [mail("a", "2026-11-22", "£80 for the electric"), mail("b", "2026-11-23", "£70 fuel"),
            mail("c", "2026-11-25", "£100 for the door\n£20 for the key\nTotal £120"),
            mail("d", "2026-11-26", "£140 materials")]
    return sums(roy(msgs, LUMP150 + LUMP120))
@case
def two_ways_is_ambiguous():
    msgs = [mail("a", "2026-11-22", "£80 a\n£70 b"), mail("b", "2026-11-23", "£100 c\n£50 d")]
    r = roy(msgs, LUMP150)
    return [sums(r), pr.roy_lines(r)]
@case
def an_ask_after_or_long_before_is_not_paid_by_it():
    return sums(roy([mail("a", "2026-11-25", "£150 new"), mail("b", "2026-11-05", "£150 old")], LUMP150))
@case
def email_and_row_are_one_ask():
    row = bill("recRow", "2026-11-22", 150, "Joelin Ltd", Source=pr.ACCOUNTS[1], Notes="Roy asked", **{"Gmail Message ID": "a"})
    return sums(roy([mail("a", "2026-11-22", "£150 for the boiler")], LUMP150, [row]))
@case
def card_row_inside_a_lump_is_named_still_on_list():
    row = bill("recDoor", "2026-11-23", 62.16, "Doorway Joinery", Source="Payment card",
               Notes="Roy's company account", **{"Gmail Message ID": "task:recCard"})
    r = roy([mail("a", "2026-11-23", "£87.84 paint")], LUMP150, [row])
    return [sums(r), pr.roy_lines(r)]
@case
def retainers_and_others_are_not_asks():
    txs = [tx("txR", "2026-11-20", -150, "Joelin Ltd Retainer"), tx("txO", "2026-11-20", -80, "Oakbright Clean Ltd")]
    return sums(roy([mail("x", "2026-11-18", "£80", sender="Pat Ash <pat@example.com>")], txs))
@case
def a_reply_does_not_ask_again():
    msgs = [mail("a", "2026-11-22", "£80 please", thread="t"), mail("b", "2026-11-23", "Any news on the £80?", "Re: £80", thread="t"),
            mail("c", "2026-11-23", "Thanks\n\nOn Mon, 23 Nov 2026 at 10:00, Kevin\nwrote:\n> £999 invoice", "Re: other")]
    return [a["amount"] for a in pr.roy_asks(msgs, [], [], "2026-11-01")]
@case
def many_asks_are_capped_and_said():
    msgs = [mail("m%d" % i, "2026-11-20", "£%d.01 item" % (i + 200)) for i in range(20)]
    r = roy(msgs, LUMP150)
    return [r["capped"], pr.roy_lines(r)[0]]

# ── New bills ──
def card(i, text, approved, name="PAYABLE: something"):
    return {"id": i, "name": name, "approved": approved, "created": approved, "card": pr.parse_payment_card(text)}
NEW = "2026-11-30T21:20:00.000Z"
GAS_TASK = {"id": "recT", "name": "COMPLIANCE: gas check complete, certificate on the portal", "status": "Completed",
            "output": "TRACK RECORD:\n- 24 Nov 2026 — task: the invoice for £999.00 went on the list\n\n"
                      "INVOICE: 012/11/26 dated 19 Nov, GBP 230.00 (record 90, fitting 60)"}
def report(records=(), plan=(), tasks=(), since=None):
    return pr.new_bills_report(list(records), list(plan), list(tasks), NOW, since)

@case
def names_each_new_row():
    rows = [bill("r1", "2026-11-30", 90, "Brightwater Gas", NEW, Description="Check on 19 Nov at 18 Larchfield Park", **{"Due Date": "2026-12-04"}),
            bill("r2", "2026-11-30", 5, "Old Co", "2026-11-28T09:00:00.000Z"),
            bill("r3", "2026-11-30", 6, "Twin Co", NEW, Status="Duplicate"), bill("r4", "2026-11-30", 7, "Past Co", NEW, Status="Historic")]
    return pr.bills_detail(report(rows))
@case
def names_a_waiting_card():
    c = card("recC", "MARK FOR PAYMENT\nPAYEE: Larch Insurance\nAMOUNT: £300.00\nDUE DATE: 2026-12-20", "2026-11-30")
    listed = card("recD", "MARK FOR PAYMENT\nPAYEE: Listed Ltd\nAMOUNT: £1.00", "2026-11-30")
    return pr.bills_detail(report(plan=[("wait", c, "2026-12-18"), ("listed", listed, "recX")]))
@case
def safety_net_names_the_portal_invoice():
    return report(tasks=[GAS_TASK])["check"]
@case
def safety_net_is_quiet_when_it_should_be():
    row = bill("r", "2026-11-29", 230, "Brightwater Gas")
    carded = dict(GAS_TASK, output=GAS_TASK["output"] + "\nMARK FOR PAYMENT\nAMOUNT: £230.00")
    return [report([row], tasks=[GAS_TASK])["check"], report(tasks=[carded])["check"],
            report(tasks=[dict(GAS_TASK, status="Cancelled")])["check"],
            report([bill("old", "2026-03-01", 230, "Someone", "2026-03-01T09:00:00.000Z")], tasks=[GAS_TASK])["check"]]
@case
def zero_is_said():
    return pr.bills_detail(report())
@case
def long_mornings_fit_and_count_what_was_cut():
    rows = [bill("r%d" % i, "2026-11-30", 10 + i, "Supplier Number %d Limited" % i, NEW) for i in range(40)]
    tasks = [dict(GAS_TASK, id="t%d" % i, output="Invoice £%d.55" % (500 + i)) for i in range(20)]
    d = pr.bills_detail(report(rows, tasks=tasks), ["No payment matches Roy's ask of £%d.00 (x), 1 Nov." % i for i in range(30)])
    return [len(d), d.count(" more."), "40 new bills" in d]
@case
def a_missed_morning_is_covered():
    row = {"fields": {pr.ES["payload"]: json.dumps({"checkedTo": "2026-11-28T06:30:00+00:00"})}}
    return [pr.bills_since(row, NOW).date().isoformat(), pr.bills_since(None, NOW).date().isoformat(),
            pr.bills_since({"fields": {pr.ES["payload"]: "not json"}}, NOW).date().isoformat()]

# The whole step, with every read and write faked.
def step(invoices=(), tasks=None, gmail=None, broken=None, apply=True):
    writes = []
    def listing(table, params=None, what=None, strict=False):
        if table == broken:
            pr.fail("Dashboard Invoices failed (503)")
        if table == pr.T_ESTATE:
            return [{"id": "recRow", "fields": {}}]
        if table == pr.T_TASKS:
            if what == "approved payment cards":
                return []
            return [{"id": "t", "fields": {}}] if tasks is None else tasks
        return list(invoices)
    def mails(account, query, max_pages=1):
        if gmail == "down":
            pr.fail("Gmail daily quota is exhausted")
        return gmail or [], False
    pr.airtable_list, pr.list_account = listing, mails
    pr.airtable_write = lambda table, method, recs, what, retry_network=True: writes.append([table, method, recs[0]])
    problem = pr.run_new_bills([], [], apply, NOW)
    return problem, writes

@case
def failed_read_writes_not_checked():
    problem, writes = step(broken=pr.T_INVOICES)
    f = writes[0][2]["fields"]
    return [bool(problem), len(writes), f[pr.ES["detail"]], f[pr.ES["status"]], pr.ES["lastWorked"] in f,
            json.loads(f[pr.ES["payload"]])["checkedTo"][:10]]
@case
def no_tasks_at_all_is_a_broken_read():
    problem, writes = step(tasks=[])
    return writes[0][2]["fields"][pr.ES["detail"]]
@case
def gmail_down_keeps_the_bills():
    problem, writes = step([bill("r1", "2026-11-30", 90, "Brightwater Gas", NEW)], gmail="down")
    return [bool(problem), writes[0][2]["fields"][pr.ES["detail"]]]
@case
def dry_run_writes_nothing():
    return step(apply=False)[1]
@case
def the_row_it_writes():
    problem, writes = step(gmail=[mail("a", "2026-11-22", "hello")])
    f = writes[0][2]["fields"]
    return [problem, writes[0][0], writes[0][1], f[pr.ES["key"]], f[pr.ES["kind"]], f[pr.ES["status"]], f[pr.ES["detail"]]]

print("@@" + json.dumps({"cases": out, "es": getattr(pr, "ES", {}), "key": getattr(pr, "BILLS_KEY", "")}))
`;

const raw = execFileSync('python3', ['-c', HARNESS, PY], { encoding: 'utf8' });
const result = JSON.parse(raw.slice(raw.lastIndexOf('@@') + 2));
const value = (name) => {
    const c = result.cases[name];
    expect(c, name).toBeTruthy();
    expect(c.error, name).toBeUndefined();
    return c.value;
};

describe('a split payment is one payment', () => {
    it('a bill for the whole amount settles on the split parent', () => {
        expect(value('whole_bill_settles_on_split_parent')).toEqual([['recWhole', 'txP']]);
    });
    it('the parts pay their own bills first, and then the whole pays nothing more', () => {
        expect(value('parts_still_come_first')).toEqual(['recHalf', 'recHalf2']);
    });
    it('the other half never closes a second bill, the next morning included', () => {
        expect(value('next_morning_the_other_half_is_spent')).toEqual([[], []]);
        expect(value('hand_paid_whole_links_and_spends_the_parts')).toEqual([[['recWhole', 'txP']], []]);
    });
    it('the whole amount counts only when the bank line names the payee, never as a maybe', () => {
        expect(value('whole_needs_the_payee')).toEqual([[], [], null]);
    });
    it('the note on the row says what the bill took', () => {
        expect(value('the_note_names_the_whole_amount')).toContain('£225.00');
    });
});

describe('Roy\'s asks against lumped Joelin payments', () => {
    it('matches 80 + 70 to 150 and 100 + 20 to 120, and leaves the 140 unmatched', () => {
        expect(value('lumps_match_sums_and_140_is_left')).toEqual({
            matched: [['tx150', [70, 80]], ['tx120', [20, 100]]], ambiguous: [], unexplained: [], unmatched: [140] });
    });
    it('reports two possible sums and chooses neither', () => {
        const [r, lines] = value('two_ways_is_ambiguous');
        expect(r).toEqual({ matched: [], ambiguous: [['tx150', 2]], unexplained: [], unmatched: [] });
        expect(lines[0]).toMatch(/^AMBIGUOUS: Joelin £150\.00 on 24 Nov fits .*£80\.00.* or .*£100\.00/);
    });
    it('an ask made after the payment, or over 14 days before, was not paid by it', () => {
        expect(value('an_ask_after_or_long_before_is_not_paid_by_it')).toEqual({
            matched: [], ambiguous: [], unexplained: ['tx150'], unmatched: [150, 150] });
    });
    it('an ask that is an email and a row is one ask', () => {
        expect(value('email_and_row_are_one_ask')).toEqual({
            matched: [['tx150', [150]]], ambiguous: [], unexplained: [], unmatched: [] });
    });
    it('a listed bill paid inside a lump is named as covered and still on the list', () => {
        const [r, lines] = value('card_row_inside_a_lump_is_named_still_on_list');
        expect(r.matched).toEqual([['tx150', [62.16, 87.84]]]);
        expect(lines[0]).toMatch(/covers .*£62\.16 \(Doorway Joinery\).*still on the list/);
    });
    it('a retainer, another payee and another sender are left out', () => {
        expect(value('retainers_and_others_are_not_asks')).toEqual({ matched: [], ambiguous: [], unexplained: [], unmatched: [] });
    });
    it('a chase in the same thread and a quoted reply are not new asks', () => {
        expect(value('a_reply_does_not_ask_again')).toEqual([80]);
    });
    it('caps the search at 12 asks and says so', () => {
        const [capped, line] = value('many_asks_are_capped_and_said');
        expect(capped).toBe(true);
        expect(line).toMatch(/only the newest 12 were tried/);
    });
});

describe('the new-bills line', () => {
    it('names each new row: payee, amount, property, due date', () => {
        expect(value('names_each_new_row')).toBe('1 new bill: Brightwater Gas, £90.00, 18 Larchfield Park, due 4 Dec.');
    });
    it('names an approved card held for its Friday', () => {
        expect(value('names_a_waiting_card')).toContain('Approved and waiting (1): Larch Insurance, £300.00, due 20 Dec, goes on the list 18 Dec.');
    });
    it('names a task holding an invoice amount no row has', () => {
        expect(value('safety_net_names_the_portal_invoice')).toEqual([
            '£230.00 in the task "COMPLIANCE: gas check complete, certificate on the portal"']);
    });
    it('is quiet for a listed amount, a carded or cancelled task, and not fooled by an old row of the size', () => {
        const [listed, carded, cancelled, oldRow] = value('safety_net_is_quiet_when_it_should_be');
        expect([listed, carded, cancelled]).toEqual([[], [], []]);
        expect(oldRow).toHaveLength(1);
    });
    it('says zero in words', () => {
        expect(value('zero_is_said')).toBe('No new bills reached the payment list since yesterday.');
    });
    it('stays under 900 characters and counts what it left out', () => {
        const [length, cuts, count] = value('long_mornings_fit_and_count_what_was_cut');
        expect(length).toBeLessThan(900);
        expect(cuts).toBe(3);
        expect(count).toBe(true);
    });
    it('a morning that never ran is covered by the next one', () => {
        expect(value('a_missed_morning_is_covered')).toEqual(['2026-11-28', '2026-11-30', '2026-11-30']);
    });
    it('a failed read writes NOT CHECKED with the reason, marks the row failed and does not count as checked', () => {
        const [problem, writes, detail, status, worked, checkedTo] = value('failed_read_writes_not_checked');
        expect([problem, writes, status, worked, checkedTo]).toEqual([true, 1, 'Failed', false, '2026-11-30']);
        expect(detail).toMatch(/^NOT CHECKED: .*503/);
        expect(value('no_tasks_at_all_is_a_broken_read')).toMatch(/^NOT CHECKED: .*task read is broken/);
    });
    it('Gmail being down costs Roy\'s part only, and says so', () => {
        const [problem, detail] = value('gmail_down_keeps_the_bills');
        expect(problem).toBe(true);
        expect(detail).toMatch(/1 new bill: Brightwater Gas.*Roy's asks NOT CHECKED: Gmail daily quota/);
    });
    it('writes one report row, and nothing on a dry run', () => {
        expect(value('dry_run_writes_nothing')).toEqual([]);
        expect(value('the_row_it_writes')).toEqual(['', 'tblZVrdzivyBueZVf', 'PATCH', 'payment-run-new-bills', 'report',
            'Worked', 'No new bills reached the payment list since yesterday.']);
    });
    it('uses the Estate Status field ids and key every other reader uses', () => {
        const estate = read('scripts/estate-status.py');
        expect(Object.keys(result.es)).toHaveLength(9);
        for (const [name, id] of Object.entries(result.es)) {
            expect(estate, name).toMatch(new RegExp(`"${name}":\\s+"${id}"`));
        }
        const owned = estate.slice(estate.indexOf('REPORT_ROWS_OWNED_ELSEWHERE = ('), estate.indexOf('BLOCKED_MARKERS = ('));
        expect(owned.includes('"payment-run-new-bills"'), 'the 10-minute writer must leave this row alone').toBe(true);
        expect(read('scripts/slack-automation/approvals.js')).toContain(`BILLS_KEY = '${result.key}'`);
    });
});
