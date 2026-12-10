import { describe, it, expect } from 'vitest';
import { execFileSync } from 'child_process';
import { readFileSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPTS = resolve(ROOT, 'scripts');

// THE ATTACK ON PR 1066 (2 Dec 2026). Kevin approved decision card recVkxhoYY0BrTSJU on 26 Nov 2026: every email and
// text we send for the property business is written as "we" and signed `Agile Lets`, alone. An independent attack
// found eight ways round the first build; each is a case here, through the real submit checks
// (validate_submission), the real rule-send check (rule_send_problem) and the real coverage check. Names, addresses
// and emails are invented, except the head of property's own name, which is what the rule is about.

// A run that raises gives an empty answer, so every test in its block fails on its own line, not the whole file.
function run(code) {
  try { return runOrThrow(code); } catch (e) { return { runError: String(e.stderr || e).slice(-400) }; }
}

function runOrThrow(code) {
  const out = execFileSync('python3', ['-c', code], {
    encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, OD_HOLDS_FILE: resolve(ROOT, 'tests/does-not-exist-holds.json'), SIGNIN_SKIP_WALK: '1',
           AGENT_RUN_QUEUE: '' },
  });
  return JSON.parse(out.trim().split('\n').pop());
}

const EF = `
import sys, json
sys.path.insert(0, ${JSON.stringify(SCRIPTS)})
import agent_email_format as ef
HEAD = "TO: office@fixture-trade.test\\nFROM: info@agilelets.co.uk\\nSUBJECT: Gas safety check\\n---\\n"
BODY = "Hello,\\n\\nWe need a gas safety check at the flat. For access, please contact Roy Lavin.\\n\\n"
TAIL = "\\n\\n**Carrying this out will involve:** one email goes."
def refused(output, task_name="COMPLIANCE: Gas safety check"):
    try:
        ef.validate_submission(output, task_name=task_name)
        return None
    except ef.EmailFormatError as e:
        return str(e)
def signed(sig, head=HEAD, body=BODY):
    return refused(head + body + sig + TAIL)
TASK = {"name": "COMPLIANCE: EICR 9 Example Road", "notes": ef.RULE_STAMP + ": quote-request\\n" + ef.RULE_COVERAGE_MARK,
        "taskType": "Correspondence"}
def rule(body):
    return ef.rule_send_problem("quote-request", {"from": "info@agilelets.co.uk", "to": ["quotes@fixture-trade.test"],
        "cc": [], "toEach": [], "attach": None, "subject": "EICR quote", "body": body}, TASK)
Q = "Hello,\\n\\nPlease quote for an EICR at 9 Example Road.\\n\\n"
`;

describe('1 and 2. the sign-off is the exact line `Agile Lets`, under a closing phrase or a sentence, never a name', () => {
  const r = run(EF + `
NAME = {
  "warmTitle": "Warm regards,\\nRoy\\nHead of Property\\nAgile Lets",
  "thankYouTitle": "Thank you,\\nRoy Lavin\\nProperty Manager\\nAgile Lets",
  "onBehalf": "Roy Lavin on behalf of\\nAgile Lets",
  "enDash": "Speak soon,\\nRoy \\u2013 Head of Property\\nAgile Lets",
  "initial": "Kind regards,\\nR. Lavin\\nAgile Lets",
  "mister": "Kind regards,\\nMr R Lavin\\nAgile Lets",
  "kevinDirector": "Kind regards,\\nKevin Brittain, Director\\nAgile Lets",
  "kevinBehalf": "Kind regards,\\nKevin Brittain on behalf of\\nAgile Lets",
  "anyName": "Kind regards,\\nSarah\\nAgile Lets",
  "noPhraseName": "Sarah\\nAgile Lets",
}
WORDS = {"ltd": "Kind regards,\\nAgile Lets Ltd", "team": "Kind regards,\\nThe Agile Lets team",
         "lower": "kind regards,\\nagile lets", "stop": "Kind regards,\\nAgile Lets.", "url": "Kind regards,\\nAgile Lets\\nwww.agilelets.co.uk"}
GOOD = {"kind": "Kind regards,\\nAgile Lets", "kindNoComma": "Kind regards\\nAgile Lets", "warm": "Warm regards,\\nAgile Lets",
        "thankYou": "Thank you,\\nAgile Lets", "speakSoon": "Speak soon,\\nAgile Lets", "faithfully": "Yours faithfully\\nAgile Lets",
        "sentence": "We will confirm the date by email.\\nAgile Lets", "trailingBlank": "Many thanks\\nAgile Lets\\n\\n\\n"}
print(json.dumps({
  "name": {k: signed(v) for k, v in NAME.items()},
  "words": {k: signed(v) for k, v in WORDS.items()},
  "good": {k: signed(v) for k, v in GOOD.items()},
  "ruleName": {k: rule(Q + NAME[k]) for k in ("warmTitle", "thankYouTitle", "onBehalf", "enDash", "initial", "mister", "kevinDirector", "anyName")},
  "ruleGood": rule(Q + "Kind regards,\\nAgile Lets"),
}))`);
  it.each(['warmTitle', 'thankYouTitle', 'onBehalf', 'enDash', 'initial', 'mister', 'kevinDirector', 'kevinBehalf', 'anyName',
    'noPhraseName'])('a name or title above `Agile Lets` is refused at submit, with the two-line shape (%s)', (k) => {
    expect(r.name[k]).toBeTruthy();
    expect(r.name[k]).toMatch(/Kind regards\n {4}Agile Lets/);
  });
  it.each(['ltd', 'team', 'lower', 'stop', 'url'])('only the exact words `Agile Lets`, alone, sign (%s)', (k) => {
    expect(r.words[k]).toBeTruthy();
  });
  it.each(['kind', 'kindNoComma', 'warm', 'thankYou', 'speakSoon', 'faithfully', 'sentence', 'trailingBlank'])(
    'a closing phrase or a sentence above `Agile Lets` goes through (%s)', (k) => expect(r.good[k]).toBeNull());
  it('a quote request sent by rule, with no card, is held to the same shape', () => {
    for (const [k, v] of Object.entries(r.ruleName)) expect([k, v]).toEqual([k, expect.stringMatching(/signed Agile Lets/)]);
    expect(r.ruleGood).toBe('');
  });
});

describe('3. a text is signed `Agile Lets` with no person\'s name, on the TEXT line, through the text gateway and the SMS bridge', () => {
  const r = run(EF + `
def card(text):
    return ("TEXT TO: 07700 900123\\nTEXT: " + text + "\\nTO: tenant@fixture-home.test\\nFROM: info@agilelets.co.uk\\n"
            "SUBJECT: Your rent\\n---\\nHello Sam,\\n\\nYour rent has not reached us.\\n\\nKind regards\\nAgile Lets" + TAIL)
BRIDGE = "TO: info@agilelets.co.uk\\nFROM: info@agilelets.co.uk\\nSUBJECT: Re: [SMS] Sam: boiler\\n---\\n"
def gateway(body):
    return refused("TO: 447700900123@sms.clicksend.com\\nFROM: info@agilelets.co.uk\\nSUBJECT: Agile Lets\\n---\\n" + body + TAIL,
                   "RENT LATE: Unit 9, rent due 1 Oct")
print(json.dumps({
  "firstName": refused(card("Your rent has not reached us. Please reply. Roy, Agile Lets"), "RENT LATE: Unit 9"),
  "thanksName": refused(card("Your rent has not reached us. Thanks, Roy, Agile Lets"), "RENT LATE: Unit 9"),
  "assistant": refused(card("Your rent has not reached us. Roy's assistant, Agile Lets"), "RENT LATE: Unit 9"),
  "noSign": refused(card("Your rent has not reached us. Please reply."), "RENT LATE: Unit 9"),
  "good": refused(card("Your rent has not reached us. Please reply. Agile Lets"), "RENT LATE: Unit 9"),
  "goodThanks": refused(card("Your rent has not reached us. Please reply. Thanks, Agile Lets"), "RENT LATE: Unit 9"),
  "gatewayName": gateway("Your rent has not reached us.\\n\\nThank you.\\n\\nRoy Lavin\\nAgile Lets"),
  "gatewayComma": gateway("Your rent has not reached us. Roy, Agile Lets"),
  "gatewayGood": gateway("Your rent has not reached us. Please reply to this text. Thank you, Agile Lets"),
  "bridgeName": refused(BRIDGE + "We can come on Tuesday. Roy, Agile Lets\\n\\n> SMS_BRIDGE_ID:conv98765" + TAIL, "ROY: reply to a tenant's text"),
  "bridgeGood": refused(BRIDGE + "We can come on Tuesday. Agile Lets\\n\\n> SMS_BRIDGE_ID:conv98765" + TAIL, "ROY: reply to a tenant's text"),
}))`);
  it.each(['firstName', 'thanksName', 'assistant', 'noSign', 'gatewayName', 'gatewayComma', 'bridgeName'])('refused (%s)', (k) => {
    expect(r[k]).toMatch(/Agile Lets/);
  });
  it.each(['good', 'goodThanks', 'gatewayGood', 'bridgeGood'])('goes through (%s)', (k) => expect(r[k]).toBeNull());
});

describe('4. property mail is written as "we", never "I"', () => {
  const r = run(EF + `
def body(words, sig="Kind regards\\nAgile Lets"):
    return refused(HEAD + "Hello,\\n\\n" + words + "\\n\\n" + sig + TAIL)
print(json.dumps({
  "iBooked": body("I have booked the engineer for Tuesday. I will be there myself, so call me on my mobile."),
  "my": body("Please ignore my email of 18 November."),
  "letMeKnow": body("Please let me know if Tuesday suits."),
  "iAm": body("I am writing about the gas safety check."),
  "we": body("We have booked the engineer for Tuesday. Please call us if that does not suit."),
  "flatI": body("The check covers Flat I and Flat II at 9 Example Road."),
  "id": body("Please bring photo ID. The postcode is IP28 7AB, reference INV-I22."),
  "quoted": body("The tenant wrote \\"I will be in all day\\", so we will send the engineer at 9."),
  "inlineQuote": refused(HEAD + "Hello,\\n\\nThanks, we will book it.\\n\\nOn Mon 1 Dec 2026, Sam wrote:\\n> I am free on Tuesday\\n> Call me\\n\\nKind regards\\nAgile Lets" + TAIL),
  "rule": rule(Q.replace("Please quote", "I would like a quote") + "Kind regards,\\nAgile Lets"),
  "gmail": refused(HEAD.replace("info@agilelets.co.uk", "kevinbrittain@gmail.com") + "Hello,\\n\\nI will pay the invoice on Friday.\\n\\nKind regards\\nKevin Brittain" + TAIL, "CREDITOR: invoice"),
}))`);
  it.each(['iBooked', 'my', 'letMeKnow', 'iAm'])('first person singular in our own words is refused (%s)', (k) => {
    expect(r[k]).toMatch(/written as\s+"we", never "I"/);
  });
  it.each(['we', 'flatI', 'id', 'quoted', 'inlineQuote'])('"we", a label, an ID, a postcode and quoted words go through (%s)', (k) => {
    expect(r[k]).toBeNull();
  });
  it('a rule-sent quote request is held to it too; Kevin\'s own mail from his Gmail is not read', () => {
    expect(r.rule).toMatch(/"we", never "I"/);
    expect(r.gmail).toBeNull();
  });
});

describe('5 and 7. his name is read in every reading, and from every mailbox', () => {
  const r = run(EF + `
INLINE = (HEAD + "Hello,\\n\\nAnswers below.\\n\\nKind regards\\nAgile Lets\\n\\nOn Mon 1 Dec 2026, Sam wrote:\\n> When can you come?\\n"
          "\\nWe can come on Tuesday at 10.\\n\\n> Who do I call?\\n\\nRoy Lavin\\n" + TAIL)
TOP = (HEAD + "Hello,\\n\\nWe can come on Tuesday.\\n\\nKind regards\\nAgile Lets\\n\\nOn Mon 1 Dec 2026, Sam wrote:\\n> Hi Roy\\n> Thanks\\n> Roy Lavin" + TAIL)
GMAIL = HEAD.replace("info@agilelets.co.uk", "kevinbrittain@gmail.com")
print(json.dumps({
  "inline": refused(INLINE),
  "topQuoteNamesHim": refused(TOP),
  "gmailHisName": refused(GMAIL + BODY + "Kind regards,\\nRoy Lavin\\nAgile Lets" + TAIL, "CREDITOR: something"),
  "gmailKevin": refused(GMAIL + BODY + "Kind regards,\\nKevin Brittain" + TAIL, "CREDITOR: something"),
}))`);
  it('an inline reply that ends in his name under the quote is refused, though the words above end `Agile Lets`', () => {
    expect(r.inline).toMatch(/signed in the head of property's name \('Roy Lavin'\)/);
  });
  it('his name inside the other side\'s quoted email is theirs, not a signer', () => {
    // Refused on main too, and still: the contact-detail check reads the "On ... wrote:" line's address. Not this rule.
    expect(r.topQuoteNamesHim || '').not.toMatch(/head of property's name/);
  });
  it('mail from Kevin\'s own mailbox signed in his name is refused; signed Kevin Brittain it goes', () => {
    expect(r.gmailHisName).toMatch(/signed in the head of property's name/);
    expect(r.gmailKevin).toBeNull();
  });
});

describe('6. a copy of a record is set aside from the coverage check only when it is plainly a copy, or goes to the task\'s own tenant or agent', () => {
  const r = run(`
import sys, json, importlib.util
sys.path.insert(0, ${JSON.stringify(SCRIPTS)})
spec = importlib.util.spec_from_file_location("ad", ${JSON.stringify(resolve(SCRIPTS, 'agent-dispatch.py'))})
ad = importlib.util.module_from_spec(spec); spec.loader.exec_module(ad)
H = ("TO: {to}\\nFROM: info@agilelets.co.uk\\nSUBJECT: {s}\\nATTACH: /tmp/fixture/doc.pdf\\n---\\nHello,\\n\\n{b}\\n\\n"
     "Kind regards\\nAgile Lets\\n\\n**Carrying this out will involve:** one email goes.")
def gated(s, b, to="someone@fixture-trade.test", copy_to=()):
    return bool(ad.coverage_problem("", H.format(to=to, s=s, b=b), "COMPLIANCE: gas check 9 Example Road", "Correspondence", copy_to))
REQUESTS = [
 ("EICR at the flat", "Please find the floor plan attached. Could you send your rate to complete the EICR at the flat?"),
 ("Gas safety record renewal", "The current gas safety record is attached and runs out on 4 January. Please let us know what you would need from us to renew it."),
 ("Boiler service", "Attached is last year's boiler service sheet. Can you service the boiler again next week? Tuesday or Wednesday suits."),
 ("EPC", "The EPC attached has lapsed. We would like you to produce a new one. Please reply with your figure."),
 ("Fire alarm test", "The fire alarm certificate is attached. Please do the annual test on 12 December and confirm."),
 ("Electrical certificate", "See the old electrical certificate attached. What would you need to do a new one, and what would the total be?"),
 ("Emergency lighting", "Attached is the emergency lighting log. Please carry out the six-monthly test when you are next in town."),
 ("Gas safety", "Attached is the last gas safety record. Are you free to do the check before Christmas? The tenant is in most days."),
 ("Certificate", "Please find the previous certificate attached. Kindly send us a proposal for the new inspection."),
 ("EICR", "Attached is the EICR with the C2 items. Please fix the C2 items and reissue the certificate. Let us know the rate."),
]
COPIES = [
 ("Your gas safety record", "Please find attached your copy of the gas safety record for your home."),
 ("Your EPC", "Attached is the energy performance certificate for the flat, for your records."),
 ("Gas safety record (copy)", "Attached is the gas safety record. Please keep it with your tenancy papers."),
 ("Gas safety record for 9 Example Road", "We have attached the gas safety record for 9 Example Road. Please keep this copy."),
 ("EPCs - resending the floor plans", "The files did not go with our last email, so we are resending them as one PDF."),
]
print(json.dumps({
  "requests": [gated(s, b) for s, b in REQUESTS],
  "requestsToTenant": [gated(s, b, "tenant@fixture-home.test", {"tenant@fixture-home.test"}) for s, b in REQUESTS],
  "copies": [gated(s, b) for s, b in COPIES],
  "plainToStranger": gated("Certificates", "Attached are the current gas and electrical certificates."),
  "plainToOwnTenant": gated("Certificates", "Attached are the current gas and electrical certificates.",
                            "tenant@fixture-home.test", {"tenant@fixture-home.test"}),
  "plainToOwnTenantAndOther": gated("Certificates", "Attached are the current gas and electrical certificates.",
                                    "tenant@fixture-home.test, other@fixture-trade.test", {"tenant@fixture-home.test"}),
}))`);
  it('every one of the ten disguised contractor requests keeps its coverage check, even to the task\'s own tenant', () => {
    expect(r.requests).toEqual(Array(10).fill(true));
    expect(r.requestsToTenant).toEqual(Array(10).fill(true));
  });
  it('a plain copy going to the person is set aside', () => expect(r.copies).toEqual(Array(5).fill(false)));
  it('an attachment with no copy words is set aside only when every recipient is the task\'s own tenant or agent', () => {
    expect(r.plainToStranger).toBe(true);
    expect(r.plainToOwnTenant).toBe(false);
    expect(r.plainToOwnTenantAndOther).toBe(true);
  });
});

describe('8. the drift check: every old sign-off variant fires; history, a dated log line and Adobe do not', () => {
  const r = run(`
import sys, json, importlib.util
spec = importlib.util.spec_from_file_location("d", ${JSON.stringify(resolve(SCRIPTS, 'agent-estate-drift.py'))})
d = importlib.util.module_from_spec(spec); spec.loader.exec_module(d)
print(json.dumps({"missed": [v for v in d.SIGNOFF_VARIANTS if not d.scan_text(v, "x")],
                  "fired": [v for v in d.SIGNOFF_NOT_STALE if d.scan_text(v, "x")],
                  "variants": len(d.SIGNOFF_VARIANTS), "exempt": len(d.SIGNOFF_NOT_STALE)}))`);
  it('fires on every variant', () => {
    expect(r.variants).toBeGreaterThanOrEqual(20);
    expect(r.missed).toEqual([]);
  });
  it('stays quiet on the new rule, history, a dated log line, Adobe and naming him for access', () => {
    expect(r.exempt).toBeGreaterThanOrEqual(12);
    expect(r.fired).toEqual([]);
  });
});

// THE LINE EVERY AGENT READS (10 Dec 2026, finding 20261210-ceo-memory-sweep-1641, sent back once
// by the second reviewer on PR 1106). The first fix mended the Compliance agent's own lesson file
// and the drift patterns, and left the instruction agents actually read: SIGNOFF_HOW's example said
// "For access, please contact Roy Lavin", and the comment above SIGNOFF_RULING said "for access,
// please call Roy Lavin" — a contractor sent to his phone, which is the one thing Kevin's 9 Dec
// ruling forbids. Naming him in the third person as the person who gives access is still right
// (26 Nov 2026, card recVkxhoYY0BrTSJU); giving a route to him is not.
describe('the sign-off guidance names the head of property without giving a route to him', () => {
  const src = readFileSync(resolve(ROOT, 'scripts/agent_email_format.py'), 'utf8');
  const how = (() => {
    const out = execFileSync('python3', ['-c', `
import importlib.util, json
spec = importlib.util.spec_from_file_location('f', ${JSON.stringify(resolve(ROOT, 'scripts/agent_email_format.py'))})
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
print(json.dumps(m.SIGNOFF_HOW))`], { encoding: 'utf8' });
    return JSON.parse(out.trim());
  })();

  it('THE REGRESSION: it never tells an agent to send anyone to his phone', () => {
    expect(how).not.toMatch(/please call Roy/i);
    expect(how).not.toMatch(/\bring Roy\b/i);
    expect(how).not.toMatch(/Roy'?s (mobile|number|email)/i);
    // And nowhere in the file outside a dated history comment.
    src.split('\n').forEach((line, i) => {
      if (/^\s*#/.test(line)) return;                       // a comment recording what was retired
      expect(line, `line ${i + 1}`).not.toMatch(/please call Roy|\bring Roy\b|Roy'?s mobile/i);
    });
  });

  it('it still lets him be named in the body, and says where the reply goes', () => {
    // The 26 Nov ruling is not undone: naming him in the third person is the point of the example.
    expect(how).toMatch(/Roy Lavin/);
    expect(how).toMatch(/comes back to us by email/i);
    expect(how).toMatch(/copy them in/i);
    expect(how).toMatch(/9 Dec 2026/);
  });

  it('THE CONTROL: the sign-off block itself is unchanged, so this did not loosen the real rule', () => {
    expect(how).toMatch(/Kind regards/);
    expect(how).toMatch(/Agile Lets/);
    expect(how).toMatch(/never "I"/);
  });
});
