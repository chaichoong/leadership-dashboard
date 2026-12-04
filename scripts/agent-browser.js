#!/usr/bin/env node
/**
 * agent-browser.js — the ONLY route from an agent to a browser.
 *
 * WHY IT IS A SCRIPT AND NOT AN MCP (27 Aug 2026)
 * ------------------------------------------------
 * Kevin's `claude-in-chrome` connector cannot serve the agents. The Chrome
 * extension talks to /Applications/Claude.app/Contents/Helpers/chrome-native-host
 * over native messaging, so it is paired to the desktop app's session. A
 * headless `claude -p` started by launchd has no route to it, and there is no
 * port to attach to. Verified by reading the native messaging host manifest and
 * by `claude mcp list` under the agents' own binary, which returns github and
 * metricool only.
 *
 * So the browser lane is Playwright (already a devDependency here, 1.60.0)
 * against a PERSISTENT profile Kevin logs into by hand, once, per site.
 *
 * THE THREE SAFETY PROPERTIES, ENFORCED IN CODE NOT IN A PROMPT
 * -------------------------------------------------------------
 * This is deliberate. On 26 Aug 2026 the "agents must write down Kevin's
 * lessons" rule lived in prose and produced zero stored lessons across 54
 * redos: nothing errored, the step was simply skippable. Anything that must
 * happen goes in the script.
 *
 * 1. NO CREDENTIALS, EVER. `fill` refuses any input of type=password, and
 *    refuses a value that looks like a secret. Kevin logs in once with
 *    `login`, which opens a headed window and hands him the keyboard; the
 *    profile keeps the session. The agent never sees or types a password,
 *    which is the "never automated" rule intact rather than reinterpreted.
 *
 * 2. PREPARE CANNOT SUBMIT. `prepare` executes every step in the plan EXCEPT
 *    the trailing submit, then screenshots. It is not that it declines to
 *    press submit; the submit step is never reachable from that code path.
 *
 * 3. COMMIT NEEDS A REAL APPROVAL. `commit` asks agent-dispatch.py for the
 *    task's live Approval Outcome and exits non-zero unless Airtable says
 *    Approved. Kevin's ruling was "no submission without screengrab approval
 *    at first" — the screenshot goes on the approval card via
 *    `agent-dispatch.py submit --attach`, and this is the half that makes the
 *    tap mean something.
 *    ONE OTHER APPROVAL (Kevin, 30 Oct 2026): the padel page's "Booked and paid", saved
 *    on Kevin's phone with its own key, approves one Splitwise expense for that booking.
 *    `commit --padel-slot S --padel-paid-at T` asks the padel Worker and goes on only when
 *    that booking still has that exact version, its Splitwise step is claimed by the padel
 *    robot right now (scripts/padel-paid.mjs), and the plan is that booking's expense and
 *    nothing else: Kevin's Padel group page, its own description and total, one Save, and
 *    unticking exactly the group's members who are not playing (the group read live in the
 *    same signed-in browser before the first click; who is who from the private players file).
 *
 * Every run appends to a JSONL ledger, so what a browser did on Kevin's behalf
 * is auditable after the fact rather than trusted at the time.
 *
 * USAGE
 *   node scripts/agent-browser.js login   --url URL [--profile NAME] [--label NAME] [--add]   --add: a NEW site, Kevin's choice
 *                                         [--for-wall HOST]   the address a blocked robot asked him to add (ledger only)
 *   node scripts/agent-browser.js signin-list [--for URL]              every sign-in the Robot sign-in app can open
 *   node scripts/agent-browser.js session --site HOST [--shot PATH]   is the robot signed in there? (walks the door)
 *   node scripts/agent-browser.js read    --url URL [--shot OUT.png] [--wait MS] [--wait-for SELECTOR] [--max-text N]
 *   node scripts/agent-browser.js loom-search --query "..." [--limit 20]
 *   node scripts/agent-browser.js prepare --plan PLAN.json --shot OUT.png
 *   node scripts/agent-browser.js commit  --plan PLAN.json --task recXXX --shot OUT.png
 *   node scripts/agent-browser.js commit  --plan PLAN.json --padel-slot "YYYY-MM-DD|HH" --padel-paid-at ISO --shot OUT.png
 *       the padel robot's Splitwise entry: Kevin's Booked and paid is the approval (see 3. above)
 *   node scripts/agent-browser.js handover --task recXXX [--plan PLAN.json]   Kevin's turn: a VISIBLE window, the robot does
 *       every step up to his, then hands it over (plan in ~/knowledge-os/handover/recXXX.json by default)
 *   node scripts/agent-browser.js handover --task recXXX --dry-run --shot OUT.png   the agent's proof: same
 *       guard, no window, Kevin's steps skipped; exit 3 names the step it stopped at
 *   node scripts/agent-browser.js sign --task recXXX --agreement "NAME" [--signer kevinbrittain@gmail.com] --dry-run --shot OUT.png
 *       before the card: finds the one Adobe agreement of that name waiting for info@agilelets.co.uk (default),
 *       or the Adobe request emailed to Kevin's Gmail, names it, downloads the unsigned copy and prints the
 *       SIGN AS KEVIN block. Signs nothing.
 *   node scripts/agent-browser.js sign --task recXXX --shot OUT.png   after Kevin approved that card: signs THAT
 *       agreement with the account's saved signature (Kevin's) and proves it on Adobe's own page
 *   node scripts/agent-browser.js sign --task recXXX --check --shot OUT.png   after SIGN NOT CONFIRMED: reads Adobe
 *   node scripts/agent-browser.js sites
 *   node scripts/agent-browser.js sites --retired   the sites Kevin took off the robot (scripts/retired-sites.json)
 *
 * PLAN FORMAT (the agent writes this; the script only executes it)
 *   {
 *     "site": "fylde",
 *     "steps": [
 *       {"do":"goto",   "url":"https://..."},
 *       {"do":"fill",   "selector":"#ref",  "value":"123456"},
 *       {"do":"select", "selector":"#type", "value":"arrears"},   (value code or the label shown; a miss lists the options)
 *       {"do":"check",  "selector":"#agree"},
 *       {"do":"upload", "selector":"#pick", "file":"~/knowledge-os/attachments/ast.pdf"},
 *       {"do":"press",  "selector":"#email", "key":"Enter"},
 *       {"do":"click",  "selector":"#next"},
 *       {"do":"click",   "selector":"#disable", "dialog":"accept"},   (answers a native confirm() box; default is dismiss)
 *       {"do":"download","selector":"a.schedule", "as":"schedule.pdf"},   (saves to ~/knowledge-os/downloads)
 *       {"do":"submit", "selector":"#submit"}      <- prepare stops before this
 *     ]
 *   }
 */

'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');

// Resolve the checkout from THIS file, never a hardcoded path. A hardcoded
// repo root made the submit gate call the MAIN checkout's agent-dispatch.py
// while the gate itself ran from a worktree, so the gate tested code that was
// not the code under test. Same shape as the preview-server trap in the
// project notes: verifying against main while believing you verified a branch.
const REPO = path.resolve(__dirname, '..');
// AGENT_BROWSER_PROFILE_ROOT points a test at a throwaway folder, never the robot's own profiles.
const PROFILE_ROOT = process.env.AGENT_BROWSER_PROFILE_ROOT || path.join(os.homedir(), '.config', 'od', 'agent-browser');
// AGENT_BROWSER_LEDGER points a test at its own run log. Without it the sign tests wrote 3,244 fake
// recTESTTESTTEST01 lines into the robot's real log between 16 Oct and 20 Nov 2026 (approved build reccj3pG3wrbc7whU).
const LEDGER = process.env.AGENT_BROWSER_LEDGER || path.join(os.homedir(), 'knowledge-os', 'logs', 'agent-browser', 'runs.jsonl');
// Overridable so a test can prove the per-host merge against its own file
// instead of whatever ~/.config holds on this Mac.
const SITES_FILE = process.env.AGENT_BROWSER_SITES_FILE || path.join(PROFILE_ROOT, 'sites.json');

// ── The allowlist ────────────────────────────────────────────────────────────
// A browser with Kevin's live sessions is the widest capability in the estate.
// It gets an explicit list of hosts, not a deny-list: a deny-list is a promise
// you have thought of everything, and the cost of being wrong here is a logged
// -in session on a site nobody sanctioned. Add a host by editing sites.json,
// which `login` does for you when Kevin signs in.
const BUILTIN_SITES = {
  'companieshouse.gov.uk':      { label: 'Companies House',    login: false },
  'find-and-update.company-information.service.gov.uk':
                                { label: 'Companies House',    login: false },
  'gov.uk':                     { label: 'GOV.UK',             login: false, shortSession: true },
  // The DWP's "Apply for direct rent payments" form (Accounts Receivable lane B, 3 Oct 2026). Its
  // first question's answers carry the word "payment", which the final-action guard refuses.
  // This one exact radio label, on this host only, is an answer and never the final click: the
  // robot still never presses "Accept and send", and the reason Kevin states is his. The robot
  // only ever picks this answer (scripts/rent_form_plan.py); the arrears routes are Kevin's.
  'directpayment.universal-credit.service.gov.uk': { label: 'DWP direct rent payments', login: false,
    answers: ['Direct rent payment'] },
  // GOV.UK One Login + Companies House WebFiling (4 Sep 2026). WebFiling has
  // signed in through One Login since October 2025, so a confirmation
  // statement (CS01) or any other WebFiling form starts at
  // signin.account.gov.uk. Kevin signs in there with `login` (email, password
  // and his security code: every one of those is his step, never an agent's).
  // The session is SHORT: One Login expires one hour after his last
  // interaction with it. The WebFiling front page ALWAYS shows "Sign in to
  // WebFiling", so a signed-in check must walk the flow: `prepare` a plan of
  // goto seclogin?tc=1 -> click Continue -> click "Go to GOV.UK One Login" ->
  // wait -> and read where it lands. signin.account.gov.uk means signed out:
  // hand back "SIGN-IN NEEDED: GOV.UK One Login (one-hour window)". A
  // WebFiling page means signed in. Kevin signs in INSIDE that same flow (the
  // Robot sign-in app opens the WebFiling entry): a standalone One Login
  // sign-in did not carry into WebFiling's request, proven 4 Sep 2026 with his
  // cookies present and readable. Kevin adds each company's 6-character
  // authentication code to his own WebFiling account once; the agent picks
  // the company from the list and never handles the code.
  // shortSession: the session dies within the hour and needs Kevin's code every
  // time, so the daily keep-alive does not try to hold it open.
  // One Login has no sign-in page of its own to open: Kevin reaches it from
  // the service that needs it, so a task that names "GOV.UK One Login" opens
  // the WebFiling door (8 Sep 2026; before this the Robot sign-in app had
  // nothing to open for that wording and skipped the task in silence).
  // sessionWalk: what `session` clicks after the door to learn whether the
  // session is live. The WebFiling entry ALWAYS shows "Sign in to WebFiling"
  // with a Continue button; with a live One Login session the two clicks land
  // back on a WebFiling page without asking for anything. On 8 Sep 2026 the
  // pickup run clicked once, saw the same entry page, and wrote "session
  // expired" 5 minutes after Kevin had signed in, with 20 minutes still on
  // the One Login clock. The walk is code now, not an agent's plan.
  'signin.account.gov.uk':      { label: 'GOV.UK One Login',   login: true, shortSession: true,
                                  loginUrl: 'https://ewf.companieshouse.gov.uk/seclogin?tc=1',
                                  sessionWalk: ['Continue', 'Go to GOV.UK One Login'] },
  'home.account.gov.uk':        { label: 'GOV.UK One Login (account)', login: true, shortSession: true,
                                  loginUrl: 'https://ewf.companieshouse.gov.uk/seclogin?tc=1',
                                  sessionWalk: ['Continue', 'Go to GOV.UK One Login'] },
  'ewf.companieshouse.gov.uk':  { label: 'Companies House WebFiling (via One Login)', login: true, shortSession: true,
                                  loginUrl: 'https://ewf.companieshouse.gov.uk/seclogin?tc=1',
                                  sessionWalk: ['Continue', 'Go to GOV.UK One Login'] },
  'tax.service.gov.uk':         { label: 'HMRC',               login: true, shortSession: true,
                                  loginUrl: 'https://www.tax.service.gov.uk/gg/sign-in' },
  // The sites agents kept handing back to Kevin as "log in and do it yourself"
  // (37 of 233 outputs, 14 days to 4 Sep 2026). Reading is unlocked; the
  // credential and payment guards above still refuse every password and card
  // field in code. `loginUrl` is what the Robot sign-in app opens for him.
  // Banks and credit files (Starling, HL, Equifax) are deliberately NOT here:
  // holding a bank session in the robot profile is his call to make.
  // AmEx was on that excluded list until 18 Sep 2026, when Kevin made the call
  // and asked for it, along with Amazon and Airbnb, so that the HMRC compliance
  // check could be worked without tying up his own browser. The
  // credential and payment guards above are unchanged: `fill` still refuses
  // every password and card field in code, so the robot reads statements and
  // order history and can never pay, transfer or change a card.
  'app.pingen.com':             { label: 'Pingen (letters)',   login: true,
                                  loginUrl: 'https://app.pingen.com/' },
  'dashboard.stripe.com':       { label: 'Stripe',             login: true,
                                  loginUrl: 'https://dashboard.stripe.com/login' },
  // GoCardless signs its auth cookie out after 90 minutes of its own accord,
  // so a session Kevin opens in the morning is gone before any job uses it:
  // the daily keep-alive read it signed out six mornings in twelve days (3-15
  // Sep 2026) and raised a task each time for a sign-in that could never be
  // kept. shortSession: the keep-alive leaves it alone; a job that needs it
  // asks for the sign-in when it needs it, and the pickup works it at once.
  'manage.gocardless.com':      { label: 'GoCardless',         login: true, shortSession: true,
                                  loginUrl: 'https://manage.gocardless.com/sign-in' },
  'studio.youtube.com':         { label: 'YouTube Studio',     login: true,
                                  loginUrl: 'https://studio.youtube.com/' },
  // Facebook (18 Nov 2026). The Content Engine publisher shares each episode's page post to Kevin's
  // profile with this login (scripts/content-engine/facebook_share.py), and its job entry in
  // scripts/job-schedule.json lists it under `signins`, so the 06:40 keep-alive asks for a sign-in the
  // morning it lapses. It sat only in sites.json before: here, that need is on the list on any Mac.
  'www.facebook.com':           { label: 'Facebook',           login: true,
                                  loginUrl: 'https://www.facebook.com/login' },
  // Splitwise (27 Nov 2026). The padel robot (scripts/padel-paid.mjs, run by the padel-courts job) adds
  // each paid booking to Kevin's Padel group with this login, and that job lists it under `signins`.
  // It sat only in sites.json, and lapsed unasked for four days before a booking stalled on it.
  'secure.splitwise.com':       { label: 'Splitwise (padel)',  login: true,
                                  loginUrl: 'https://secure.splitwise.com/login' },
  'www.linkedin.com':           { label: 'LinkedIn',           login: true,
                                  loginUrl: 'https://www.linkedin.com/login' },
  // my.edfenergy.com no longer answers (SSL error, 4 Sep 2026); the account
  // sign-in lives under the main site.
  'www.edfenergy.com':          { label: 'EDF Energy',         login: true,
                                  loginUrl: 'https://www.edfenergy.com/myaccount/login' },
  // Added 18 Sep 2026 on Kevin's instruction, for the HMRC compliance check.
  // AmEx statements older than two years are PDF-only, so the robot downloads
  // them rather than reading a CSV. The card account is in a family member's
  // name and Kevin is a cardholder; reading is all that is unlocked.
  'global.americanexpress.com': { label: 'American Express',    login: true,
                                  loginUrl: 'https://www.americanexpress.com/en-gb/account/login' },
  'www.americanexpress.com':    { label: 'American Express (login)', login: true,
                                  loginUrl: 'https://www.americanexpress.com/en-gb/account/login' },
  // Amazon order history, to match card charges to what was actually bought.
  // The account is SHARED (orders dispatch to Kevin and two other people),
  // so an order is only Kevin's when its total matches one of his
  // card charges. Never assume every order on the account is his.
  // selfRefresh (2 Oct 2026): Amazon keeps this login for a year but stops
  // answering the robot's own browser with it within hours, and a plain
  // window nobody touches puts it back. See plainRefresh.
  'www.amazon.co.uk':           { label: 'Amazon (order history)', login: true, selfRefresh: true,
                                  loginUrl: 'https://www.amazon.co.uk/gp/css/order-history' },
  // Airbnb trip history, to tell a business stay from a personal one.
  'www.airbnb.co.uk':           { label: 'Airbnb',             login: true,
                                  loginUrl: 'https://www.airbnb.co.uk/login' },
  'www.airbnb.com':             { label: 'Airbnb (.com)',      login: true,
                                  loginUrl: 'https://www.airbnb.com/login' },
  // Adobe Acrobat Sign (28 Aug 2026). Two different jobs on two different
  // hosts, and only one of them needs Kevin's account:
  //   acrobat.adobe.com    — SENDING a document out for signature. Needs the
  //                          Agile Lets login held in the persistent profile.
  //   documents.adobe.com  — the /public/esign SIGNING pages. Needs NOTHING:
  //                          the tsid in the emailed link is the whole
  //                          credential. Proven by opening a live link in a
  //                          browser with no Adobe session and completing a
  //                          signature end to end.
  'acrobat.adobe.com':          { label: 'Adobe Acrobat Sign', login: true,
                                  loginUrl: 'https://acrobat.adobe.com/link/documents/agreements/' },
  'documents.adobe.com':        { label: 'Adobe Sign (signing links)', login: false },
  // Loom (29 Aug 2026). Kevin's video archive, so an agent can search what he
  // has already recorded instead of asking him to re-explain something.
  //
  // A SINGLE video needs nothing: its transcript comes from a public GraphQL
  // endpoint, which is what scripts/agent-dispatch.py `expand_looms` uses for
  // approval feedback and what the transcript-to-brain skill uses. That path
  // is unchanged and needs no login and no allowlist entry.
  //
  // THE LIBRARY is different — it is his account. Hence login: true and the
  // one-time `login` step. Nothing here can post, share or delete: `read` and
  // `loom-search` only navigate and read text, and any form submit still goes
  // through `commit`, which refuses without an approved task.
  'loom.com':                   { label: 'Loom (video archive)', login: true,
                                  loginUrl: 'https://www.loom.com/looms/videos' },
  // Spotify for Creators (the Runpreneur podcast). Its door, /pod/login, is
  // a page with one button, "Continue with Spotify", and it shows that page
  // whether or not the Spotify cookie is live — so a read of the door said
  // "signed out" every morning (the cookie runs to 2027) and the keep-alive
  // raised a task for it daily. With the walk the click lands on
  // creators.spotify.com/home/show/… when the session is live, proven 15 Sep
  // 2026 in the robot profile. sites.json carries the label and note; the
  // walk lives here so the two never drift apart.
  // profiles (18 Nov 2026): the podcast upload (scripts/content-engine/spotify.py) runs on the
  // robot's separate `spotify` profile, which no check ever read, so a lapse there would have asked
  // nobody. Listed here, the Robot sign-in app opens it (robotsignin://profile/spotify), the 06:40
  // keep-alive checks it for the job that lists it, and a SIGN-IN wall on it names the profile.
  'creators.spotify.com':       { label: 'Spotify for Creators', login: true,
                                  loginUrl: 'https://creators.spotify.com/pod/login',
                                  sessionWalk: ['Continue with Spotify'],
                                  profiles: [{ profile: 'spotify', label: 'Spotify for Creators (podcast upload)',
                                               loginUrl: 'https://creators.spotify.com/pod/login' }] },
  // The Runpreneur podcast's PUBLIC show page (21 Sep 2026). Spotify's embed page lists only the newest
  // episode, so on a night two or three episodes went out the older ones never got their open.spotify.com
  // link. The show page lists them all, but only once a browser has run its script. Read-only, no login:
  // the content engine reads it with `read --links /episode/`.
  'open.spotify.com':           { label: 'Spotify (public show pages)', login: false },
  // Product and materials sourcing (11 Nov 2026). The Customer Service agent reads listings and prices
  // here for a SOURCING card (scripts/agent_sourcing_format.py). Read-only on purpose: no loginUrl, so
  // none of them reaches the Robot sign-in app or the keep-alive, and `login` refuses to record one.
  // On 2 Nov eBay was "NOT CHECKED" because the robot refused it; these entries end that wall.
  'gumtree.com':                { label: 'Gumtree', login: false,
                                  note: 'Sourcing (11 Nov 2026): the robot reads listings and prices. No sign-in, no messages, no buying.' },
  'ebay.co.uk':                 { label: 'eBay UK', login: false,
                                  note: 'Sourcing (11 Nov 2026): the robot reads listings and prices. No sign-in, no messages, no buying.' },
  // eBay's DEVELOPER site (approved build recDPkv36UXe8QDD9, 21 Nov 2026). eBay blocks the robot on
  // the shop, so the sourcing search reads it through the Browse API, whose two keys live on
  // developer.ebay.com/my/keys. `session --site developer.ebay.com` reported signedIn TRUE off the
  // public home page on 13, 16, 17 and 18 Nov while /my/keys redirected to /signin with a password
  // box: Kevin tapped Sign in six times for nothing, and the 14 Nov keep-alive cleared a SIGN-IN
  // wall on the strength of that false true. So the check begins on the account page (checkUrl) and
  // must SEE the account before it says signed in (signedInText), rather than inferring it from the
  // absence of a password box on a marketing page.
  'developer.ebay.com':         { label: 'eBay developer (API keys)', login: true,
                                  loginUrl: 'https://developer.ebay.com/signin',
                                  checkUrl: 'https://developer.ebay.com/my/keys',
                                  signedInText: ['Application Keys', 'Application Keysets'],
                                  note: 'Holds the App ID and Cert ID for scripts/ebay-search.py. Read-only: the robot never rotates a key and never copies the Cert ID (GUARDRAILS, never automated).' },
  'vinted.co.uk':               { label: 'Vinted UK', login: false,
                                  note: 'Sourcing (11 Nov 2026): the robot reads listings and prices. No sign-in, no messages, no buying.' },
  'screwfix.com':               { label: 'Screwfix', login: false,
                                  note: 'Sourcing (11 Nov 2026): the robot reads listings and prices. No sign-in, no messages, no buying.' },
  'toolstation.com':            { label: 'Toolstation', login: false,
                                  note: 'Sourcing (11 Nov 2026): the robot reads listings and prices. No sign-in, no messages, no buying.' },
  'diy.com':                    { label: 'B&Q', login: false,
                                  note: 'Sourcing (11 Nov 2026): the robot reads listings and prices. No sign-in, no messages, no buying.' },
  'argos.co.uk':                { label: 'Argos', login: false,
                                  note: 'Sourcing (11 Nov 2026): the robot reads listings and prices. No sign-in, no messages, no buying.' },
  'ao.com':                     { label: 'AO', login: false,
                                  note: 'Sourcing (11 Nov 2026): the robot reads listings and prices. No sign-in, no messages, no buying.' },
  'currys.co.uk':               { label: 'Currys', login: false,
                                  note: 'Sourcing (11 Nov 2026): the robot reads listings and prices. No sign-in, no messages, no buying.' },
  // Seven more shops (11 Nov 2026), each loaded by the robot with prices showing before it was added.
  'wickes.co.uk':               { label: 'Wickes', login: false,
                                  note: 'Sourcing (11 Nov 2026): the robot reads listings and prices. No sign-in, no messages, no buying.' },
  'markselectrical.co.uk':      { label: 'Marks Electrical', login: false,
                                  note: 'Sourcing (11 Nov 2026): the robot reads listings and prices. No sign-in, no messages, no buying.' },
  'appliancecity.co.uk':        { label: 'Appliance City', login: false,
                                  note: 'Sourcing (11 Nov 2026): the robot reads listings and prices. No sign-in, no messages, no buying.' },
  'ikea.com':                   { label: 'IKEA', login: false,
                                  note: 'Sourcing (11 Nov 2026): the robot reads listings and prices. No sign-in, no messages, no buying.' },
  'dunelm.com':                 { label: 'Dunelm', login: false,
                                  note: 'Sourcing (11 Nov 2026): the robot reads listings and prices. No sign-in, no messages, no buying.' },
  'travisperkins.co.uk':        { label: 'Travis Perkins', login: false,
                                  note: 'Sourcing (11 Nov 2026): the robot reads listings and prices. No sign-in, no messages, no buying.' },
  'homebase.co.uk':             { label: 'Homebase', login: false,
                                  note: 'Sourcing (11 Nov 2026): the robot reads listings and prices. No sign-in, no messages, no buying.' },
  // Short sessions (16 Oct 2026, Kevin: he gives the robot access once, and the estate keeps it).
  // `idleMinutes` is how long the site lets a session sit unused before it signs the robot out on
  // its own servers. The daily 06:40 keep-alive cannot hold a session that short, so the 30-minute
  // hand-back poll visits these while they are in use (session-keepalive.py warm). Xero: 60 minutes,
  // Xero's staff on its product ideas forum; seen 14 Oct 2026, the last read at 10:18, signed out at
  // 11:20, Kevin signed in again at 11:26, while reads 55 and 57 minutes apart on 13 Oct held.
  // `hosts` (29 Nov 2026, finding 20261005-agent-dispatch-750): the app hosts the sign-in lands on.
  // The sign-in door is login.xero.com, but every page worth reading afterwards (the subscription
  // page, the reports) is on go.xero.com, so a read of go.xero.com was refused as "not on the
  // allowlist" while agent-dispatch.py's site_reachable read the entry as covering it and refused
  // the SITE wall too: a task with no door either way (task recW01dJGmEpNmdpZ, 10 days). They sit
  // under the sign-in entry rather than as entries of their own, so the sign-in picker, the daily
  // keep-alive and signinTargets still see ONE Xero.
  'login.xero.com':             { label: 'Xero', login: true,
                                  loginUrl: 'https://login.xero.com/identity/user/login', idleMinutes: 60,
                                  hosts: ['go.xero.com', 'my.xero.com', 'central.xero.com', 'reporting.xero.com'] },
  // The Acturis insurance portal for AXA. AXA showed "Sorry, your session has timed out" an hour after
  // Kevin's sign-in on 7 Oct 2026; Acturis publishes no limit, so 60 is the longest it can be.
  // Swinton's Acturis portal sat here too until 15 Nov 2026, when Kevin took it off the robot: it is
  // in scripts/retired-sites.json now, which nothing on this list or in sites.json can override.
  'www.landlordaxainsurance.com': { label: 'AXA landlord insurance', login: true,
                                  loginUrl: 'https://www.landlordaxainsurance.com/',
                                  checkUrl: 'https://www.landlordaxainsurance.com/AWE/Container.aspx?CurrentStep=MyAXA&CurrentWorkflow=Direct',
                                  idleMinutes: 60 },
  // The same portal without "www": its door is AXA's marketing front page, which has no password box,
  // so its check read "signed in" every morning while the www check read "timed out". It checks My AXA.
  'landlordaxainsurance.com':   { label: 'AXA landlord insurance', login: true,
                                  loginUrl: 'https://landlordaxainsurance.com/',
                                  checkUrl: 'https://www.landlordaxainsurance.com/AWE/Container.aspx?CurrentStep=MyAXA&CurrentWorkflow=Direct' },
  // GoDaddy, where socialhousingholdings.com is registered (finding 20261201-agent-dispatch-1520).
  // An approved step needed auto-renew switched off and the robot could not even check whether a
  // session existed: godaddy.com and account.godaddy.com were on no list, so task recr7yXrylwtPCqjB
  // stood with no door and the cost record could not be written either. The sign-in door is
  // sso.godaddy.com and every page worth reading afterwards (the domain list, a domain's renewal
  // settings, the receipts) is on account.godaddy.com, so they are ONE entry under `hosts`, exactly
  // as Xero's are: the sign-in picker, the keep-alive and signinTargets still see one GoDaddy.
  // The payment guards are unchanged, so the robot can turn auto-renew OFF and read a receipt, and
  // can never buy, renew or change a card: `fill` refuses every card field in code, and a purchase
  // is Kevin's own step whatever this list says.
  'sso.godaddy.com':            { label: 'GoDaddy', login: true,
                                  loginUrl: 'https://sso.godaddy.com/?realm=idp&app=account',
                                  checkUrl: 'https://account.godaddy.com/products',
                                  hosts: ['godaddy.com'] },
};

// ── Sites Kevin took off the robot (15 Nov 2026) ─────────────────────────────
// Swinton and Everywhen refused the robot: every job there stalled on a sign-in that dropped or a
// form it could not drive, and Kevin ruled "Remove". Taking them out of this list and out of
// sites.json was not enough on its own: a later `login`, a hand edit or an agent's SITE wall would
// quietly put them back. A host on scripts/retired-sites.json (or under one) is never on the list,
// whatever the builtins or sites.json hold, `login` will not record it, and every door that checks a
// host refuses it with the route the work takes instead. Each is a refusal ADDED to the checks that
// were already there. The list is read once, from beside this file, and a list that cannot be read
// STOPS the command: read as "nothing retired", it would put both sites back in silence.
// agent-dispatch.py reads the same file for its walls (retired_sites).
const RETIRED_FILE = path.join(__dirname, 'retired-sites.json');
let retiredList = null;
function retiredSites() {
  if (retiredList) return retiredList;
  let doc;
  try { doc = JSON.parse(fs.readFileSync(RETIRED_FILE, 'utf8')); } catch (e) {
    die(`the retired sites list ${RETIRED_FILE} could not be read (${e.message}), so no address can be checked against it and nothing runs.`);
  }
  const text = (v) => typeof v === 'string' && v.trim() !== '';
  const ok = doc && doc.version === 1 && Array.isArray(doc.retired) && doc.retired.every(r =>
    r && text(r.host) && /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(r.host) && text(r.since) && text(r.why) && text(r.instead));
  if (!ok) die(`the retired sites list ${RETIRED_FILE} is not in its shape (version 1; each entry a lower-case host, since, why and instead), so nothing runs.`);
  retiredList = doc.retired.concat(testRetired());
  return retiredList;
}
// Tests only. The robot's browser refuses a retired host at the address lookup (retiredResolverRules),
// so a test needs a name that resolves without the block and is refused with it; no real site is ever
// used. AGENT_RETIRED_SITES_TEST retires extra names, and AGENT_BROWSER_TEST_RESOLVER points names at
// this Mac ("allowed.test=127.0.0.1,retired.test=127.0.0.1"). Both take only names ending .test or
// .example (reserved, never a real site), the resolver only the target 127.0.0.1; anything else stops
// the command. The first only ever ADDS to the list, and the second's rules come after the retired
// ones, where Chrome never reaches them for a retired name (its first matching rule wins).
const TEST_NAME_RE = /^[a-z0-9-]+(\.[a-z0-9-]+)*\.(test|example)$/;
function testRetired() {
  const raw = String(process.env.AGENT_RETIRED_SITES_TEST || '').trim();
  if (!raw) return [];
  return raw.split(',').map(x => x.trim().toLowerCase()).filter(Boolean).map((x) => {
    if (!TEST_NAME_RE.test(x)) die(`AGENT_RETIRED_SITES_TEST takes names ending .test or .example only, got "${x}".`);
    return { host: x, since: 'test', test: true, why: 'a practice name retired by AGENT_RETIRED_SITES_TEST', instead: 'nothing, it is a test' };
  });
}
function testResolverRules() {
  const raw = String(process.env.AGENT_BROWSER_TEST_RESOLVER || '').trim();
  if (!raw) return [];
  return raw.split(',').map(x => x.trim().toLowerCase()).filter(Boolean).map((x) => {
    const [name, target, extra] = x.split('=');
    if (extra !== undefined || !TEST_NAME_RE.test(name || '') || target !== '127.0.0.1') {
      die(`AGENT_BROWSER_TEST_RESOLVER takes name=127.0.0.1 pairs with names ending .test or .example only, got "${x}".`);
    }
    return `MAP ${name} 127.0.0.1`;
  });
}
// A host or an address as a bare lower-case host: no port, no trailing dot.
function hostOf(hostOrUrl) {
  const s = String(hostOrUrl || '').trim();
  try { return new URL(s.includes('://') ? s : 'https://' + s).hostname.toLowerCase().replace(/\.$/, ''); } catch { return ''; }
}
// The retired entry HOST is, or sits under, or null. The list is read first, so an unreadable list
// stops even a call with nothing to check.
function retiredSite(hostOrUrl) {
  const list = retiredSites();
  const s = String(hostOrUrl || '').trim();
  const h = hostOf(hostOrUrl);                                         // no address, no match
  if (!h) return null;
  return list.find(r => h === r.host || h.endsWith('.' + r.host)) || null;
}

// The robot's browser and the retired sites (15 Nov 2026). The invariant: a retired host is never
// reached, and the robot never ACTS on a retired host's page.
//   1. BLOCK at the address lookup: Chrome is launched with a host-resolver rule per retired entry
//      (the host and everything under it resolve to nothing), so a navigation, click, redirect hop,
//      new tab, image or service-worker fetch there fails before a connection is made. No request is
//      intercepted, nothing passes through Node and the HTTP cache is untouched: every other site
//      the robot works on pays nothing for the block. (A context route was tried first: it turns on
//      interception for the whole context, disables the cache, and misses redirect hops.)
//   2. REPORT, passively: a main-frame navigation that failed on a retired host is recorded, so a step
//      that then fails says why in plain words. A run whose own work finished is NOT failed by it (a
//      click-out tab or a pre-load to a retired host): the ledger line carries retiredBlocked instead.
//   3. A backstop: a page whose main frame ever does land on a retired host is closed, and fails the
//      run, since a step may have been about to act on it.
// Neither listener can fail a run on its own: an error inside one goes on the ledger as
// retiredCheckError and is never thrown.
function retiredResolverRules() {
  return retiredSites().flatMap(r => [`MAP ${r.host} ~NOTFOUND`, `MAP *.${r.host} ~NOTFOUND`]).concat(testResolverRules());
}
// The launch arguments with the retired rules FIRST in --host-resolver-rules: an existing value is
// kept after them, never overwritten (Chrome takes the first rule that matches a name).
function withRetiredRules(args = []) {
  const flag = '--host-resolver-rules=';
  const rules = retiredResolverRules();
  const had = args.filter(a => String(a).startsWith(flag)).map(a => String(a).slice(flag.length)).filter(Boolean);
  return args.filter(a => !String(a).startsWith(flag)).concat(flag + rules.concat(had).join(', '));
}
function watchRetired(ctx, state) {
  const checkError = (e) => {
    try { ledger({ cmd: 'retired-check', retiredCheckError: String((e && e.message) || e).slice(0, 300) }); } catch { /* never thrown */ }
  };
  const watch = (page) => {
    try {
      page.on('requestfailed', (req) => {
        try {
          if (!req.isNavigationRequest() || req.frame() !== page.mainFrame() || !retiredSite(req.url())) return;
          state.hosts.add(hostOf(req.url()));
          if (!state.message) state.message = retiredRefusal(req.url());
        } catch (e) { checkError(e); }
      });
      page.on('framenavigated', (frame) => {
        try {
          if (frame !== page.mainFrame() || !retiredSite(frame.url())) return;
          state.hosts.add(hostOf(frame.url()));
          if (!state.landed) state.landed = retiredRefusal(frame.url());
          page.close().catch(checkError);
        } catch (e) { checkError(e); }
      });
    } catch (e) { checkError(e); }
  };
  try {
    ctx.on('page', watch);
    for (const page of ctx.pages()) watch(page);
  } catch (e) { checkError(e); }
}
// The plain refusal for a retired host, or '' for any other: what came off, when, why, and the route.
function retiredRefusal(hostOrUrl) {
  const r = retiredSite(hostOrUrl);
  if (!r) return '';
  const clip = (t) => String(t).trim().replace(/\.+$/, '');
  return `${hostOf(hostOrUrl)} came off the robot on ${r.since} (Kevin): ${clip(r.why)}. Instead: ${clip(r.instead)}.`;
}

function loadSites() {
  let extra = {};
  try { extra = JSON.parse(fs.readFileSync(SITES_FILE, 'utf8')); } catch { /* first run */ }
  // Per-host merge, not per-file: sites.json carries {label, login} written by
  // `login`, and a whole-entry override silently dropped the builtin's
  // loginUrl (found 4 Sep 2026 when Adobe vanished from the sign-in picker).
  const merged = Object.assign({}, BUILTIN_SITES);
  for (const [host, entry] of Object.entries(extra || {})) {
    merged[host] = Object.assign({}, BUILTIN_SITES[host] || {}, entry || {});
  }
  // A retired host is dropped after the merge, so no file can hold it on the list (15 Nov 2026).
  for (const host of Object.keys(merged)) if (retiredSite(host)) delete merged[host];
  return merged;
}

function hostAllowed(url) {
  let h;
  try { h = new URL(url).hostname.toLowerCase(); } catch { return false; }
  // AND, never OR: a retired host is refused even under a parent the list still holds (acturis.com).
  if (retiredSite(url)) return false;
  // An entry's own key, plus any host on its `hosts` list: one site whose sign-in door and app pages
  // sit on different hosts is ONE entry (Xero signs in at login.xero.com and works at go.xero.com).
  // Matched the same way as a key, so www. and a sub-domain of a listed app host count too.
  return Object.entries(loadSites()).some(([d, entry]) =>
    h === d || h.endsWith('.' + d) ||
    (Array.isArray(entry && entry.hosts) &&
     entry.hosts.some(a => typeof a === 'string' && a.trim() !== '' &&
       (h === a.trim().toLowerCase() || h.endsWith('.' + a.trim().toLowerCase())))));
}

// sites.json as written, without the builtins merged in. A missing file is an
// empty list; a file that will not parse THROWS, because rewriting it from one
// new entry would wipe every site already on it.
function readSitesFile() {
  let raw;
  try { raw = fs.readFileSync(SITES_FILE, 'utf8'); } catch (e) {
    if (e.code === 'ENOENT') return {};
    throw e;
  }
  return raw.trim() ? JSON.parse(raw) : {};                            // an empty file, as loadSites reads it
}

// A profile is a folder under PROFILE_ROOT, so a name that could climb out of
// it (a slash, a dot) is refused wherever a profile is chosen.
const PROFILE_NAME_RE = /^[a-z0-9][a-z0-9-]*$/i;

// What `login` writes on the allowlist (25 Sep 2026). Until now it wrote
// {label, login} and no sign-in page, so every site added that way (TopCashback,
// Evernote, Strava) was missing from the Robot sign-in app and from the daily
// keep-alive: once its login lapsed, only a Claude session could open it again.
// It also wrote the whole merged list, builtins included, into sites.json, where
// the copies then outranked any later change to a builtin.
//
// A sign-in on the MAIN profile records its page, so the app lists it for every
// sign-in after. A sign-in on any other profile never touches the entry's
// loginUrl: that field is the main profile's door, and the keep-alive tests it
// on the main profile. Utilita keeps one profile per flat and no top-level
// loginUrl for exactly that reason (utilita-balance.py), and its flats reach the
// app through the entry's `profiles` list instead.
// The registrable domain, by the same rule as agent-dispatch.py signin_domain:
// app.pingen.com -> pingen.com, www.topcashback.co.uk -> topcashback.co.uk.
function signinDomain(host) {
  const parts = String(host || '').toLowerCase().split('.').filter(Boolean);
  if (parts.length >= 3 && parts[parts.length - 1].length === 2 &&
      ['co', 'gov', 'org', 'ac', 'net', 'ltd', 'plc', 'me', 'sch', 'nhs'].includes(parts[parts.length - 2])) {
    return parts.slice(-3).join('.');
  }
  return parts.slice(-2).join('.');
}
// One platform domain hosts unrelated sign-ins (Gmail, Drive, AI Studio), so a
// sibling there is never the same site. Same list as agent-dispatch.py.
const SIGNIN_SHARED_DOMAINS = new Set(['google.com', 'google.co.uk', 'microsoft.com', 'live.com', 'office.com',
  'apple.com', 'amazon.com', 'amazon.co.uk', 'facebook.com', 'meta.com']);

// The entry a sign-in on HOST belongs to, resolved the way agent-dispatch.py
// signin_site_for resolves a task's sign-in line, so the app and the task
// side agree: its own entry or its nearest parent (www.tax.service.gov.uk is
// HMRC's), else a login site on the same registrable domain (evernote.com is
// www.evernote.com's), never on a shared platform domain.
function signinOwner(host, sites = loadSites()) {
  const parent = Object.keys(sites).filter(k => host === k || host.endsWith('.' + k))
    .sort((a, b) => b.length - a.length)[0];
  if (parent) return { key: parent, sibling: false };
  const dom = signinDomain(host);
  if (SIGNIN_SHARED_DOMAINS.has(dom)) return null;
  const sib = Object.keys(sites).find(k => sites[k] && sites[k].login && signinDomain(k) === dom);
  return sib ? { key: sib, sibling: true } : null;
}

function recordLoginSite(url, { label, profile, add } = {}) {
  let u;
  try { u = new URL(url); } catch { die(`${url} is not a web address.`); }
  if (u.username || u.password) die('that address carries a name or password in it. A sign-in page address never does.');
  const host = u.hostname.toLowerCase();
  // A retired site is never recorded, with or without `add`, and nothing is written (15 Nov 2026).
  const retired = retiredRefusal(host);
  if (retired) die(retired);
  const sites = loadSites();
  // The OWNING entry, not the exact host. Found in review: an exact-host match
  // made an HMRC or Loom sign-in, whose pages sit on www., write a second entry
  // without HMRC's shortSession, and the keep-alive would then have raised a
  // false HMRC task every morning.
  let found = signinOwner(host, sites);
  const kept = { host, changed: false };
  // A sibling is written only when Kevin adds it on purpose ("Add a new site",
  // `add`): from a task line its page would sit on a host its entry does not
  // allow, and a new entry would widen the allowlist to a whole domain on the
  // strength of one line (evernote.com beside www.evernote.com). A site with
  // flats (my.utilita.co.uk) settles every sibling, on any profile, always.
  if (found && found.sibling) {
    if (!add || Array.isArray(sites[found.key].profiles)) return kept;
    found = null;                                                      // www.youtube.com beside studio.youtube.com is its own site
  }
  const ownerKey = found ? found.key : null;
  const owner = ownerKey ? sites[ownerKey] : null;
  const onMain = (profile || 'default') === 'default' && !(owner && Array.isArray(owner.profiles));
  // A profile sign-in only ever adds a stranger, as before; a main-profile
  // sign-in also gives a login site with no page its page.
  if (onMain ? !!(owner && owner.login && owner.loginUrl) : !!owner) return kept;
  // A builtin that holds no login (gov.uk, Companies House search) stays that
  // way even when its own address is signed in at: it covers every host under
  // it, and making it a login site would pull strangers' task lines onto it.
  if (owner && !owner.login && ownerKey === host && BUILTIN_SITES[host]) {
    return Object.assign(kept, { note: `${host} is on the list as a read-only site, so the sign-in was not recorded.` });
  }
  // Only Kevin adds a site (review, a gap older than this change): a task line
  // naming a host nothing owns used to put that host on the list, and open the
  // window there, so a misled agent could steer his sign-in to a stranger.
  // Without `add`, only an existing login site is updated, and `login` REFUSES
  // to open anything else: the refusal is what the app shows him.
  if (!add && !(owner && owner.login)) {
    return Object.assign(kept, { refuse: `${host} is not on the robot's list, so no sign-in window was opened there. If you want the robots to use it, add it yourself with "Add a new site".` });
  }
  // An http page still opens (agents' lines take http too), but is never written.
  if (u.protocol !== 'https:') return Object.assign(kept, { note: `${url} is not https, so it was not recorded on the allowlist.` });
  // A parent that holds no login (gov.uk) is not turned into one: the new site
  // gets its own entry, and keeps any ancestor's short session (a GOV.UK service
  // signs in through One Login, which lapses in an hour; without the flag the
  // keep-alive raises a sign-in task for it every morning).
  const key = owner && (ownerKey === host || owner.login) ? ownerKey : host;
  // A bare platform domain would let the robot into every service under it
  // (google.com: Gmail, Drive). The service's own address is the site.
  if (SIGNIN_SHARED_DOMAINS.has(key)) {
    return Object.assign(kept, { note: `${key} holds many separate sign-ins, so it was not recorded. Add the exact service's address instead of ${key}.` });
  }
  // Short session from ANY ancestor: idam.companieshouse.gov.uk sits under
  // companieshouse.gov.uk, which has no flag, and under gov.uk, which has.
  const shortAbove = Object.keys(sites).some(k => k !== key && (key === k || key.endsWith('.' + k)) && sites[k].shortSession);
  const extra = readSitesFile();
  const entry = Object.assign({}, extra[key] || {});
  entry.label = entry.label || (key === ownerKey && owner.label) || label || host;
  entry.login = true;
  if (onMain) entry.loginUrl = url;
  if (key !== ownerKey && shortAbove) entry.shortSession = true;
  extra[key] = entry;
  fs.mkdirSync(path.dirname(SITES_FILE), { recursive: true });
  const tmp = SITES_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(extra, null, 2));
  fs.renameSync(tmp, SITES_FILE);
  return { host: key, changed: true };
}

// Every sign-in the Robot sign-in app can open (25 Sep 2026): one per login
// site with a sign-in page on the main profile, plus one per entry in a site's
// `profiles` list. Utilita is the case that needed it: each Duckworth flat is a
// separate Utilita login held in its own profile, the app only ever opened the
// main one, and the watcher's Slack line sent Kevin to an app that could not
// sign either flat back in.
// A profile entry that cannot be used is named in `problems`, never dropped in
// silence: a flat missing from the list reads exactly like a flat nobody set up.
function signinTargets(sites = loadSites(), problems = []) {
  const out = [];
  // " | " splits the app's fields and a line break splits its lines.
  const clean = s => String(s).replace(/[\r\n]+/g, ' ').replace(/\s*\|\s*/g, ' - ').trim();
  for (const [host, v] of Object.entries(sites)) {
    if (!v || !v.login) continue;
    if (v.loginUrl) out.push({ label: clean(v.label || host), host, url: v.loginUrl, profile: 'default' });
    for (const p of Array.isArray(v.profiles) ? v.profiles : []) {
      const name = String((p && p.profile) || '');
      if (!PROFILE_NAME_RE.test(name)) { problems.push(`${host}: profile "${name}" is not a plain folder name`); continue; }
      let h = '';
      try { h = new URL(p.loginUrl).hostname.toLowerCase(); } catch { /* reported just below */ }
      if (h !== host && !h.endsWith('.' + host)) {                    // a profile opens its own site only
        problems.push(`${host}: profile ${name} has no sign-in page on ${host}`);
        continue;
      }
      out.push({ label: clean(p.label || `${v.label || host} (${name})`), host, url: p.loginUrl, profile: name });
    }
  }
  return out;
}

// A refusal exits the process when run as a command, and THROWS when required
// as a module, so a test can assert on the refusal instead of having the test
// runner killed by the guard it is testing. Same message either way.
// While a browser page is open, a refusal throws instead of exiting, so withPage
// closes Chrome and keeps the session cookies before the process ends (review,
// 29 Sep 2026: process.exit skipped that finally, and Playwright then killed
// Chrome before it wrote them). main() prints the refusal with its exit code.
let openPages = 0;
// How many session cookies the last withPage run kept (the fallback `login` logs it).
let lastKept = 0;
// The retired hosts the last withPage run's browser was refused (15 Nov 2026), for its ledger lines.
let lastRetiredBlocked = [];
function die(msg, code = 1) {
  msg = hideSignToken(msg);
  if (require.main !== module || openPages > 0) {
    const e = new Error('BROWSER REFUSED: ' + msg);
    e.refusal = true;
    e.exitCode = code;
    throw e;
  }
  console.error('BROWSER REFUSED: ' + msg);
  process.exit(code);
}

// An Adobe signing link's token is a credential (anyone holding it can sign as Kevin): it never reaches a
// log, an error, a card or a screen (review of the Gmail door, 16 Oct 2026).
const hideSignToken = (t) => String(t).replace(/([?&](?:tsid|pid)=)[^&\s"'<>)]+/gi, '$1<hidden>');

function ledger(entry) {
  try {
    fs.mkdirSync(path.dirname(LEDGER), { recursive: true });
    const blocked = lastRetiredBlocked.length ? { retiredBlocked: lastRetiredBlocked } : {};
    fs.appendFileSync(LEDGER, hideSignToken(JSON.stringify(Object.assign({ at: new Date().toISOString() }, entry, blocked))) + '\n');
    return true;
  } catch (e) {
    // A ledger that cannot be written is a real problem, not a nicety: it is
    // the only record of what a browser did with Kevin's sessions.
    console.error('WARNING: browser ledger not written: ' + e.message);
    return false;
  }
}

// ── Credential guard ─────────────────────────────────────────────────────────
// Two independent checks, because either alone has a hole: a site can render a
// password box as type=text, and a value can be a secret on a field that looks
// innocent.
// `auth` covers Companies House's company authentication code (4 Sep 2026):
// it is the company's signature, Kevin enters it into his own WebFiling account
// once, and an agent never types it. In code, like the rest, not in a prompt.
const SECRET_NAME_RE = /pass(word|code)|secret|otp|2fa|mfa|cvv|card.?number|sort.?code|security.?(code|answer)|auth(entication)?.?code|token|api.?key/i;

// What a credential LOOKS LIKE as a value (18 Nov 2026). The value check used to run the field-NAME words above over
// the whole value as a bare substring. Episode 2187's Spotify description ("Add friction, such as a password after a
// set daily limit") was refused three times, and 2162's Facebook shares were refused because the YouTube link id
// 7CvvmiB_5rw holds "Cvv"; while a real key (sk-ant-..., an Airtable token) passed, because it holds none of the words.
// A value is refused for what it is, never for a word in a sentence:
const SECRET_SHAPES = [
  ['an API key', /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}/],
  ['a Stripe key', /\b[sr]k_(?:live|test)_[A-Za-z0-9]{16,}/],
  ['a GitHub token', /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})/],
  ['an Airtable token', /\bpat[A-Za-z0-9]{14}\.[a-f0-9]{32,}/],
  ['a Slack token', /\bxox[abposr]-[A-Za-z0-9-]{10,}/],
  ['a cloud key', /\b(?:AKIA[0-9A-Z]{16}\b|AIza[0-9A-Za-z_-]{35})/],
  ['a Google sign-in token', /\b(?:ya29\.[A-Za-z0-9_-]{20,}|1\/\/0[A-Za-z0-9_-]{20,})/],
  ['a GoHighLevel token', /\bpit-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i],
  ['a signed token', /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/],
  ['a private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
];

// Links and hashtags are copy, never a secret by their shape: a YouTube id, a playlist id, #UltraMarathon2026Challenge.
// (?<![\w.-]) rather than \b: \b fires at every hyphen and made this quadratic on a long value (review, 18 Nov 2026).
const COPY_NOT_SECRET_RE = /(?:https?:\/\/|www\.)\S+|(?<![\w.-])[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}\/\S*|#\w+/gi;

// A credential word labelling a value. "=" is code ("api_key=abc", "token = x"). After ":", "is", "was" or a dash it
// counts when the word after it is key-like ("Your OTP is 483920", "My password is Tr0ub4dor&3", "Password - Hunter22!"),
// and after ":" also when it is glued to the label or stands alone at the end of its line ("Password: correcthorsebattery").
// A sentence passes: "Turn on 2FA: always.", "Every token: earned", "OTP: never share it", "Token: 10,000 steps".
// "secret" alone is an everyday word ("The secret: consistency."): only glued "=", a run with a letter and a digit, or a
// lone run of 16 or more counts.
const CRED_LABEL_RE = /(pass(?:word|code)|otp|2fa|mfa|cvv|card.?number|sort.?code|security.?(?:code|answer)|auth(?:entication)?.?code|token|api.?key|secret)(\s*[:=]\s*|\s+(?:is|was)\s+|\s+[-–]\s+)(?=([^\n]{0,200}))/gi;   // 200: a capped look, so a long line stays linear
const keyLike = (w) => !/^\d{1,3}(?:,\d{3})+(?:\.\d+)?$/.test(w)
  && (/\d/.test(w) || /[^A-Za-z0-9.,;:!?'"()[\]-]/.test(w) || /[a-z][A-Z]/.test(w));

function labelledSecret(v) {
  for (const m of v.matchAll(CRED_LABEL_RE)) {
    const [, label, sepRaw, rest] = m;
    const sep = sepRaw.trim();
    const glued = sepRaw === sep;                                           // client_secret=abc, token:abc
    const word = (rest.trim().split(/\s+/)[0] || '').replace(/[.,;:!?)\]"']+$/, '');
    const alone = word.length > 0 && !/\s/.test(rest.trim());              // the only word left on its line
    if (/^secret$/i.test(label)) {
      if (glued && sep === '=') return true;
      if (word.length >= 8 && /[A-Za-z]/.test(word) && /\d/.test(word)) return true;
      if ((sep === ':' || sep === '=') && alone && word.length >= 16) return true;
      continue;
    }
    if (sep === '=') return true;
    if (word.length >= 4 && keyLike(word)) return true;
    if (sep === ':' && word.length >= 4 && glued) return true;
    if ((sep === ':' || /^(?:is|was)$/i.test(sep)) && alone && word.length >= 8) return true;   // "The WiFi password is sunflower"
  }
  return false;
}

function luhnCard(text) {
  // real card shapes only (Visa 4, Mastercard 51-55 and 22-27, Discover 6011/65/644-649 as 4-4-4-4; Amex 34/37 as 4-6-5),
  // one separator throughout: an Amazon order number (203-1234566-7654321) or a meter number is not one
  const re = /(?<![\d-])(?:(?:4\d{3}|5[1-5]\d{2}|2[2-7]\d{2}|6(?:011|5\d{2}|4[4-9]\d))([ -]?)\d{4}\1\d{4}\1\d{4}|3[47]\d{2}([ -]?)\d{6}\2\d{5})(?![\d-])/g;
  for (const m of text.matchAll(re)) {
    const d = m[0].replace(/\D/g, '');
    let sum = 0;
    for (let i = 0; i < d.length; i++) { let n = +d[d.length - 1 - i]; if (i % 2) { n *= 2; if (n > 9) n -= 9; } sum += n; }
    if (sum % 10 === 0) return true;
  }
  return false;
}

// A random key changes between lower case, capitals and digits at most characters; a long word does not
// ("TheUltimateUltraMarathon2026Challenge" changes 7 times in 37).
function looksRandom(run) {
  if (!(/[a-z]/.test(run) && /[A-Z]/.test(run) && /\d/.test(run))) return false;
  const cls = (c) => (/[a-z]/.test(c) ? 1 : /[A-Z]/.test(c) ? 2 : /\d/.test(c) ? 3 : 4);
  let changes = 0;
  for (let i = 1; i < run.length; i++) if (cls(run[i]) !== cls(run[i - 1])) changes++;
  return changes >= run.length / 3;
}

function secretValueReason(value) {
  const v = String(value === undefined || value === null ? '' : value).trim();
  if (!v) return '';
  for (const [why, re] of SECRET_SHAPES) if (re.test(v)) return why;
  if (labelledSecret(v)) return 'a labelled secret';
  const copy = v.replace(COPY_NOT_SECRET_RE, ' ');
  // one word that names a secret ("MyPassword123"), as the check always refused; a link is not a word
  if (!/\s/.test(v) && v.length <= 64 && copy === v && SECRET_NAME_RE.test(v)) return 'a secret-named word';
  if (luhnCard(copy)) return 'a card number';
  if (/\b[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}\b/.test(copy)) return 'an API key';   // ClickSend's shape
  if (/\b[0-9a-f]{40,}\b/i.test(copy)) return 'a long hex secret';
  for (const run of copy.match(/[A-Za-z0-9+/=]{32,}/g) || []) if (looksRandom(run)) return 'a long random string';
  return '';
}

async function assertNotCredential(page, selector, value) {
  const kind = await page.$eval(selector, el => ({
    type: (el.getAttribute('type') || '').toLowerCase(),
    name: [el.getAttribute('name'), el.getAttribute('id'), el.getAttribute('autocomplete'),
           el.getAttribute('aria-label')].filter(Boolean).join(' '),
  })).catch(() => null);
  if (!kind) die(`selector ${selector} matched nothing on the page`);
  if (kind.type === 'password') {
    die(`${selector} is a password field. Credentials are never automated at any trust level. ` +
        `Run: node scripts/agent-browser.js login --url <site>  and let Kevin sign in.`);
  }
  if (SECRET_NAME_RE.test(kind.name)) {
    die(`${selector} looks like a credential or payment field (${kind.name.trim()}). Refusing.`);
  }
  const why = secretValueReason(value);
  if (why) {
    die(`the value for ${selector} looks like a secret (${why}). Refusing.`);
  }
}

// ── Upload guard ─────────────────────────────────────────────────────────────
// An agent that can put ANY file from this Mac onto ANY allowlisted website is
// a data-exfiltration route wearing a productivity costume. The allowlist stops
// it reaching a bad site; this stops it sending a bad file to a good one.
//
// One directory, the same one send-email.py and send-letter.py post from, so
// there is a single place where "a file an agent may send outward" is decided.
// BOTH sides of the comparison must be realpath'd. On macOS /var/folders is a
// symlink to /private/var/folders, so realpath'ing only the FILE resolves it to
// /private/... while the directory stays /var/..., the prefix check fails, and a
// perfectly legitimate upload is refused. Caught by the test on the first run;
// send-email.py already did this correctly and this file did not.
function realpathOrResolve(p) {
  const abs = path.resolve(String(p).replace(/^~(?=$|\/)/, os.homedir()));
  try { return fs.realpathSync(abs); } catch { return abs; }
}

const UPLOAD_DIR = realpathOrResolve(process.env.AGENT_UPLOAD_DIR ||
  path.join(os.homedir(), 'knowledge-os', 'attachments'));
const UPLOAD_EXTENSIONS = new Set(['.pdf', '.png', '.jpg', '.jpeg']);
const UPLOAD_MAX_BYTES = 20 * 1024 * 1024;
// The Content Engine's own finished videos go up to Spotify for Creators through the wizard (9 Sep 2026). Only files it
// writes under attachments/content-engine may be video or audio, and only up to 2 GB; everything else keeps the
// document-only guard above, because that guard is the exfiltration control.
// Where a `download` step saves what it captured (13 Oct 2026, findings 20261013-agent-dispatch-859
// and 20261113-agent-dispatch-1302). A letter behind a DOWNLOAD PDF button and an Acturis schedule
// behind a script-driven link were both unreadable: the only download code in this file was Adobe's
// own, so a plan could click the link and save nothing. Saved OUT of the page, never back into
// UPLOAD_DIR: what a site hands the robot is not something the robot may then send.
const DOWNLOAD_DIR = realpathOrResolve(process.env.AGENT_DOWNLOAD_DIR ||
  path.join(os.homedir(), 'knowledge-os', 'downloads'));

const ENGINE_UPLOAD_DIR = path.join(UPLOAD_DIR, 'content-engine');
const ENGINE_EXTENSIONS = new Set(['.mp4', '.mp3', '.m4a']);
const ENGINE_MAX_BYTES = 2 * 1024 * 1024 * 1024;

function assertUploadable(files) {
  const list = (Array.isArray(files) ? files : [files]).filter(Boolean);
  if (!list.length) die('upload step needs a `file` (or `files`) path');
  return list.map((f) => {
    const abs = path.resolve(String(f).replace(/^~(?=$|\/)/, os.homedir()));
    if (!fs.existsSync(abs)) die(`upload file does not exist: ${abs}`);
    const resolved = fs.realpathSync(abs);
    if (!(resolved === UPLOAD_DIR || resolved.startsWith(UPLOAD_DIR + path.sep))) {
      die(`${resolved} is outside the attachments directory (${UPLOAD_DIR}). ` +
          'Agents upload only from there — write the file to it first.');
    }
    const ext = path.extname(resolved).toLowerCase();
    const engineFile = resolved.startsWith(ENGINE_UPLOAD_DIR + path.sep) && ENGINE_EXTENSIONS.has(ext);
    if (!UPLOAD_EXTENSIONS.has(ext) && !engineFile) {
      die(`upload type ${ext || '(none)'} is not allowed. Allowed: ` +
          `${[...UPLOAD_EXTENSIONS].sort().join(', ')} (video/audio only from ${ENGINE_UPLOAD_DIR})`);
    }
    const size = fs.statSync(resolved).size;
    const cap = engineFile ? ENGINE_MAX_BYTES : UPLOAD_MAX_BYTES;
    if (size > cap) die(`${path.basename(resolved)} is ${size} bytes — over the ${cap} cap`);
    return resolved;
  });
}

// ── Approval gate ────────────────────────────────────────────────────────────
// Asks the same script every other Airtable read goes through, so this gate and
// the approval loop can never disagree about what "Approved" means.
// `window` is set by `handover` alone: the one command that may open an approved robot form
// card, because it fills the form in a window Kevin finishes and never presses the final click.
// The padel approval (see 3. in the header): Kevin's Booked and paid for this exact booking version,
// with the Splitwise step claimed by the padel robot, approving that booking's expense and nothing
// else. Returns { ok, why } so it can be tested.
const PADEL_PAID_URL = 'https://padel.runpreneur.org.uk/api/robot/paid';
const PADEL_ROBOT_KEY_FILE = path.join(os.homedir(), '.config', 'od', 'padel_robot_key');
const PADEL_PLAYERS_FILE = path.join(os.homedir(), 'Projects', 'kevin-hq', 'padel', 'players.json');   // private: never in this repo
const PADEL_SAVE = "button.submit:has-text('Save')";
// The only clicks the expense form needs: open it, choose "equally", untick a member's row.
const PADEL_CLICK_RE = /^(text=Add an expense|text=equally|\.split_method\.equal \.person\[data-id='\d+'\] input\.share)$/;
const padelUnticked = (plan) => (plan.steps || []).filter((s) => s && s.do === 'click')
  .map((s) => /data-id='(\d+)'/.exec(String(s.selector))).filter(Boolean).map((m) => Number(m[1]));
// Why a plan is not this booking's Splitwise expense, or null. The description is the one
// scripts/padel-paid.mjs writes (tests/padel-paid.test.js proves the two agree).
function padelPlanProblem(plan, b, groupId, playerIds) {
  const steps = (plan && Array.isArray(plan.steps)) ? plan.steps : [];
  const desc = `${b.day}, ${b.venue && b.venue.short}, ${b.start}, ${b.minutes} min`;
  const total = (Number(b.pricePence) / 100).toFixed(2);
  for (const s of steps) {
    if (!s || !['goto', 'wait', 'click', 'fill', 'submit'].includes(s.do)) return `a padel plan may not "${s && s.do}"`;
    if (s.do === 'goto') {
      let host = '';
      try { host = new URL(s.url).hostname; } catch { host = ''; }
      if (host !== 'secure.splitwise.com') return `a padel plan goes to Splitwise only, not ${s.url}`;
      if (s.url !== `https://secure.splitwise.com/#/groups/${groupId}`) return `a padel plan opens the Padel group only, not ${s.url}`;
    }
    if (s.do === 'click' && !PADEL_CLICK_RE.test(String(s.selector))) return `a padel plan may not click ${s.selector}`;
  }
  const fills = steps.filter((s) => s.do === 'fill');
  const want = [['input.description', desc], ["input[placeholder='0.00']", total]];
  if (fills.length !== 2 || want.some(([sel, v]) => !fills.some((f) => f.selector === sel && String(f.value) === v))) return `a padel plan fills "${desc}" and ${total}, nothing else`;
  const submits = steps.filter((s) => s.do === 'submit');
  if (submits.length !== 1 || submits[0].selector !== PADEL_SAVE || steps[steps.length - 1] !== submits[0]) return 'a padel plan ends with one Save';
  if (padelUnticked({ steps }).some((id) => playerIds.includes(id))) return 'a padel plan may not untick a player';
  return null;
}
// Read in the signed-in browser before the first click: the group's members as Splitwise lists them.
// The plan must untick exactly the members who are not playing, and every player must be a member.
function padelMembersProblem(plan, groupText, playerIds) {
  let members = [];
  try {
    const m = String(groupText || '').match(/\{[\s\S]*\}/);
    members = ((JSON.parse(m ? m[0] : '{}').group || {}).members || []).map((x) => Number(x.id)).filter(Boolean);
  } catch { members = []; }
  if (!members.length) return 'could not read the Padel group in Splitwise';
  if (playerIds.some((id) => !members.includes(id))) return 'a player is not in the Padel group';
  const want = members.filter((id) => !playerIds.includes(id)).sort((x, y) => x - y);
  const got = padelUnticked(plan).sort((x, y) => x - y);
  if (JSON.stringify(want) !== JSON.stringify(got)) return `the plan unticks ${got.length} members, not the ${want.length} who are not playing`;
  return null;
}
async function padelApproval(slot, paidAt, plan, { fetchImpl = globalThis.fetch, keyFile = PADEL_ROBOT_KEY_FILE, playersFile = PADEL_PLAYERS_FILE } = {}) {
  if (!/^\d{4}-\d{2}-\d{2}\|\d{2}$/.test(String(slot || ''))) return { ok: false, why: `--padel-slot must look like 2026-11-03|19, got "${slot}"` };
  if (!paidAt) return { ok: false, why: '--padel-paid-at is required: the version of the booking the robot read' };
  let key;
  try { key = fs.readFileSync(keyFile, 'utf8').trim(); } catch { return { ok: false, why: `no padel robot key at ${keyFile}` }; }
  let body;
  try {
    const res = await fetchImpl(PADEL_PAID_URL, { headers: { 'X-Robot-Key': key }, signal: AbortSignal.timeout(20000) });
    if (res.status !== 200) return { ok: false, why: `the padel Worker answered ${res.status}` };
    body = await res.json();
  } catch (e) {
    return { ok: false, why: `could not read the padel booking (${e && e.name || 'error'})` };
  }
  const b = (body && Array.isArray(body.bookings) ? body.bookings : []).find((x) => x && x.slot === slot);
  if (!b) return { ok: false, why: `no paid padel booking waiting for ${slot}` };
  if (b.paidAt !== paidAt) return { ok: false, why: `the booking for ${slot} changed since the robot read it` };
  if (!b.splitwise || b.splitwise.state !== 'claimed') return { ok: false, why: `the Splitwise step for ${slot} is not claimed by the robot (${b.splitwise ? b.splitwise.state : 'none'})` };
  let who;
  try { who = JSON.parse(fs.readFileSync(playersFile, 'utf8')); } catch { return { ok: false, why: `no padel players file at ${playersFile}` }; }
  const groupId = who && who.splitwise_group && who.splitwise_group.id;
  const playerIds = (b.players || []).map((p) => Number(((who.players || {})[String(p.id)] || {}).splitwise_id));
  if (!groupId || !playerIds.length || playerIds.some((id) => !id)) return { ok: false, why: 'the players file does not give the group and every player\'s Splitwise id' };
  const problem = padelPlanProblem(plan, b, groupId, playerIds);
  if (problem) return { ok: false, why: problem };
  return { ok: true, outcome: "Approved (padel Booked and paid on Kevin's phone)", slot, padel: { groupId, playerIds } };
}

function assertApproved(taskId, { window = false } = {}) {
  if (!/^rec[A-Za-z0-9]{14}$/.test(taskId || '')) die(`--task must be an Airtable record id, got "${taskId}"`);
  let out;
  try {
    out = execFileSync('python3', [process.env.AGENT_OUTCOME_SCRIPT || path.join(REPO, 'scripts', 'agent-dispatch.py'), 'outcome', taskId],
                       { encoding: 'utf8', timeout: 60000 });
  } catch (e) {
    die(`could not read the approval state for ${taskId}: ${(e.stderr || e.message || '').toString().trim()}`);
  }
  let state;
  try { state = JSON.parse(out); } catch { die(`unreadable approval state for ${taskId}: ${out.slice(0, 200)}`); }
  const outcome = String(state.outcome || '');
  if (!/^Approved/.test(outcome)) {
    die(`task ${taskId} is not approved (Approval Outcome: ${outcome || 'not set'}). ` +
        `A form is submitted only after Kevin has seen the screenshot and tapped approve.`);
  }
  // A robot form card (3 Oct 2026, FORM_CARDS in scripts/agent_email_format.py) opens the window
  // and nothing else: the form is Kevin's to send, so `commit`, which presses submit, refuses it.
  if (window && state.window === true) {
    if (state.turn !== true) die(`task ${taskId} has no open Your turn step, so its window does not open.`);
    return state;
  }
  if (state.formCard) {
    die(`task ${taskId} is a robot form card: only the Your turn window opens it, and Kevin sends the form himself.`);
  }
  // A trial task is checked by Kevin and never carried out (2 Oct 2026): `outcome` names the
  // reason, from the same one list (TRIAL_AGENTS in scripts/agent_email_format.py) every other
  // door reads. `approved` is false for it too, and is checked so the two can never disagree.
  if (state.trial || state.approved === false) {
    die(`task ${taskId} is a trial task and no form is submitted for it: ${state.trial || 'the approval read says not approved'}.`);
  }
  return state;
}

// ── Session cookies must outlive the sign-in window ──────────────────────────
// Chrome deletes session-only cookies when it restarts, and GOV.UK One Login
// binds a sign-in to two of them (proven 4 Sep 2026: Kevin signed in three
// times in the plain window, the persistent One Login cookie was in the
// profile at the next launch, and WebFiling's sign-in request still asked
// for his email, password and code). WebFiling's own session cookie is
// session-only too. So after the window closes, every session-only cookie on
// an allowlisted host is made to last. Values are not read or changed; only
// the expiry flags are.
//
// HOW LONG (7 Oct 2026). Until today every one got ONE HOUR, One Login's own
// session length, on every site, after every robot run. Xero died 1h06m and
// 57m after Kevin's sign-ins, and GoHighLevel the same way: the robot itself
// cut short sessions the sites would have kept. Each cookie now lasts its
// site's `sessionCookieHours` (sites.json), else SESSION_COOKIE_HOURS. A site
// that ends its session sooner on its own servers (One Login) still ends it;
// this only stops the robot ending it first. ttlMs, when given, sets one
// length for every site (tests).
const SESSION_COOKIE_HOURS = 24;
function sessionCookieHours(entry) {
  const h = Number(entry && entry.sessionCookieHours);
  return Number.isFinite(h) && h > 0 ? h : SESSION_COOKIE_HOURS;
}
function persistSessionCookies(dir, ttlMs) {
  const db = path.join(dir, 'Default', 'Cookies');
  if (!fs.existsSync(db)) return 0;
  const { spawnSync } = require('child_process');
  const sites = loadSites();
  // The most specific entry first: a cookie on ewf.companieshouse.gov.uk takes that entry's
  // length, not gov.uk's. Each UPDATE touches only cookies still session-only, so the first
  // entry that matches a cookie decides it.
  const hosts = Object.keys(sites).sort((a, b) => b.length - a.length);
  // Chrome epoch: microseconds since 1601-01-01.
  const exp = (ms) => Math.round((Date.now() + ms) / 1000 + 11644473600) * 1000000;
  const quote = (h) => h.replace(/'/g, "''");
  const sql = hosts.map((d) => {
    const q = quote(d);
    const ms = ttlMs != null ? ttlMs : sessionCookieHours(sites[d]) * 60 * 60 * 1000;
    // A login site's own registrable domain too (review, 7 Oct 2026): www.edfenergy.com keeps its
    // cookies on .edfenergy.com, www.amazon.co.uk on .amazon.co.uk and login.xero.com on .xero.com,
    // and a session cookie there died at the next launch whatever the entry said. Only that one
    // parent, never its other sub-domains: those are other sites.
    const parent = signinDomain(d);
    const up = sites[d] && sites[d].login && parent && parent !== d ? ` OR host_key = '.${quote(parent)}' OR host_key = '${quote(parent)}'` : '';
    return `UPDATE cookies SET is_persistent = 1, expires_utc = ${exp(ms)} WHERE is_persistent = 0 AND (host_key = '${q}' OR host_key LIKE '%.${q}'${up});`;
  }).join(' ') + ' SELECT total_changes();';
  const r = spawnSync('sqlite3', [db, sql], { encoding: 'utf8' });
  if (r.status !== 0) { console.error('WARNING: session cookies not persisted: ' + (r.stderr || '').trim()); return 0; }
  return Number((r.stdout || '').trim()) || 0;
}

// The spare copy of the sign-ins (scripts/signin-store.js, 1 Dec 2026). Called with the profile free,
// before anything opens it. A wipe is mended here, so the step that follows finds its sign-ins; an
// ordinary look takes a spare now and then. It must never stop a step: a fault goes on the ledger.
function keepSignins(dir) {
  const profile = path.basename(dir);
  let r;
  try {
    const signinStore = require('./signin-store');          // here, so a missing file is a ledger line, never a dead robot
    r = signinStore.guard(dir, { signedInSince: (ms) => kevinSignedInSince(profile, ms) });
    if (r.state === 'restored' || r.state === 'wiped') ledger({ cmd: 'store-' + r.state, profile, ...r });
    else if (r.state !== 'none') signinStore.snapshot(dir);  // never over a wipe that stands unmended
  } catch (e) {
    r = { state: 'error', why: String((e && e.message) || e).slice(0, 200) };
    ledger({ cmd: 'store-error', profile, why: r.why });
  }
  return r;
}
// After Kevin's own window, and after its ledger line, so his sign-in is inside the spare and never
// "since" it. Not after a window opened on a wipe that could not be mended, or a file that
// could not be read: neither is a record of anything.
function spareAfterSignin(dir, before) {
  if (before && (before.state === 'wiped' || before.state === 'error')) return;
  try { require('./signin-store').snapshot(dir, { force: true }); } catch (e) {
    ledger({ cmd: 'store-error', profile: path.basename(dir), why: String((e && e.message) || e).slice(0, 200) });
  }
}
// Has Kevin signed in on PROFILE since MS?
function kevinSignedInSince(profile, ms) {
  for (const line of fs.existsSync(LEDGER) ? fs.readFileSync(LEDGER, 'utf8').split('\n') : []) {
    if (!line.includes('"login"')) continue;
    let r; try { r = JSON.parse(line); } catch { continue; }
    if (r.cmd === 'login' && (r.profile || 'default') === profile && Date.parse(r.at) > ms) return true;
  }
  return false;
}

// Signed out: a password box, GOV.UK One Login's own pages, or a URL that is
// still a door (WebFiling's oauthSignIn/seclogin, any /login-shaped path).
// Signed in: none of those, on a page of the site itself.
//
// A page that refuses the robot outright is a bot check too (1 Dec 2026): TopCashback's "403 ERROR ...
// Request blocked", Cloudflare's "Sorry, you have been blocked" and Airtable's "unusual traffic" page
// carry no password box, so all three read as signed in, in a browser that had never signed in anywhere.
//
// Nor a bot check (25 Sep 2026). Cloudflare's dashboard shows the robot
// "Performing security verification / Verify you are human" on its own
// address, with no password box, so it read as signed in: the Robot sign-in
// app opened no window, handed the task back, and the agent hit the same wall
// again. The robot never clicks one of these, and a sign-in does not remove
// it, so it is its own verdict: botCheck.
const BOT_CHECK_TITLE_RE = /^\s*just a moment/i;
const BOT_CHECK_TEXT_RE = /verify you are (?:a )?human|performing security verification|checking if the site connection is secure|checking your browser before accessing|make sure you(?:'|’)re not a robot|press (?:&|and) hold to confirm|verify it(?:'|’)s you\b[\s\S]{0,40}unusual traffic|sorry, you have been blocked|the request could not be satisfied\.?\s+request blocked/i;
function isBotCheck(text = '', title = '') {
  return BOT_CHECK_TITLE_RE.test(String(title || '')) || BOT_CHECK_TEXT_RE.test(String(text || '').slice(0, 2000));
}
// A challenge that clears on its own ("Just a moment..." for a few seconds)
// is not a wall. Give it up to maxMs before a verdict is taken (review,
// 25 Sep 2026); a page with no challenge costs one extra read.
async function settleBotCheck(page, maxMs = 15000) {
  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline) {
    let challenged;
    // A check that clears navigates the page, and a read at that instant throws
    // "Execution context was destroyed": that is the check clearing, never a
    // failure of the whole command (review, 25 Sep 2026). Look again.
    try { challenged = isBotCheck(await domText(page, 2000), await page.title()); } catch { challenged = true; }
    if (!challenged) return;
    await page.waitForLoadState('domcontentloaded', { timeout: 5000 }).catch(() => {});
    await page.waitForTimeout(2000);
  }
}
// A signed-out verdict read off a real sign-in page (a password box, a door address or GOV.UK
// One Login), not an error page or a slow load. The session line records it, and the Robot
// sign-in app trusts only these (agent-dispatch.py ledger_signed_out; review, 29 Sep 2026:
// BW Legal and Adobe show a password box on an ordinary address).
function onSigninPage(url, passwordFields, text = '', title = '', site) {
  const v = sessionVerdict(url, passwordFields, text, title, site);
  return !v.signedIn && !v.botCheck && (Number(passwordFields) > 0 || v.atDoor || v.atOneLogin);
}
// A door with nothing on it that says so (7 Oct 2026). GoHighLevel's check landed on
// app.gohighlevel.com/?logout=true and read "signed in" (5 and 6 Oct): no password box, no
// /login path, and that false "in" reset the sign-in count and raised a fresh card. Virgin
// Media's landed on its existing-customer page ("Sign in to see your bills"), and a sign-in
// wall was cleared twice on it. So these are signed out too:
//   - a sign-out address (logout, log-out, signout, sign-out, logoff, log-off);
//   - a page the site's entry names in `doorUrls` (host and path, exactly);
//   - when the check began anywhere but the site's own loginUrl (its `checkUrl`, or --url),
//     a landing on that loginUrl's host and path: the site sent the robot back to its door.
// `site` is { entry, start }: the allowlist entry and the address the check began on.
const SIGN_OUT_URL_RE = /(?:^|[^a-z])(?:log-?out|sign-?out|log-?off)(?:[^a-z]|$)/i;
// A PASSWORDLESS DOOR IS STILL A DOOR (finding 20261117-agent-dispatch-1340).
// portal.gascaresolutions.co.uk asks for an email address and emails a login
// code back: no password box, an ordinary address, no /login in the path. Every
// test above read "not a door", so `session` returned signedIn true while the
// page WAS the sign-in form, and on 17 Nov 2026 at 07:31 the wall-clearing
// check wrote BLOCKER CLEARED on a task whose sign-in had never happened. The
// robot then met the same wall again, which is the loop the SIGN-IN wall exists
// to stop.
//
// Read from the page's own words, not site by site: a one-time code by email is
// now an ordinary way to sign in, and the next site to use one would repeat
// this. The phrases are deliberately narrow — each one only makes sense on a
// door — because the cost of a false "signed out" is one sign-in prompt, and
// the cost of a false "signed in" is a cleared wall and a task that cannot
// move. A bare "Sign in" link in a nav bar, and a "Sign out" link, are NOT
// doors and must stay signed in; that is the control test.
// How much of the page the passwordless-door words are looked for in. ONE number: the session read takes this much
// text, and scripts/utilita-balance.py SIGNIN_TEXT_WINDOW must equal it (tests/utilita-balance.test.js reads both;
// review round 2 of finding 1340: the JS sliced 4000 while the Python mirror sliced 2000). 2000, not more: the Gas
// Care door's words sit 47 characters in, and a wider window reads more of a signed-in feed (an inbox preview saying
// "log in to view") as a door that no sign-in would ever clear (review of the re-ship, 19 Nov 2026).
const SIGNIN_TEXT_WINDOW = 2000;
// How much of the page a `signedInText` proof is looked for in. Wider than the door window on
// purpose: a door gives itself away in its first words, while the thing that proves an account
// page ("Application Keys") sits below a header, a nav and a cookie notice.
const PROOF_TEXT_WINDOW = 20000;
const SIGNIN_TEXT_RE = new RegExp([
  "(?:e-?mail|send|text) me a (?:login|log-?in|sign-?in|one-?time|security|access|verification) code",
  "(?:request|get) a (?:login|log-?in|sign-?in|one-?time|security) code",
  "we(?:'|’)?ll (?:e-?mail|send) you a (?:login|log-?in|one-?time|security|verification) code",
  "enter the (?:login |security |verification )?code we (?:e-?mailed|sent|have sent)",
  "sign in to (?:view|continue|access|your account)",
  "log in to (?:view|continue|access|your account)",
].join("|"), "i");
// The site has ended the session and says so in its title (AXA, 1 Dec 2026). Title only: a help page
// or a message list can mention a timeout in its text.
const ENDED_TITLE_RE = /^\s*(?:your )?session (?:has )?(?:timed out|expired)/i;
function hostAndPath(u) {
  try {
    const x = new URL(/^[a-z][a-z0-9+.-]*:/i.test(String(u)) ? String(u) : 'https://' + String(u));
    return x.hostname.toLowerCase().replace(/^www\./, '') + x.pathname.replace(/\/+$/, '').toLowerCase();
  } catch { return ''; }
}
// ANOTHER SITE'S SIGN-IN PAGE, HOLDING A TICKET BACK (29 Nov 2026). From 24 to 29 Nov every check of
// acrobat.adobe.com landed on auth.services.adobe.com/en_GB/index.html?callback=...redirect_uri=
// https://acrobat.adobe.com/...: Adobe's sign-in page, an email box first. No password box, no /login in
// the path, none of the passwordless words, so all 29 checks read "signed in". The Robot sign-in app
// believed them: Kevin's Sign in at 12:17 and 12:21 on 29 Nov opened no window, and the wall was written
// cleared on a session that had lapsed. A landing on ANOTHER host whose address names the host the check
// began on as the place to come back to is that other host's sign-in page: the site sent the robot away
// to sign in and is waiting for it to return. Read off every session line in the ledger to 29 Nov: each
// such landing (Adobe, Google, Spotify, Atlassian) was a sign-in page, and no signed-in landing had one.
const RETURN_PARAMS = 'redirect_uri|redirect_url|return_to|returnto|return_url|returnurl|continue|callback|next|goto|service|relaystate';
function bareHost(h) { return String(h || '').toLowerCase().replace(/^www\./, ''); }
function returnTicketTo(url, start) {
  let here = '', home = '';
  try { here = bareHost(new URL(String(url)).hostname); home = bareHost(new URL(String(start)).hostname); } catch { return ''; }
  if (!here || !home || here === home) return '';
  const re = new RegExp(`(?:^|[?&#])(?:${RETURN_PARAMS})=https?://(?:www\\.)?`
    + home.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?=[/?#:&]|$)', 'i');
  // Decoded a layer at a time (Adobe's return address sits inside a callback inside a callback), and
  // looked for at every layer. Leniently: one stray "%" a strict decode refuses must not hide the rest
  // of the address (review of this change: "...&state=%ZZ" turned the rule off).
  let s = String(url);
  for (let i = 0; i < 5; i++) {
    if (re.test(s)) return home;
    const next = s.replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) => { try { return decodeURIComponent(run); } catch { return run; } });
    if (next === s) break;
    s = next;
  }
  return '';
}
function doorLanding(url, site) {
  if (SIGN_OUT_URL_RE.test(String(url || ''))) return 'a sign-out address';
  const here = hostAndPath(url);
  const entry = (site && site.entry) || {};
  if (!here) return '';
  if ((Array.isArray(entry.doorUrls) ? entry.doorUrls : []).some(d => hostAndPath(d) === here)) return "one of the site's doorUrls";
  const login = entry.loginUrl ? hostAndPath(entry.loginUrl) : '';
  if (login && site && site.start && hostAndPath(site.start) !== login && here === login) return "the site's own sign-in page";
  const back = site && site.start ? returnTicketTo(url, site.start) : '';
  if (back) return `another site's sign-in page, holding a return address to ${back}`;
  return '';
}
// PROOF, NOT THE ABSENCE OF A PASSWORD BOX (finding 20261116-agent-dispatch-1331, 18 Nov 2026).
// Every test above answers "is this a door?", so a page that is neither a door nor the account
// reads as signed in: developer.ebay.com's public home page did, four days running, while
// /my/keys redirected to /signin. A site whose entry carries `signedInText` must SHOW one of
// those phrases before the verdict is signed in. It is not treated as a door: a page that proves
// nothing is not a sign-in form, and claiming it was one would have the Robot sign-in app record
// a sign-in that never happened. The phrases are matched case-insensitively on the page's text.
function signedInProof(entry, text) {
  const want = (entry && Array.isArray(entry.signedInText)) ? entry.signedInText.filter(Boolean) : [];
  if (!want.length) return '';
  const hay = String(text || '').toLowerCase();
  return want.some(w => hay.includes(String(w).toLowerCase())) ? ''
    : `the page did not show the account (looked for ${want.map(w => JSON.stringify(w)).join(' or ')})`;
}
// DOES THE CHECK PROVE ANYTHING? (1 Dec 2026, Kevin: "I'm not convinced some of the information that
// the AI presents to me is accurate".) Every test above looks for a door, so a site whose check begins
// on a public page reads signed in whoever asks. Proved by asking: the same 54 checks run in a browser
// that had never signed in anywhere read 20 of the 23 "signed in" sites as signed in too (PayPal,
// Airtable, TikTok, Google Photos on its advert page). So a signed-in verdict is compared with that
// control: the site's own check, run in an empty throwaway browser. When the empty browser reads signed
// in too, the verdict proves nothing and carries `unproven`. signedIn itself is left as it was, so a
// caller that does not know the word behaves as before; one that does never treats it as a yes.
// Only the 06:40 keep-alive runs a control (`session --control`), a fortnight apart or when the check
// changes, and it is kept beside the sign-ins. Every other caller reads what is kept and waits for
// nothing: with no control on file it behaves as it always did. An empty browser that met an error, a
// bot check or no answer saw nothing to compare with, so it is not kept and proves nothing.
const CONTROL_DAYS = 14;
const CONTROL_MS = Number(process.env.AGENT_BROWSER_CONTROL_MS) || 60000;      // env: tests only
const CONTROL_WHY = 'an empty browser reads this page as signed in too, so the check proves nothing';
function controlsFile() { return path.join(PROFILE_ROOT, 'controls.json'); }
function controlSig(entry, start) {
  const e = entry || {};
  return JSON.stringify([start, e.loginUrl || '', e.sessionWalk || [], e.signedInText || [], e.doorUrls || []]);
}
function readControls() { try { return JSON.parse(fs.readFileSync(controlsFile(), 'utf8')) || {}; } catch { return {}; } }
// `any` takes one of any age: a caller that cannot run another never falls back to believing the page.
function storedControl(site, entry, start, now = Date.now(), any = false) {
  const c = readControls()[`${site} ${start}`];
  return c && c.sig === controlSig(entry, start) && (any || now - Date.parse(c.at) < CONTROL_DAYS * 86400000) ? c : null;
}
// Run the site's own check in an empty browser. { reads: 'in' | 'out' } or { error }.
function runControl(site, entry, start) {
  const { spawnSync } = require('child_process');
  // A control killed part way (its caller timed out) leaves its folder behind: swept here, an hour old.
  for (const n of fs.readdirSync(os.tmpdir())) {
    const f = path.join(os.tmpdir(), n);
    try { if (n.startsWith('od-control-') && Date.now() - fs.statSync(f).mtimeMs > 3600000) fs.rmSync(f, { recursive: true, force: true }); } catch { /* another run took it */ }
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'od-control-'));
  try {
    const r = spawnSync(process.execPath, [__filename, 'session', '--site', site, '--url', start], {
      // SIGKILL: a child asked politely mid-check swallowed it and waited for ever (312 s, review 1 Dec 2026).
      encoding: 'utf8', timeout: CONTROL_MS, killSignal: 'SIGKILL',
      env: Object.assign({}, process.env, { AGENT_BROWSER_PROFILE_ROOT: root, AGENT_BROWSER_SITES_FILE: SITES_FILE,
        AGENT_BROWSER_LEDGER: path.join(root, 'ledger.jsonl'), AGENT_BROWSER_CONTROL: '1' }) });
    if (r.status !== 0) return { error: (r.stderr || String(r.error || 'the control did not run')).trim().slice(-200) };
    const d = JSON.parse(r.stdout);
    if (d.botCheck) return { error: 'a bot check stopped the empty browser' };
    if (d.signedIn && d.unproven) return { error: String(d.unproven) };   // signed out is an answer, whatever it lacked
    return { reads: d.signedIn ? 'in' : 'out' };
  } catch (e) {
    return { error: String((e && e.message) || e).slice(0, 200) };
  } finally {
    // Its Chrome may still be writing: that must not cost the verdict. The sweep above takes what is left.
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }); } catch (e) { console.error('WARNING: ' + root + ' was not removed: ' + e.message); }
  }
}
// Why a signed-in verdict proves nothing, or ''. `run` is null for a caller that may not wait.
function controlUnproven(site, entry, start, run = runControl, now = Date.now()) {
  let c = storedControl(site, entry, start, now, !run);
  if (!c) {
    if (!run) return '';
    const got = run(site, entry, start);
    if (got.error) return 'the empty-browser control proved nothing (' + got.error + ')';
    c = { sig: controlSig(entry, start), at: new Date(now).toISOString(), reads: got.reads };
    try {
      const all = Object.assign(readControls(), { [`${site} ${start}`]: c });
      const tmp = `${controlsFile()}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(all, null, 1), { mode: 0o600 });
      fs.renameSync(tmp, controlsFile());
    } catch (e) { console.error('WARNING: the control read was not kept: ' + e.message); }
  }
  return c.reads === 'in' ? CONTROL_WHY : '';
}
function sessionVerdict(url, passwordFields, text = '', title = '', site) {
  let host = '';
  try { host = new URL(url).hostname.toLowerCase(); } catch { host = ''; }
  let door = doorLanding(url, site);
  // The passwordless door (finding 20261117-agent-dispatch-1340). It is a door,
  // so it rides on atDoor and onSigninPage reads it as the sign-in page — a
  // signed-out verdict the Robot sign-in app will act on, which is the point:
  // the old answer was "signed in", and nothing acted on that at all.
  if (!door && SIGNIN_TEXT_RE.test(String(text || '').slice(0, SIGNIN_TEXT_WINDOW))) {
    door = 'a sign-in form that emails a login code (no password box)';
  }
  if (!door && ENDED_TITLE_RE.test(String(title || ''))) door = "the site's session-ended page";
  const atDoor = /oauthSignIn|seclogin|\/(?:log-?in|log-?on|login-?page|sign-?in|auth)(?:\/|\?|$)/i.test(url) || !!door;
  const atOneLogin = /(^|\.)account\.gov\.uk$/i.test(host);
  const botCheck = isBotCheck(text, title);
  const unproven = botCheck ? '' : signedInProof(site && site.entry, text);
  return { signedIn: Number(passwordFields) === 0 && !atOneLogin && !atDoor && !botCheck && !unproven,
           atDoor, atOneLogin, botCheck,
           ...(door ? { door } : {}), ...(unproven ? { unproven } : {}) };
}

// ── Browser ──────────────────────────────────────────────────────────────────
// The robot profile can be open in ONE place: a sign-in window or a headless
// run, never both (Chromium's profile lock, an opaque error). Poll until it is
// free, for up to maxMs, then die with the caller's message.
// Every process holding the profile, as command lines. The plain sign-in window
// is the one without --headless: an agent's headless Chrome on the same profile
// must never be mistaken for Kevin's window (review, 25 Sep 2026).
function profileProcs(dir) {
  const { spawnSync } = require('child_process');
  const out = spawnSync('ps', ['-axww', '-o', 'command='], { encoding: 'utf8' }).stdout || '';
  const flag = `--user-data-dir=${dir}`;
  return out.split('\n').filter(l => l.split(/\s+/).includes(flag) || l.includes(flag + ' '));
}
// Only the BROWSER process counts: a headless Chrome's renderer and utility
// helpers carry the profile but not --headless, so judging every line took an
// agent's browser for Kevin's window (review, 25 Sep 2026). Helpers carry --type=.
function plainWindowOpen(dir) { return profileProcs(dir).some(l => !/\s--type=/.test(l) && !/\s--headless\b/.test(l)); }
async function waitForProfile(dir, maxMs, message) {
  const busy = () => profileProcs(dir).length > 0;
  if (!busy()) return;
  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 2000));
    if (!busy()) return;
  }
  die(message);
}

// ── Kevin's sign-in comes first (25 Sep 2026) ────────────────────────────────
// A sign-in window and an agent share this one profile. While an agent filled
// the RightSure form, step after step, the profile was almost never free: the
// sign-in waited, caught a gap, and the agent's next step and Kevin's window
// fought for the lock (Chrome's icon flicking on and off, nothing opening), or
// it gave up after three minutes telling him to quit a Chrome he did not have.
// So a sign-in takes a HOLD: no new agent step starts while it stands, the
// step in flight finishes, and then his window opens. The hold ends when his
// window closes, and on its own after HOLD_MAX_MS or when its process is gone.
const HOLD_MAX_MS = 20 * 60 * 1000;
const holdPath = (dir) => dir + '.signin-hold';
function signinHoldActive(dir, now = Date.now()) {
  let h;
  try { h = JSON.parse(fs.readFileSync(holdPath(dir), 'utf8')); } catch { return false; }
  if (!h || !h.at || now - h.at > HOLD_MAX_MS) return false;
  if (h.pid) { try { process.kill(h.pid, 0); } catch { return false; } }
  return true;
}
// `by` names a hold that is not Kevin's (the robot's own refresh window), so a waiting step says so.
function takeSigninHold(dir, by) { fs.writeFileSync(holdPath(dir), JSON.stringify(Object.assign({ pid: process.pid, at: Date.now() }, by ? { by } : {}))); }
function holdBy(dir) { try { return JSON.parse(fs.readFileSync(holdPath(dir), 'utf8')).by || null; } catch { return null; } }
// Only the sign-in that took the hold removes it: a second sign-in's hold is
// never lifted by the first one ending.
function releaseSigninHold(dir) {
  try {
    const h = JSON.parse(fs.readFileSync(holdPath(dir), 'utf8'));
    if (h && h.pid && h.pid !== process.pid) return;
    fs.unlinkSync(holdPath(dir));
  } catch { /* already gone, or unreadable and so already inactive */ }
}
// A hold this process took (Kevin's turn window) never makes its own launch wait.
function holdIsMine(dir) {
  try { return JSON.parse(fs.readFileSync(holdPath(dir), 'utf8')).pid === process.pid; } catch { return false; }
}
async function waitForSigninHold(dir) {
  if (!signinHoldActive(dir) || holdIsMine(dir)) return;
  console.error(holdBy(dir) === 'refresh'
    ? `WAITING: the robot has a site open in a sign-in window on its profile (${path.basename(dir)}) for about a minute. This step starts when it closes.`
    : `WAITING: Kevin is signing in on the robot profile (${path.basename(dir)}). This step starts when he closes that window (at most ${HOLD_MAX_MS / 60000} minutes).`);
  const deadline = Date.now() + HOLD_MAX_MS;
  while (signinHoldActive(dir) && Date.now() < deadline) await new Promise(r => setTimeout(r, 2000));
}

// ── A site the robot signs itself back in to (2 Oct 2026) ───────────────────
// Kevin: "When I click on the link for Amazon, it's already logged in." Amazon
// sent the robot's own browser to /ap/signin on 7 mornings of 7, while the
// plain window the Robot sign-in app opened showed order history every time
// with no password asked, and for a few hours afterwards the robot's browser
// was let in too. Proved 2 Oct 2026, 20:13Z: signed out in the robot's
// browser; the same plain window opened for 20 seconds with nobody touching
// it; signed in again. So for a site marked selfRefresh the robot opens that
// window itself. It types nothing and clicks nothing: a site that wants a
// password stays signed out and is asked for in the usual way.
const SELF_REFRESH_MS = 20000;
// Every process with its parent and command line.
function processTable() {
  const { spawnSync } = require('child_process');
  return (spawnSync('ps', ['-axww', '-o', 'pid=,ppid=,command='], { encoding: 'utf8' }).stdout || '').split('\n')
    .map(l => l.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/)).filter(Boolean)
    .map(m => ({ pid: Number(m[1]), ppid: Number(m[2]), line: m[3] }));
}
// The window plainRefresh opened, and only that one: its browser process carries
// the refresh's own marker switch. The `open` launcher carries the same words
// for a moment and is not the window; Chrome's helpers carry --type=. Review,
// 2 Oct 2026: counting every process on the profile killed a robot that
// launched in the same second, and called the launcher "the window opened".
function isRefreshWindowLine(line, marker) {
  const words = String(line).split(/\s+/);
  return words.includes(marker) && !/^(\/usr\/bin\/)?open$/.test(words[0]) && !words.some(w => w.startsWith('--type='));
}
function refreshWindowPids(marker, table = processTable()) {
  return table.filter(p => isRefreshWindowLine(p.line, marker)).map(p => p.pid);
}
function alive(pid) { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } }
function openPlainWindow(dir, url, marker) {
  const { spawn } = require('child_process');
  // -g: in the background, so it never takes the screen from whoever is at the Mac.
  // The marker is a switch Chrome ignores; it is how this window, and no other, is found and closed.
  spawn('open', ['-g', '-na', 'Google Chrome', '--args', `--user-data-dir=${dir}`,
    '--use-mock-keychain', '--no-first-run', marker, url], { stdio: 'ignore' }).unref();
}
// Closes the window whatever happens to this process (review, 2 Oct 2026: a
// caller's timeout landing in the 20 seconds left the window open, and every
// robot step on the profile then waited ten minutes and died). The shell forks
// the real watchdog and exits, so it belongs to launchd and survives anything
// that kills node with its children, as Chrome (started by `open`) does. It is
// never cancelled: on every normal path the window is already gone and it
// finds nothing; on a path where the window opens late, it is what closes it.
// The marker reaches it through the environment, so no shell's own command
// line matches it, and the pattern ends at a word boundary.
function startWatchdog(marker, afterMs) {
  const { spawn } = require('child_process');
  spawn('/bin/sh', ['-c', '( sleep "$OD_WAIT"; pkill -TERM -f -- "$OD_MARK( |$)"; sleep 10; pkill -KILL -f -- "$OD_MARK( |$)" ) >/dev/null 2>&1 &'],
    { detached: true, stdio: 'ignore', env: Object.assign({}, process.env, { OD_WAIT: String(Math.ceil(afterMs / 1000)), OD_MARK: marker }) }).unref();
}
// Opens URL in a plain Chrome window on the profile, leaves it for lingerMs and
// closes it. { ok } when the window opened and closed; { ok: false, why } when
// it did not run. Whether the site let the robot back in is the caller's next
// read, never this function's claim.
async function plainRefresh(dir, url, opts = {}) {
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  const ms = (k, dflt) => (opts[k] != null ? opts[k] : dflt);
  const open = opts.open || openPlainWindow;
  const lingerMs = ms('lingerMs', Number(process.env.AGENT_BROWSER_REFRESH_MS) || SELF_REFRESH_MS);
  if (!opts.open && !fs.existsSync('/Applications/Google Chrome.app')) return { ok: false, why: 'Google Chrome is not installed' };
  const theirs = () => signinHoldActive(dir) && !holdIsMine(dir);
  const SIGNING_IN = 'a sign-in window is already open on this profile';
  // Kevin's own sign-in comes first, and his window is never this function's to close.
  if (theirs()) return { ok: false, why: SIGNING_IN };
  const marker = `--od-refresh=${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  // The hold first, then a pause and a wait, as `login` does: no new robot step
  // starts, and a step that passed its last check a moment ago shows itself.
  takeSigninHold(dir, 'refresh');
  const release = () => { if (holdIsMine(dir)) releaseSigninHold(dir); };
  process.on('exit', release);
  try {
    await sleep(ms('settleMs', 3000));
    const free = Date.now() + ms('freeMs', 20000);
    for (;;) {
      // A sign-in Kevin starts while this waits takes the hold over: his comes first.
      if (!holdIsMine(dir)) return { ok: false, why: SIGNING_IN };
      if (!profileProcs(dir).length) break;
      if (Date.now() > free) return { ok: false, why: 'the profile is in use' };
      await sleep(250);
    }
    const openMs = ms('openMs', 10000), closeMs = ms('closeMs', 15000);
    startWatchdog(marker, ms('watchdogMs', openMs + lingerMs + closeMs + 10000));
    open(dir, url, marker);
    const opened = Date.now() + openMs;
    let pids = [];
    while (!(pids = refreshWindowPids(marker)).length && Date.now() < opened) await sleep(250);
    if (!pids.length) return { ok: false, why: 'the window did not open' };
    await sleep(lingerMs);
    // Ask it to quit, so it writes its cookies; only a window that will not go is killed.
    pids = refreshWindowPids(marker);
    for (const pid of pids) { try { process.kill(pid, 'SIGTERM'); } catch { /* already gone */ } }
    const closed = Date.now() + closeMs;
    while (pids.some(alive) && Date.now() < closed) await sleep(250);
    let forced = false;
    if (pids.some(alive)) {
      // A window left open blocks every robot step on the profile for ten minutes each.
      forced = true;
      const mine = new Set(pids);
      for (const p of processTable()) if (mine.has(p.pid) || mine.has(p.ppid)) { try { process.kill(p.pid, 'SIGKILL'); } catch { /* already gone */ } }
      const dead = Date.now() + 5000;
      while (pids.some(alive) && Date.now() < dead) await sleep(250);
    }
    if (pids.some(alive)) return { ok: false, why: 'the window would not close' };
    persistSessionCookies(dir);
    return forced ? { ok: true, forced: true } : { ok: true };
  } finally {
    release();
    process.removeListener('exit', release);
  }
}
// The allowlist entry that owns URL when it is one the robot can sign itself back in to.
function selfRefreshEntry(url, sites = loadSites()) {
  let h;
  try { h = new URL(url).hostname.toLowerCase(); } catch { return null; }
  const key = Object.keys(sites).filter(d => h === d || h.endsWith('.' + d)).sort((a, b) => b.length - a.length)[0];
  const entry = key ? sites[key] : null;
  return entry && entry.selfRefresh && entry.loginUrl ? entry : null;
}
// run() reads a page and returns { url, passwordFields, text, title, ... }. When
// that read is a sign-in page and the site is marked selfRefresh, the plain
// window is opened once and the read is taken again. One retry, never a loop.
// noted(result) is told what the refresh did the moment it is known, so the
// ledger has it even if the second read then fails.
async function withSelfRefresh(entry, dir, run, refresh = plainRefresh, noted = () => {}) {
  const first = await run();
  if (!entry || !entry.selfRefresh || !entry.loginUrl) return first;
  // The read's own verdict when it carries one (`session` judges with the site's doors); else judged here.
  const atDoor = typeof first.signinPage === 'boolean' ? first.signinPage : onSigninPage(first.url, first.passwordFields, first.text, first.title);
  if (!atDoor) return first;
  const r = await refresh(dir, entry.loginUrl);
  if (!r.ok) { noted('not run: ' + r.why); return Object.assign(first, { selfRefresh: 'not run: ' + r.why }); }
  noted('ran');
  let res;
  try {
    res = await run();
  } catch (e) {
    // The first read stands, and says why there is no second one: never a silent loss.
    return Object.assign(first, { selfRefresh: 'ran, then the second read failed: ' + String(e && e.message || e).slice(0, 200) });
  }
  const v = sessionVerdict(res.url, res.passwordFields, res.text, res.title);
  // Signed back in means a page of the site itself; an error page has no password box either.
  let onSite = false;
  try { onSite = signinDomain(new URL(res.url).hostname) === signinDomain(new URL(entry.loginUrl).hostname); } catch { onSite = false; }
  const outcome = v.signedIn && onSite ? 'signed back in' : v.botCheck ? 'ran, then met a bot check'
    : onSigninPage(res.url, res.passwordFields, res.text, res.title) ? 'ran, still signed out' : 'ran, the page did not settle';
  return Object.assign(res, { selfRefresh: outcome });
}

async function withPage(profile, headed, fn) {
  // Resolution chain rather than one hardcoded path: node walks parent
  // directories, so a worktree under .claude/worktrees/ finds the main
  // checkout's node_modules without the script having to know it is in one.
  let chromium;
  const tried = [];
  for (const mod of ['playwright-core', '@playwright/test',
                     path.join(REPO, 'node_modules', 'playwright-core')]) {
    try { ({ chromium } = require(mod)); break; } catch (e) { tried.push(mod); }
  }
  if (!chromium) die(`playwright not found (tried: ${tried.join(', ')}). Run npm install in ${REPO}.`);
  const dir = path.join(PROFILE_ROOT, profile || 'default');
  fs.mkdirSync(dir, { recursive: true });
  // Kevin's sign-in first: never start a step while he holds the profile,
  // checked again after the profile wait, just before the launch.
  for (;;) {
    await waitForSigninHold(dir);
  // The `login` window is a plain Chrome holding this same profile. Launching
  // on top of it trips Chromium's profile lock with an opaque error, and the
  // 30-minute hand-back poller can easily fire while Kevin is still signing in
  // (4 Sep 2026). Say what is actually happening instead.
  // Wait for it rather than fail (8 Sep 2026): the Robot sign-in app opens
  // the waiting sites one after another, a chain of a few minutes, and a
  // scheduled slot that dies the instant it meets that window loses its run.
    await waitForProfile(dir, 10 * 60 * 1000,
      `the profile at ${dir} is open in a sign-in window. Kevin has not quit it yet (Cmd+Q); try again afterwards.`);
    if (!signinHoldActive(dir) || holdIsMine(dir)) break;
  }
  // Prefer Kevin's installed Google Chrome over Playwright's bundled test build
  // (2 Sep 2026). The bundled Chromium announces itself as automated
  // (navigator.webdriver = true, "controlled by automated test software"),
  // and Evernote's login refused Kevin's own valid credentials in it while the
  // same credentials worked in his real Chrome. Real Chrome with the
  // automation switch off is what a person's browser looks like, and the
  // existing sessions (Loom, TopCashback) survived the switch on a copied
  // profile before this landed. Falls back to the bundled build when Chrome is
  // absent, so an unattended run never dies on a missing app.
  const launch = {
    headless: !headed,
    viewport: { width: 1280, height: 900 },
  };
  if (fs.existsSync('/Applications/Google Chrome.app')) {
    launch.channel = 'chrome';
    launch.ignoreDefaultArgs = ['--enable-automation'];
  }
  launch.args = withRetiredRules(launch.args);                         // the retired sites never resolve
  keepSignins(dir);                                                    // a wipe is mended before Chrome opens the file
  const ctx = await chromium.launchPersistentContext(dir, launch);
  openPages++;
  const retired = { message: '', landed: '', hosts: new Set() };
  lastRetiredBlocked = [];
  try {
    watchRetired(ctx, retired);
    await ctx.addInitScript(() => {
      Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
    });
    const page = ctx.pages()[0] || await ctx.newPage();
    // A step that met a retired host says so in plain words, never as a closed page or net::ERR_.
    // Only a FAILURE is put down to a retired host (a retired page that loaded and was closed, or a
    // navigation that met the block), and then that wins over the raw error it caused. A run whose
    // own work finished stands, with the blocked hosts on its ledger line.
    let out;
    try { out = await fn(page, ctx); } catch (e) {
      if (retired.landed || retired.message) die(retired.landed || retired.message);
      throw e;
    }
    if (retired.landed) die(retired.landed);
    return out;
  } finally {
    lastRetiredBlocked = [...retired.hosts];
    openPages--;
    await ctx.close().catch(() => {});
    // A site can replace its session cookie during the step, and the new one is
    // session-only: Chrome deletes it at the next launch, and the robot is signed
    // out. Kevin's sign-in window already makes these last (persistSessionCookies);
    // the robot's own runs did not. 29 Sep 2026: WebFiling was signed in on the
    // pickup's first two looks after Kevin's 00:30 sign-in (a cookie rewritten
    // during the second) and signed out on the third, three minutes later, with
    // only browser restarts in between; the same drop on 9 Sep ("one-use session").
    lastKept = persistSessionCookies(dir);
  }
}

async function shoot(page, out) {
  if (!out) return null;
  fs.mkdirSync(path.dirname(out), { recursive: true });
  await page.screenshot({ path: out, fullPage: true });
  return out;
}

// Some sites disable `eval` (American Express monkeypatches it to throw, found
// 18 Sep 2026). That takes out page.evaluate AND every Playwright locator
// helper, because they all ride on the same injected UtilityScript. Both
// `session` and `read` died on it with "eval is disabled", so the robot could
// hold a live AmEx session and still not read a word of it, which defeats the
// point of holding the session at all.
//
// page.content() goes through CDP and is untouched, so fall back to the HTML.
// The fallback is deliberately narrow: it triggers ONLY on an eval/CSP refusal
// and rethrows anything else, because a silent fallback would turn a real page
// error into plausible-looking text.
const EVAL_BLOCKED = /eval is disabled|unsafe-eval|Content Security Policy|EvalError/i;

async function domText(page, limit) {
  try {
    return await page.evaluate(n => document.body.innerText.slice(0, n), limit);
  } catch (err) {
    if (!EVAL_BLOCKED.test(String(err && err.message))) throw err;
    const html = await page.content();
    return html
      .replace(/<(script|style|noscript|svg|head)[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&')
      .replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/&#39;|&apos;/gi, "'")
      .replace(/&quot;/gi, '"').replace(/&pound;/gi, '£')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, limit);
  }
}

// The text of each frame on the page (finding 20261120-agent-dispatch-1386): a council form in an AchieveForms
// iframe read as the outer page only. A frame on an allowlisted address is read; any other is named, not read.
async function frameTexts(page, limit) {
  const out = [];
  for (const f of page.frames()) {
    if (f === page.mainFrame()) continue;
    const url = f.url();
    if (!/^https?:/i.test(url)) continue;              // about:blank, ads' srcdoc: nothing of the site's own
    if (!hostAllowed(url)) { out.push({ url, name: f.name(), read: false, why: 'not on the allowlist' }); continue; }
    try {
      const text = await domText(f, limit);
      // Read again after: a frame that moved while it was read gives no text (attack on PR 1069).
      if (f.isDetached() || f.url() !== url) { out.push({ url, name: f.name(), read: false, why: 'the frame moved while it was read' }); continue; }
      out.push({ url, name: f.name(), read: true, text });
    } catch (e) {
      out.push({ url, name: f.name(), read: false, why: String(e.message || e).split('\n')[0].slice(0, 160) });
    }
  }
  return out;
}

// ONLY A BOX A PERSON CAN SEE IS A DOOR (finding 20261029-agent-dispatch-1124).
// On 29 Oct 2026, minutes after Kevin signed the robot in, `session --site
// business.everywhen.co.uk` read signedIn false on the signed-in landing page
// ("Welcome to Everywhen", "Account reference …", four Get a quote tiles and no
// sign-in form): the Acturis container carries a HIDDEN password box, this count
// included it, and sessionVerdict calls any page with a password input signed
// out. So the task would have been re-blocked on SIGN-IN straight after he
// cleared it, and the half-hourly keep-warm poll would log the account signed
// out for ever. A hidden box is counted by nothing: offsetParent covers
// display:none and a hidden ancestor, the client rects cover a fixed-position
// box, and visibility:hidden is read off the computed style.
async function passwordFieldCount(page) {
  try {
    return await page.evaluate(() => Array.from(document.querySelectorAll('input[type=password]'))
      .filter((el) => {
        if (el.offsetParent === null && el.getClientRects().length === 0) return false;
        const s = window.getComputedStyle(el);
        return s.visibility !== 'hidden' && s.display !== 'none';
      }).length);
  } catch (err) {
    if (!EVAL_BLOCKED.test(String(err && err.message))) throw err;
    const html = await page.content();
    return (html.match(/<input[^>]*type\s*=\s*["']?password\b/gi) || []).length;
  }
}

// A submit is only DONE when the page proves it. On 28 Aug 2026 four Adobe
// e-sign sends logged every step executed:true, ending with a click on "Send" —
// and all four agreements sat in Adobe as DRAFTS for four days. Nobody was
// emailed, nothing errored, and the tasks were completed. `executed: true`
// records that Playwright clicked an element, never that the site accepted the
// action. So a commit plan that submits must DECLARE its proof: something the
// page shows only after a successful submit. No declared proof, no run.
function assertConfirmable(plan) {
  const submits = (plan.steps || []).some((s) => s && s.do === 'submit');
  if (!submits) return;
  const c = plan.confirm;
  if (!c || typeof c.selector !== 'string' || !c.selector.trim()) {
    die('this plan submits but declares no proof of landing. Add\n' +
        '  "confirm": { "selector": "<what the page shows ONLY after a successful submit>" }\n' +
        'e.g. Adobe e-sign: "text=/[Ss]uccessfully sent/". A submit whose success cannot be\n' +
        'seen is the four-drafts failure of 28 Aug 2026 waiting to repeat.');
  }
}

// Runs plan steps. `allowSubmit` false means the submit step is unreachable —
// the loop returns before it, it does not skip past it. `confirm` is the
// declared proof of landing; checked after the final step whenever a submit
// actually executed.
// Which <select> option a plan means: exact value, then exact label (case and
// spacing ignored), then the single option whose label contains the words.
// Two or more partial matches is a question, never a guess.
function pickOption(opts, want) {
  const norm = t => String(t || '').replace(/\s+/g, ' ').trim().toLowerCase();
  const w = norm(want);
  if (!w) return { option: null, why: 'no value or label given.' };
  const byValue = opts.find(o => o.value === String(want));
  if (byValue) return { option: byValue };
  const exact = opts.filter(o => norm(o.label) === w);
  if (exact.length === 1) return { option: exact[0] };
  const part = opts.filter(o => norm(o.label).includes(w));
  if (part.length === 1) return { option: part[0] };
  return { option: null, why: part.length ? `"${want}" matches ${part.length} options; name one exactly.` : `no option matches "${want}".` };
}

// ── Nobody signs on Adobe except `sign` (Kevin, 16 Oct 2026) ─────────────────
// Until this date `commit` would press anything on an approved task, "Click to Sign" included, so
// any approved card could have put Kevin's signature on any agreement in his Adobe account. A
// signature now has ONE door, `sign`, which signs only the agreement whose id Kevin approved. A plan
// never opens Adobe's signing pages, and never presses a control worded like signing on any Adobe
// host. Sending a document OUT for signature ("Send", "Request e-signatures") is untouched.
const ADOBE_SIGN_HOST_RE = /(?:^|\.)(?:acrobat\.adobe\.com|documents\.adobe\.com|adobesign\.com|echosign\.com)$/i;
// Any signing page Adobe serves: /public/esign, /public/apiesign, /public/esignWidget (web forms).
const ADOBE_SIGN_PAGE_RE = /^\/public\/(?:api)?esign/i;
// "Sign", "View & Sign", "Click to Sign", "e-sign", "signing", "signature" (and Adobe's own test ids for
// the signature box and the signing page's Submit). Never "Sign in/up/out/on", never the plural
// "e-signatures" on the card that SENDS a document.
const SIGN_WORDS_RE = /\b(?:e-?)?sign(?:ing|ature)?\b(?!\s*-?\s*(?:in|up|out|on)\b)|footer-submit/i;

function adobeHostOf(url) {
  try {
    const u = new URL(url);
    return ADOBE_SIGN_HOST_RE.test(u.hostname) ? u : null;
  } catch { return null; }
}

function isAdobeSigningPage(url) {
  const u = adobeHostOf(url);
  return !!(u && ADOBE_SIGN_PAGE_RE.test(u.pathname));
}

// Why this plan step may not run, or '' (it is not on Adobe, or it presses nothing that signs).
async function adobeSignRefusal(page, s) {
  const why = 'signing on Adobe has one door: `node scripts/agent-browser.js sign --task <id>`, after Kevin '
    + 'approved a SIGN AS KEVIN card for that agreement';
  if (s.do === 'goto' && isAdobeSigningPage(s.url)) return `${s.url} is an Adobe signing page: ${why}`;
  const here = typeof page.url === 'function' ? page.url() : '';
  if (!adobeHostOf(here)) return '';
  if (isAdobeSigningPage(here) && s.do !== 'goto' && s.do !== 'wait') {
    return `the page is an Adobe signing page, where every press signs: ${why}`;
  }
  if (!['click', 'submit', 'press', 'check'].includes(s.do)) return '';
  if (SIGN_WORDS_RE.test(String(s.selector || ''))) return `"${s.selector}" looks like a signing control: ${why}`;
  let words;
  try {
    words = await page.locator(s.selector).first().evaluate(el => {
      const c = el.closest('button,a,label,[role=button],[role=link],[role=menuitem]') || el;
      const labelled = n => String(n.getAttribute('aria-labelledby') || '').split(/\s+/).filter(Boolean)
        .map(id => (document.getElementById(id) || {}).textContent || '').join(' ');
      return (c === el ? [el] : [el, c]).map(n => [n.innerText || n.textContent || '', n.value || '', n.getAttribute('aria-label') || '',
        labelled(n), n.getAttribute('title') || '', n.getAttribute('data-testid') || '', n.getAttribute('data-test-id') || ''].join(' ')).join(' ');
    }, null, { timeout: 20000 });
  } catch (e) {
    return `could not read what "${s.selector}" would press, and on Adobe an unread press is not made `
      + `(${String(e.message || e).split('\n')[0].slice(0, 120)})`;
  }
  return SIGN_WORDS_RE.test(words) ? `"${words.replace(/\s+/g, ' ').trim().slice(0, 60)}" is a signing control: ${why}` : '';
}

// D/M/YYYY or DD/MM/YYYY (or with - or .) as YYYY-MM-DD, only when it is a real day; else null.
function isoFromUkDate(v) {
  const m = /^(\d{1,2})([/.-])(\d{1,2})\2(\d{4})$/.exec(String(v || '').trim());
  if (!m) return null;
  const d = Number(m[1]), mo = Number(m[3]), y = Number(m[4]);
  const t = new Date(Date.UTC(y, mo - 1, d));
  if (t.getUTCFullYear() !== y || t.getUTCMonth() !== mo - 1 || t.getUTCDate() !== d) return null;
  return `${m[4]}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}
// The ISO date to set into SELECTOR when it is an <input type=date> and VALUE is a real day (UK order, or
// already YYYY-MM-DD); else null, and the value goes as given.
async function isoForDateBox(page, selector, value) {
  const iso = isoFromUkDate(value) || (/^\d{4}-\d{2}-\d{2}$/.test(value) && isoFromUkDate(value.split('-').reverse().join('/')) === value ? value : null);
  if (!iso) return null;
  let isDate;
  try {
    isDate = await page.locator(selector).first().evaluate(el => el.tagName === 'INPUT' && String(el.type).toLowerCase() === 'date', null, { timeout: 20000 });
  } catch (e) {
    // The box cannot be read: the value goes as given, and the fill fails or succeeds on its own terms.
    return null;
  }
  return isDate ? iso : null;
}

// A typed box that opens a list (react-bootstrap-typeahead on RightSure, 15 Nov 2026). 'readonly' ("What is the
// number of storeys?"): a fill types nothing, the answer is the ONE option of that text in its list. 'typed'
// (D3: "What is your occupation? Start typing your job title"): the value is typed, then the ONE option whose
// aria-label (or whole text) is the value is clicked. null for anything else, a combobox without
// aria-haspopup="listbox" included: the plain fill goes on as before. Decided from the element runSteps has
// already found (assertNotCredential needs it there), with no wait of its own (review R4).
// ── A CODE EDITOR TAKES ITS TEXT WHOLE, NEVER KEY BY KEY ──────────────────────────────────────
// Airtable's script editor is Monaco (finding 20261118-agent-dispatch-1361, task rec4TQfuDmjJxGVX2,
// 18 Nov 2026). Typed character by character, Monaco's auto-indent cascaded down every line and
// Airtable autosaved that version: 178 of 179 lines matched the repo file only once indentation was
// ignored, and one line could not be shown to match at all. "Near-identical" is not identical for a
// script that runs, so a typed fill into an editor is now refused in favour of a VERBATIM insert
// through Monaco's own model (setValue: no keystrokes, so no auto-indent and no autocomplete), and
// the text is read straight back off the model. A read-back that differs fails the step and names
// the first line that differs, rather than leaving a wrong script saved.
// Returns the handle to use, or null for anything that is not a Monaco editor, in which case the
// plain fill goes on exactly as before and fails on its own terms.
async function monacoAt(page, selector) {
  try {
    const loc = page.locator(selector).first();
    if (!(await loc.count())) return null;
    return await loc.evaluate(el => {
      const host = el.closest('.monaco-editor') || el.querySelector('.monaco-editor');
      if (!host) return null;
      return (window.monaco && window.monaco.editor) ? 'api' : 'no-api';
    }, null, { timeout: 2000 });
  } catch { return null; }
}
// The first line of `want` that `got` does not have, for an error a person can act on.
function firstDiffLine(want, got) {
  const a = String(want).split('\n'), b = String(got).split('\n');
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if (a[i] !== b[i]) return { line: i + 1, want: String(a[i] === undefined ? '(nothing)' : a[i]).slice(0, 120),
      got: String(b[i] === undefined ? '(nothing)' : b[i]).slice(0, 120) };
  }
  return null;
}
async function fillMonaco(page, selector, value) {
  const r = await page.locator(selector).first().evaluate((el, text) => {
    const host = el.closest('.monaco-editor') || el.querySelector('.monaco-editor');
    const m = window.monaco;
    if (!host) return { error: 'the box is not a code editor after all' };
    if (!m || !m.editor) return { error: 'the page has no Monaco API, so the text cannot be set whole' };
    const editors = typeof m.editor.getEditors === 'function' ? (m.editor.getEditors() || []) : [];
    const mine = editors.filter(e => {
      const n = typeof e.getDomNode === 'function' ? e.getDomNode() : null;
      return n && (n === host || host.contains(n) || n.contains(host));
    });
    let ed = mine.length === 1 ? mine[0] : (mine.length === 0 && editors.length === 1 ? editors[0] : null);
    if (!ed && mine.length > 1) return { error: `${mine.length} editors claim this box, so the robot will not guess which` };
    let model = ed && typeof ed.getModel === 'function' ? ed.getModel() : null;
    if (!model) {
      const models = typeof m.editor.getModels === 'function' ? (m.editor.getModels() || []) : [];
      if (models.length === 1) model = models[0];
      else return { error: `the editor model for this box could not be found (${models.length} models on the page)` };
    }
    try { model.setValue(text); } catch (e) { return { error: `the editor refused the text: ${String(e && e.message || e).slice(0, 120)}` }; }
    return { got: String(model.getValue()) };
  }, String(value), { timeout: 20000 });
  if (r.error) throw new Error(`fill: ${selector} is a code editor and ${r.error}`);
  if (r.got !== String(value)) {
    const d = firstDiffLine(value, r.got);
    throw new Error(`fill: the code editor ${selector} did not read back what was put in it`
      + (d ? `: line ${d.line} should be "${d.want}" and reads "${d.got}"` : ` (${String(value).length} characters in, ${r.got.length} back)`));
  }
}
async function comboboxKind(page, selector) {
  // Anything that stops the box being read (a page with no locator, a selector it cannot parse, a box gone in
  // the meantime) means "not a combobox": the plain fill goes on exactly as before and fails on its own terms.
  try {
    const loc = page.locator(selector).first();
    if (!(await loc.count())) return null;
    return await loc.evaluate(el => {
      if (el.tagName !== 'INPUT' || String(el.getAttribute('role') || '').toLowerCase() !== 'combobox'
        || String(el.getAttribute('aria-haspopup') || '').toLowerCase() !== 'listbox') return null;
      return el.readOnly ? 'readonly' : 'typed';
    }, null, { timeout: 2000 });
  } catch { return null; }
}
// Fills a combobox by its one option of VALUE (lineKey on both), the guard run on the option first, the box
// read back after. The list is only ever the box's OWN (review R6): the one its aria-owns or aria-controls
// names, else #<name>TypeAheadId, else the one [role=listbox] inside its own .rbt wrapper. None: the step fails.
// No list, no option, two, a refusal or a read-back that fails: a typed box is cleared, Escape is pressed only
// when its own list is open, and the step fails, so a half-typed answer is never left behind.
async function fillCombobox(page, selector, value, kind) {
  const typed = kind === 'typed';
  const input = page.locator(selector).first();
  const findList = () => input.evaluate(el => {
    const clean = t => String(t || '').replace(/\s+/g, ' ').trim();
    const shown = n => { const r = n.getBoundingClientRect(); const s = getComputedStyle(n); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
    const path = n => {
      const parts = [];
      for (let x = n; x && x.nodeType === 1 && x !== document.body; x = x.parentElement) {
        let i = 1; for (let s = x.previousElementSibling; s; s = s.previousElementSibling) if (s.tagName === x.tagName) i++;
        parts.unshift(`${x.tagName.toLowerCase()}:nth-of-type(${i})`);
      }
      return 'body > ' + parts.join(' > ');
    };
    let list = null;
    for (const id of String(`${el.getAttribute('aria-owns') || ''} ${el.getAttribute('aria-controls') || ''}`).split(/\s+/).filter(Boolean)) {
      const t = document.getElementById(id);
      if (t && t.getAttribute('role') === 'listbox') { list = t; break; }
    }
    if (!list && el.name) { const t = document.getElementById(`${el.name}TypeAheadId`); if (t && t.getAttribute('role') === 'listbox') list = t; }
    if (!list) {
      // Only inside the box's own .rbt wrapper: never its parent or anything above (review round 3).
      const own = el.closest('.rbt');
      const lb = own ? Array.from(own.querySelectorAll('[role="listbox"]')) : [];
      if (lb.length === 1) list = lb[0];
    }
    // The box's question, however it is labelled, for the declaration check.
    const nameLabel = !el.id && el.name ? Array.from(document.querySelectorAll(`label[for="${CSS.escape(el.name)}"]`)) : [];
    const question = clean([].concat(Array.from(el.labels || []), nameLabel.length === 1 ? nameLabel : []).map(l => l.textContent)
      .concat([el.getAttribute('aria-label') || '', el.getAttribute('placeholder') || ''],
        String(el.getAttribute('aria-labelledby') || '').split(/\s+/).filter(Boolean).map(i => (document.getElementById(i) || {}).textContent || '')).join(' '));
    if (!list || !shown(list)) return { question, open: false, options: null };
    return { question, open: true, options: Array.from(list.querySelectorAll('[role="option"]')).map(o => ({
      label: clean(o.getAttribute('aria-label') || o.textContent), text: clean(o.textContent), target: path(o) })) };
  });
  const look = () => findList().catch(() => ({ question: '', open: false, options: null }));   // mid-redraw: no list this look
  const fail = async (msg, refusedNow) => {
    if (typed) {
      await input.press('ControlOrMeta+a', { timeout: 5000 }).catch(() => {});   // best effort; the read below says if it stayed
      await input.press('Delete', { timeout: 5000 }).catch(() => {});
    }
    if ((await look()).open) await page.keyboard.press('Escape').catch(() => {});
    if (typed) {
      const left = await input.inputValue({ timeout: 5000 }).catch(() => '');
      if (left) msg += ` (and the box still holds "${String(left).slice(0, 40)}")`;
    }
    throw refusedNow || new Error(msg);
  };
  // A box that asks a declaration is never answered by a fill, however its list is built: held to the guard's
  // declaration words and the declaration topics, as a select is. The value is read without occupation words
  // ("Administrator" is a job, as form-facts.js reads it).
  const first = await look();
  // A box whose question cannot be read at this moment (a redraw, a missing label) is never filled: nothing on it
  // was screened, so nothing is clicked or typed (review round 3).
  if (!first.question) throw new Error(`refused: ${selector} has no question the robot can read, so it was not touched`);
  const plainValue = String(value).replace(/\badministrat(?:ors?|ion)\b/gi, ' ');
  if (declarationWords(first.question) || neverRobot(first.question) || DECLARATION_RE.test(first.question)
    || declarationWords(plainValue) || neverRobot(plainValue)) {
    throw new Error(`refused: "${`${first.question} | ${value}`.slice(0, 80)}" reads like a declaration, which is Kevin's`);
  }
  try {
    await input.click({ timeout: 20000 });
    if (typed) {
      await input.fill('', { timeout: 20000 });
      await input.pressSequentially(String(value), { delay: 25, timeout: 20000 });
    }
  } catch (e) { return fail(String(e.message || e)); }
  const waitMs = typed ? 4000 : 3000;
  let got = null;
  for (const until = Date.now() + waitMs; Date.now() < until;) {
    const l = await look();
    if (l.open) { got = l; break; }
    await page.waitForTimeout(100);
  }
  if (!got) return fail(`${selector} opened no list of its own in ${waitMs / 1000} s`);
  if (typed) {
    // The list as it stands once the typing has settled.
    await page.waitForTimeout(150);
    const again = await look();
    if (again.open) got = again;
  }
  const want = lineKey(value);
  const hits = (got.options || []).filter(o => lineKey(o.label) === want);
  if (hits.length !== 1) {
    return fail(`the list of ${selector} has ${hits.length ? `${hits.length} options` : 'no option'} reading "${String(value).slice(0, 60)}"`
      + `${got.options.length ? ` (options: ${got.options.slice(0, 20).map(o => `"${o.label}"`).join(' | ')})` : ''}`);
  }
  const option = { do: 'click', selector: hits[0].target };
  try {
    const adobe = await adobeSignRefusal(page, option);
    if (adobe) throw new Error(`refused: ${adobe}`);
    await assertNotFinalAction(page, option);
  } catch (e) { return fail(String(e.message || e), e); }
  try { await page.locator(option.selector).first().click({ timeout: 20000 }); } catch (e) { return fail(String(e.message || e)); }
  const now = await input.inputValue({ timeout: 20000 }).catch(() => null);   // unread: the check below fails it
  if (String(now === null ? '' : now).replace(/\s+/g, ' ').trim() !== hits[0].text) {
    return fail(`${selector} did not hold "${hits[0].text}" after its option was chosen (it holds "${String(now).slice(0, 40)}")`);
  }
}

// A form held inside an iframe (finding 20261120-agent-dispatch-1386): council forms built on AchieveForms sit in
// iframe#fillform-frame-1, and a selector on the page never reaches into it, so Kevin was handed the whole form.
// A step may name "frame" (the selector of ONE <iframe> in the top page): it then acts inside that frame. Only
// fill, click, select, check and wait may, never with a dialog.
// THE FRAME MUST NOT MOVE (attack on PR 1069, 2 Dec 2026). Playwright keeps one frame object across a navigation,
// so a click that waited for its target followed the frame to another site and clicked there. So: the frame's own
// address must be an allowlisted web page (never about:blank, data: or a frame inside a frame); the target is
// resolved as an element handle, the address is checked again AFTER that, the guard and the credential check read
// that same handle, and the step acts through it (a handle dies with its page, so the step fails, never follows).
// While the step runs, any frame navigation to a host off the list is aborted and fails the step.
const FRAME_STEPS = new Set(['fill', 'click', 'select', 'check', 'wait']);
// Every key a plan step is read by. A key that differs from one of these only by case is refused, never dropped.
const STEP_KEYS = ['do', 'selector', 'value', 'label', 'labelIs', 'frame', 'url', 'typed', 'timeout', 'for', 'gone', 'ms', 'state',
  'dialog', 'dialogText', 'dialogWaitMs', 'key', 'say', 'untilUrl', 'untilSelector', 'untilText', 'minutes', 'goto', 'input', 'files', 'file'];
const ENTER_FRAME_RE = /enter-frame|internal:control/i;
function frameShapeProblem(s) {
  if (typeof s.frame !== 'string' || !s.frame.trim()) return '"frame" must be the selector of the iframe the form sits in';
  if (!FRAME_STEPS.has(s.do) || s.dialog) return `a "${s.do}" step cannot name a frame; only fill, click, select, check and wait act inside one`;
  if ([s.frame, s.selector, s.for, s.gone].some(x => ENTER_FRAME_RE.test(String(x || '')))) return 'a selector may not reach into a frame by itself: name the frame in "frame"';
  return '';
}
function assertFrameAllowed(s, frame, strayed) {
  if (strayed && strayed.length) throw new Error(`refused: the frame ${s.frame} tried to move to ${strayed[0].slice(0, 120)}, which is not on the allowlist, so the step was not counted done`);
  const at = frame.isDetached() ? '(gone)' : frame.url();
  if (!/^https?:/i.test(at) || !hostAllowed(at)) throw new Error(`refused: the frame ${s.frame} holds ${at.slice(0, 120)}, which is not an allowlisted web page`);
}
// The one iframe the step names, in the top page, on an allowlisted address. `quick` is for reading the step after.
async function frameFor(page, s, timeout) {
  const why = frameShapeProblem(s);
  if (why) throw new Error('refused: ' + why);
  const boxes = page.locator(s.frame);
  await boxes.first().waitFor({ state: 'attached', timeout });
  const n = await boxes.count();
  if (n !== 1) throw new Error(`refused: "${s.frame}" matches ${n} frames, and a frame step names exactly one`);
  const box = await boxes.first().elementHandle({ timeout });
  const frame = box && await box.contentFrame();
  if (!frame) throw new Error(`${s.frame} is not an iframe with a page in it`);
  if (frame.parentFrame() !== page.mainFrame()) throw new Error(`refused: ${s.frame} is a frame inside a frame, which the robot never enters`);
  const until = Date.now() + timeout;
  while (!/^https?:/i.test(frame.url()) && !frame.isDetached() && Date.now() < until) await page.waitForTimeout(250);
  assertFrameAllowed(s, frame);
  return frame;
}
// The guard, the credential check and the box readers take a page; inside a frame they get this, which answers for
// the step's own selector with the resolved handle only.
function handleScope(frame, handle, selector) {
  const one = { first: () => one, count: async () => 1, evaluate: (fn, arg) => handle.evaluate(fn, arg) };
  return {
    url: () => frame.url(),
    locator: sel => (sel === selector ? one : frame.locator(sel)),
    $eval: (sel, fn, arg) => (sel === selector ? handle.evaluate(fn, arg) : frame.$eval(sel, fn, arg)),
  };
}
async function runFrameStep(page, s, opts = {}) {
  const timeout = Math.min(Number(s.timeout) || 20000, 60000);
  const adobe = await adobeSignRefusal(page, s);
  if (adobe) throw new Error('refused: ' + adobe);
  if ((s.do === 'fill' || s.do === 'select') && [s.value, s.label].some(v => String(fillTokens(v === undefined ? '' : v)).includes('{{'))) {
    throw new Error(`refused: ${s.selector} would be given a {{...}} token as it stands; a fact is read before the window opens, never typed`);
  }
  const frame = await frameFor(page, s, timeout);
  const strayed = [];
  const inside = f => { for (let x = f; x; x = x.parentFrame()) if (x === frame) return true; return false; };
  const watch = f => { const u = f.url(); if (inside(f) && !/^about:blank$/.test(u) && !(/^https?:/i.test(u) && hostAllowed(u))) strayed.push(u); };
  const block = route => {
    const r = route.request();
    let nav = false, sub = false;
    try { nav = r.isNavigationRequest(); sub = nav && r.frame() !== page.mainFrame(); } catch { /* no frame: not a navigation */ }
    if (sub && !hostAllowed(r.url())) { strayed.push(r.url()); return route.abort('blockedbyclient'); }
    return route.fallback();
  };
  page.on('framenavigated', watch);
  await page.route('**/*', block);
  try {
    if (s.do === 'wait') {
      if (s.for) await frame.waitForSelector(s.for, { state: s.state === 'attached' ? 'attached' : 'visible', timeout: Math.min(Number(s.ms) || 20000, 600000) });
      else if (s.gone) await frame.waitForSelector(s.gone, { state: 'hidden', timeout: Math.min(Number(s.ms) || 20000, 600000) });
      else await page.waitForTimeout(Math.min(Number(s.ms) || 3000, 60000));
      assertFrameAllowed(s, frame, strayed);
      return { do: s.do, executed: true, frame: s.frame };
    }
    const handle = await frame.waitForSelector(s.selector, { state: 'attached', timeout });
    assertFrameAllowed(s, frame, strayed);
    const scope = handleScope(frame, handle, s.selector);
    if (opts.guard) await assertNotFinalAction(scope, s, opts.guard);
    if (s.do === 'fill') {
      const v = String(fillTokens(s.value));
      await assertNotCredential(scope, s.selector, v);
      if (await comboboxKind(scope, s.selector)) throw new Error(`refused: ${s.selector} is a dropdown typed into, which the robot does not fill inside a frame`);
      // A code editor inside a frame is REFUSED, exactly as a typed dropdown is (review of PR 1082,
      // round 1: this path still typed key by key, so a script editor in an iframe got the same
      // auto-indent cascade finding 20261118-agent-dispatch-1361 is about). A script goes in whole
      // or not at all, and only the top-level fill can set it on the model and read it back.
      if (await monacoAt(scope, s.selector)) {
        throw new Error(`refused: ${s.selector} is a code editor, which the robot never types into inside a frame: `
          + 'a script goes in whole, off the editor\'s own model, which only a fill outside a frame can do');
      }
      const iso = await isoForDateBox(scope, s.selector, v);
      assertFrameAllowed(s, frame, strayed);
      if (s.typed && !iso) { await handle.fill('', { timeout }); await handle.type(v, { delay: 40, timeout }); } else await handle.fill(iso || v, { timeout });
      if (iso) {
        const got = await handle.inputValue();
        if (got !== iso) throw new Error(`the date box ${s.selector} did not hold ${iso} after it was filled (it holds "${String(got).slice(0, 40)}")`);
      }
    } else if (s.do === 'select') {
      const opts2 = await handle.evaluate(el => el.tagName === 'SELECT'
        ? Array.from(el.options).map(o => ({ value: o.value, label: (o.label || o.textContent || '').replace(/\s+/g, ' ').trim() })) : null);
      if (!opts2) throw new Error(`select: ${s.selector} is not a <select> but a styled dropdown. Click it open, then click the option by its text.`);
      const pick = pickOption(opts2, String(s.label !== undefined ? s.label : s.value));
      if (!pick.option) throw new Error(`select: ${pick.why} Options: ${opts2.map(o => `"${o.label}" [${o.value}]`).join(' | ')}`);
      assertFrameAllowed(s, frame, strayed);
      await handle.selectOption({ value: pick.option.value }, { timeout });
    } else if (s.do === 'check') {
      await assertLabelIs(handle, s);
      assertFrameAllowed(s, frame, strayed);
      await handle.check({ timeout });
    } else {
      assertFrameAllowed(s, frame, strayed);
      await handle.click({ timeout });
    }
    assertFrameAllowed(s, frame, strayed);
    return { do: s.do, executed: true, selector: s.selector, frame: s.frame };
  } catch (e) {
    // A step that failed because its frame tried to leave says so, rather than "not attached" or a timeout.
    if (strayed.length) assertFrameAllowed(s, frame, strayed);
    throw e;
  } finally {
    page.off('framenavigated', watch);
    await page.unroute('**/*', block).catch(() => { /* the page is gone: nothing left to unroute */ });
  }
}

// "labelIs" (2 Dec 2026, findings 20261103-agent-dispatch-1176 and 20261118-agent-dispatch-1360): a radio picked by
// its id is ticked only when it has exactly ONE label a person can see and that label reads exactly these words (a
// hidden second label is no answer: attack on PR 1069), and any aria name it carries reads the same.
async function assertLabelIs(target, s) {
  if (s.labelIs === undefined) return;
  const want = typeof s.labelIs === 'string' ? s.labelIs.replace(/\s+/g, ' ').trim() : '';
  if (!want) throw new Error(`refused: ${s.selector} has an empty "labelIs"`);
  const seen = await target.evaluate(el => {
    const norm = t => String(t || '').replace(/\s+/g, ' ').trim();
    const shown = n => {
      if (!n.getClientRects().length) return false;
      const st = window.getComputedStyle(n);
      return st.visibility !== 'hidden' && st.display !== 'none' && Number(st.opacity) !== 0;
    };
    const labels = Array.from(el.labels || []).filter(shown).map(l => norm(l.innerText || l.textContent));
    const by = String(el.getAttribute('aria-labelledby') || '').split(/\s+/).filter(Boolean)
      .map(id => norm((document.getElementById(id) || {}).textContent)).join(' ');
    return { labels, aria: [norm(el.getAttribute('aria-label')), by].filter(Boolean) };
  }, null, { timeout: 20000 });
  if (seen.labels.length !== 1 || seen.labels[0] !== want || seen.aria.some(a => a !== want)) {
    throw new Error(`refused: ${s.selector} is labelled "${seen.labels.concat(seen.aria).join(' / ').slice(0, 80)}", not "${want}" alone, so it was not ticked`);
  }
}

async function runSteps(page, steps, allowSubmit, confirm) {
  const done = [];
  let submitted = false;
  for (const s of steps) {
    const adobe = await adobeSignRefusal(page, s);
    if (adobe) die(adobe);
    if (s.do === 'submit' && !allowSubmit) {
      done.push({ do: 'submit', executed: false, reason: 'prepare mode stops here' });
      return { done, stoppedBeforeSubmit: true };
    }
    // The last line (forms round 2): a {{fact:...}} token is read before the browser opens, never typed, and no
    // other "{{" survives {{today}} into a page (review round 3).
    if ((s.do === 'fill' || s.do === 'select') && [s.value, s.label].some(v => String(fillTokens(v === undefined ? '' : v)).includes('{{'))) {
      throw new Error(`refused: ${s.selector} would be given a {{fact:...}} or other {{...}} token as it stands; a fact is read before the window opens, never typed`);
    }
    if (s.labelIs !== undefined && s.do !== 'check') throw new Error(`refused: "labelIs" belongs on a check step, not a "${s.do}" step`);
    if (s.frame !== undefined) {
      done.push(await runFrameStep(page, s));
      continue;
    }
    switch (s.do) {
      case 'goto':
        if (!hostAllowed(s.url)) die(retiredRefusal(s.url) || `${s.url} is not on the allowlist. Add it with \`login\` or edit ${SITES_FILE}.`);
        await page.goto(s.url, { waitUntil: 'domcontentloaded', timeout: 45000 });
        break;
      case 'fill':
        await assertNotCredential(page, s.selector, s.value);
        // {{today}} for every plan, so a prepare proof fills what the handover will.
        // `typed: true` types it key by key: some forms only count keystrokes, and a plain fill
        // shows the value but never adds it up (Splitwise's amount, 5 Nov 2026: "£0.00/person").
        {
          // A date box takes only YYYY-MM-DD (RightSure's date of birth, 15 Nov 2026): a real UK date going into
          // one is turned round, always set whole (typed key by key it read back as 61115-02-20), and read back.
          // Only what is typed changes; the fact check read the cited line's own words.
          const v = String(fillTokens(s.value));
          // A code editor (Airtable's Monaco script box) takes its text whole off the model, never typed.
          { const mo = await monacoAt(page, s.selector); if (mo) { await fillMonaco(page, s.selector, v); break; } }
          // A combobox with a list (forms round 2) takes its value by the one option of that text in its own list.
          { const kind = await comboboxKind(page, s.selector); if (kind) { await fillCombobox(page, s.selector, v, kind); break; } }
          const iso = await isoForDateBox(page, s.selector, v);
          if (iso) {
            await page.fill(s.selector, iso, { timeout: 20000 });
            const got = await page.inputValue(s.selector, { timeout: 20000 });
            if (got !== iso) throw new Error(`the date box ${s.selector} did not hold ${iso} after it was filled (it holds "${String(got).slice(0, 40)}")`);
          } else if (s.typed) {
            await page.fill(s.selector, '', { timeout: 20000 });
            await page.type(s.selector, v, { delay: 40, timeout: 20000 });
          } else await page.fill(s.selector, v, { timeout: 20000 });
        }
        break;
      case 'select': {
        // By what the page SHOWS (25 Sep 2026): the agent wrote "Terraced" and
        // "House" for AXA's property type, Playwright wanted the option's exact
        // value code or exact label, and the step failed with no clue which
        // options existed. Now: exact value, then the label ignoring case and
        // spacing, then the one option whose label contains the words; on a
        // miss the error lists every option, so the next plan can name one.
        const want = String(s.label !== undefined ? s.label : s.value);
        const box = page.locator(s.selector).first();
        await box.waitFor({ state: 'attached', timeout: 20000 });
        const opts = await box.evaluate(el => el.tagName === 'SELECT'
          ? Array.from(el.options).map(o => ({ value: o.value, label: (o.label || o.textContent || '').replace(/\s+/g, ' ').trim() }))
          : null);
        if (!opts) throw new Error(`select: ${s.selector} is not a <select> but a styled dropdown. Click it open, then click the option by its text.`);
        const pick = pickOption(opts, want);
        if (!pick.option) throw new Error(`select: ${pick.why} Options: ${opts.map(o => `"${o.label}" [${o.value}]`).join(' | ')}`);
        await box.selectOption({ value: pick.option.value }, { timeout: 20000 });
        break;
      }
      case 'check':
        await assertLabelIs(page.locator(s.selector).first(), s);
        await page.check(s.selector, { timeout: 20000 });
        break;
      case 'wait':
        // A click that starts a redirect chain (WebFiling -> GOV.UK One Login ->
        // back) returns after the FIRST navigation, so the next step or the
        // screenshot sees a page mid-flight (4 Sep 2026). `ms` pauses; `for`
        // waits for a selector; both capped so a dead page cannot hang a run.
        // A wait on the PAGE (`for` appears, `gone` disappears) may run up to ten
        // minutes: the Spotify wizard uploads a 740 MB episode in about two
        // (9 Sep 2026, stalled at 23% under the old 60 s cap). A blind pause stays
        // capped at 60 s because nothing on the page can end it early.
        const pageWait = Math.min(Number(s.ms) || 20000, 600000);
        // `state: "attached"` accepts a hidden element (a file input the page keeps off-screen).
        if (s.for) await page.waitForSelector(s.for, { state: s.state === 'attached' ? 'attached' : 'visible', timeout: pageWait });
        else if (s.gone) await page.waitForSelector(s.gone, { state: 'hidden', timeout: pageWait });
        else await page.waitForTimeout(Math.min(Number(s.ms) || 3000, 60000));
        break;
      case 'click':
      case 'submit':
        // A NATIVE confirm() BOX IS A WALL WITH NO DOOR (15 Oct 2026, finding
        // 20261015-agent-dispatch-884). Fintable asks "Disable this account?" through
        // window.confirm. Playwright's default is to DISMISS every dialog, so the click
        // looked like it worked three times running and the account stayed Enabled, with
        // nothing on the page to read. `"dialog": "accept"` answers the next one; the
        // handler is one-shot and removed again, so no later step can be answered by
        // accident, and the default stays dismiss.
        if (s.dialog) {
          const answer = String(s.dialog).toLowerCase();
          if (answer !== 'accept' && answer !== 'dismiss') {
            die(`click: "dialog" is "accept" or "dismiss", not ${JSON.stringify(s.dialog)}`);
          }
          let seen = null;
          const once = (d) => {
            seen = { type: d.type(), message: d.message() };
            page.off('dialog', once);
            (answer === 'accept' ? d.accept(s.dialogText === undefined ? undefined : String(s.dialogText)) : d.dismiss())
              .catch(() => {});
          };
          page.on('dialog', once);
          try {
            await page.click(s.selector, { timeout: Math.min(Number(s.timeout) || 20000, 60000) });
            // The click returns before the box is necessarily up on a slow page.
            const until = Date.now() + Math.min(Number(s.dialogWaitMs) || 5000, 30000);
            while (!seen && Date.now() < until) await page.waitForTimeout(100);
          } finally {
            page.off('dialog', once);
          }
          if (!seen) die(`click: ${s.selector} raised no dialog to ${answer}. The page may have changed, ` +
                         'or the box is a page element rather than a native confirm — click that instead.');
          done.push({ do: s.do, executed: true, selector: s.selector, url: null, dialog: { ...seen, answered: answer } });
          if (s.do === 'submit') submitted = true;
          continue;
        }
        await page.click(s.selector, { timeout: Math.min(Number(s.timeout) || 20000, 60000) });
        if (s.do === 'submit') submitted = true;
        break;
      case 'upload': {
        // TWO patterns exist and a site tells you which only by behaving.
        // Handling one of them is how this step failed against the real Adobe
        // on its first live run.
        //
        //  (a) NATIVE DIALOG. The page clicks a file input itself, the OS
        //      dialog opens, and nothing in the DOM can be targeted.
        //      Playwright intercepts the chooser in-process.
        //  (b) INPUT APPEARS. The click CREATES a hidden <input type=file> and
        //      leaves it alone, waiting for a real user's dialog. No chooser
        //      event ever fires. This is what Adobe Acrobat does — measured
        //      28 Aug 2026: zero file inputs before the click, exactly one
        //      after, and `filechooser` never fired in 30 seconds.
        //
        // So: arm the chooser, click, then race the chooser against an input
        // appearing. Arm BEFORE the click or pattern (a) races and the dialog
        // wins. `s.input` overrides the input selector for a page with several.
        const files = assertUploadable(s.files || s.file);
        const inputSel = s.input || 'input[type=file]';
        //  (c) THE SELECTOR IS THE INPUT. Spotify for Creators keeps a permanent hidden
        //      <input type=file id=uploadAreaInput> (9 Sep 2026); clicking it can only
        //      time out. Set the files on it and move on.
        const direct = await page.locator(s.selector).first()
          .evaluate((el) => el.tagName === 'INPUT' && el.type === 'file').catch(() => false);
        if (direct) {
          await page.locator(s.selector).first().setInputFiles(files);
          break;
        }
        const before = await page.locator(inputSel).count();
        const upWait = Math.min(Number(s.timeoutMs) || 30000, 60000);
        const chooserP = page.waitForEvent('filechooser', { timeout: upWait })
          .then((c) => ({ chooser: c })).catch(() => null);
        const inputP = page.waitForFunction(
          ([sel, n]) => document.querySelectorAll(sel).length > n,
          [inputSel, before], { timeout: upWait },
        ).then(() => ({ input: true })).catch(() => null);

        await page.click(s.selector, { timeout: 20000 });

        const winner = await Promise.race([chooserP, inputP]);
        if (winner && winner.chooser) {
          await winner.chooser.setFiles(files);
        } else if (winner && winner.input) {
          // Hidden is fine: setInputFiles does not require visibility.
          await page.locator(inputSel).last().setInputFiles(files);
        } else {
          die(`upload: clicking ${s.selector} produced neither a file dialog ` +
              `nor a new ${inputSel}. The selector probably missed.`);
        }
        break;
      }
      case 'download': {
        // Click the thing, catch the file. Acturis and NewDay both drive their links from
        // script with no href, so there is nothing to fetch and nothing to read in the page:
        // the file only exists as a download event. `as` is a plain file name, never a path,
        // so a plan cannot write outside DOWNLOAD_DIR.
        const want = String(s.as || '').trim();
        if (!want) die('download: "as" names the file to save, e.g. "schedule.pdf"');
        if (want !== path.basename(want) || want === '.' || want === '..') {
          die(`download: "as" is a file name, not a path (${JSON.stringify(want)})`);
        }
        const ext = path.extname(want).toLowerCase();
        if (!UPLOAD_EXTENSIONS.has(ext)) {
          die(`download: "as" ends in ${[...UPLOAD_EXTENSIONS].join(', ')}, not ${JSON.stringify(ext || want)}`);
        }
        const safe = `${safeFileName(path.basename(want, ext))}${ext}`;
        fs.mkdirSync(DOWNLOAD_DIR, { recursive: true, mode: 0o700 });
        const out = path.join(DOWNLOAD_DIR, safe);
        const wait = Math.min(Number(s.timeoutMs) || 60000, 180000);
        const dl = await Promise.all([
          page.waitForEvent('download', { timeout: wait }),
          page.click(s.selector, { timeout: 20000 }),
        ]).then(([d]) => d).catch(() => null);
        if (!dl) {
          die(`download: clicking ${s.selector} saved no file in ${Math.round(wait / 1000)}s. ` +
              'The link may open a viewer instead — click through to its own download control.');
        }
        await dl.saveAs(out);
        // A download event with an empty file is a failure that reads as a success.
        const size = fs.existsSync(out) ? fs.statSync(out).size : 0;
        if (!size) die(`download: ${s.selector} saved an empty file at ${out}`);
        done.push({ do: 'download', executed: true, selector: s.selector, url: null, saved: out, bytes: size });
        continue;
      }
      case 'press':
        // Some fields only COMMIT on Enter — Adobe's recipient box turns typed
        // text into a recipient chip that way, and without it the email is
        // still just text in a box when Send is pressed. Same credential guard
        // as fill: a key sequence into a password box is still typing into a
        // password box.
        await assertNotCredential(page, s.selector, '');
        await page.press(s.selector, String(s.key || 'Enter'), { timeout: 20000 });
        break;
      case 'wait':
        await page.waitForTimeout(Math.min(Number(s.ms) || 1000, 15000));
        break;
      default:
        die(`unknown step "${s.do}"`);
    }
    done.push({ do: s.do, executed: true, selector: s.selector || null, url: s.url || null });
  }
  if (submitted && confirm && confirm.selector) {
    const timeout = Math.min(Number(confirm.timeoutMs) || 30000, 120000);
    try {
      // `state: "hidden"` is a proof of DISAPPEARANCE: Facebook's share dialog closing is what says the
      // share landed (10 Sep 2026). Everything else proves by something appearing.
      await page.waitForSelector(confirm.selector, { state: confirm.state === 'hidden' ? 'hidden' : 'visible', timeout });
    } catch {
      throw new Error(
        `SUBMIT NOT CONFIRMED: pressed submit but the page never showed the declared proof ` +
        `(${confirm.selector}) within ${timeout}ms. Treat this action as NOT DONE — do not ` +
        `complete the task. On Adobe, check the Drafts list for a stranded copy before retrying.`);
    }
    done.push({ do: 'confirm', executed: true, selector: confirm.selector });
  }
  return { done, stoppedBeforeSubmit: false };
}

// ── Kevin's turn (30 Sep 2026) ───────────────────────────────────────────────
// Kevin: "Anything that I'm not needed for, you can do behind the scenes.
// Anything where I'm needed to either make payment or something, we need to do
// it via this new process." An approved task whose website step needs him (pay,
// file, sign, declare) gets a "Your turn" button on the AI Agents page. It runs
// this: a VISIBLE window on the robot profile, the robot does every step up to
// his, pausing where only he can act (typing his own password), then hands him
// the window and waits until he closes it. It never submits, pays or declares:
// a plan with a submit or upload step is refused, and nothing runs after the
// handover. One unbroken session, so a TopCashback click-through tracks.
const HANDOVER_DIR = process.env.AGENT_HANDOVER_DIR || path.join(os.homedir(), 'knowledge-os', 'handover');
const HANDOVER_STEPS = new Set(['goto', 'fill', 'select', 'check', 'click', 'press', 'wait', 'kevin']);
// Enter can submit a form, so a handover presses only keys that move or tick.
const HANDOVER_KEYS = new Set(['Tab', 'Shift+Tab', 'Space']);
// The final click is always Kevin's (review, 30 Sep 2026: nothing in code stopped a plan's
// click landing on "Buy policy"). A click, press or tick on anything worded like this refuses.
// Review round 2 added the words sites use for the same click ("Confirm order", "Accept and continue").
// A goto to an address worded like this is his too (assertNotFinalUrl).
const FINAL_ACTION_RE = /\b(buy|purchase|pay|payment|order|submit|check ?out|declare|declaration|confirm|agree|accept|complete|send|file|sign)\b/i;
// Narrowed 7 Oct 2026 (the session lead's ruling on PR #719): the robot gave up on Companies House's
// confirmation statement at "Continue with this confirmation statement", the draft's own way back in,
// and at every "Is ... correct? Yes", so Kevin re-did all of it by hand. Now:
//  - HARD words are his on any click, press or tick, always.
//  - SOFT words (on a button or link: confirm, declare, agree, accept; on an answer: DECLARATION_RE)
//    are his unless the control also says it moves on (Continue, Next, Save and continue) and is not
//    the last step before a HARD control on the same page, or it is a radio or tick box whose own
//    words the plan names in "answers", each quoted in its "sources".
//  - A declaration in the first person ("I confirm that...", "I declare") is his whatever else is true.
const HARD_ACTION_RE = /\b(buy|purchase|pay|payment|order|submit|check ?out|send|file|sign|complete)\b/i;
const SOFT_PRESS_RE = /\b(confirm|declare|declaration|agree|accept)\b/i;
const MOVES_ON_RE = /\b(continue|next)\b/i;
// A tick box worded like a declaration is his too, however it is phrased.
const DECLARATION_RE = /\b(declare|declaration|confirm|agree|accept|true|correct|understand|terms|conditions|read|statement)\b/i;
// Plain text near an answer carries help ("Not sure? Read our guide."), so it needs a whole
// declaration phrase, not one word (review round 6).
// One copy, shared with form-facts.js (forms round 2): scripts/declaration-words.js.
const { NEARBY_DECLARATION_RE, NEVER_ROBOT_RE, CAPTURE_LOSS_RE } = require('./declaration-words');
// A text box asking for his name as a signature is his.
const SIGNATURE_RE = /\b(sign|signature|signed|signing|e-?sign)\b/i;

function handoverPlanPath(task) { return path.join(HANDOVER_DIR, task + '.json'); }

// ── Plans fill, Kevin submits (Kevin, 7 Oct 2026) ────────────────────────────
// At 08:31 on 7 Oct the robot filled Agile Estates' confirmation statement up to
// the declarations. The plan an agent wrote for the Your turn window at 08:34
// told Kevin to "answer exactly as the screenshot shows ... tick SIC, share
// capital ... and shareholders": the robot's own work, to be typed again by
// hand. So a plan is refused when a step of Kevin's asks him for the robot's work:
//  1. A `kevin` step in the MIDDLE of a plan is his sign-in, a code only he
//     receives, or his own statement (its `say` calls it "your own statement",
//     as the DWP form's reason does). Any other step of his is the LAST step.
//  2. No step of his, and not the "why" his window shows him at the end, asks
//     him to answer, fill, enter, re-enter, type or tick anything except what
//     only he can give: sign-in details, a code, card or bank details, his
//     declarations. A question the sources cannot answer goes on his card as a
//     decision, by name; never "answer the questions".
// This reads the plan's own words: a tripwire for the shape of the 7 Oct plan.
const KEVIN_SIGNIN_SAY_RE = /\b(?:sign|log)[ -]?(?:in|on)\b|\blogin\b/i;
const KEVIN_CODE_SAY_RE = /\b(?:codes?|passcodes?|one-time|verification|authentication)\b/i;
const KEVIN_STATEMENT_SAY_RE = /\byour own (?:statement|declaration)\b|\bstatement of truth\b/i;
// A press the robot may never make (submit, send, pay, file, sign...), his mid-plan too (7 Oct 2026):
// the confirmation statement's draft reopens only through its own SUBMIT.
const KEVIN_PRESS_SAY_RE = /\b(?:press|click)\s+(?:the\s+)?['"‘“]?(?:submit|send|pay|buy|order|file|sign|complete|check ?out)\b/i;
// What only he can give, named after its verb: set aside before the check. A code is his when it is
// named as his (personal, security, sort, a 6-digit code) or as one sent to him; "type the SIC code"
// is a form answer. The span never crosses "and", "from" or "answers": "type the answers from the
// card" is the robot's work.
const ENTRY_VERB = String.raw`(?:type|typing|enter|entering|add|adding|paste|pasting|fill\s+in|filling\s+in)`;
const ENTRY_SPAN = String.raw`(?:\s+(?!(?:and|then|or|from|as|answers?|values?)\b)[\w'’-]+){0,5}?\s+`;
const HIS_DETAILS = String.raw`(?:(?:personal|authentication|auth|security|verification|one-time|access|sort|2fa|mfa|sms|otp|\w+-digit)\s+codes?`
  + String.raw`|codes?(?=(?:\s+[\w'’@.-]+){0,6}?\s+(?:emailed|texted|sent|emails|texts|sends|received|receives?|shows?|displays?|authenticator)\b)`
  + String.raw`|passcodes?|passwords?|pins?|keys?|memorable\s+(?:word|information|date)|security\s+(?:questions?|answers?)`
  + String.raw`|national\s+insurance\s+number|credentials|(?:payment|debit|credit|bank)\s+card(?:\s+(?:details|number))?|card\s+(?:details|number)`
  + String.raw`|account\s+numbers?|bank\s+details)`;
const KEVIN_ONLY_RE = new RegExp([
  String.raw`\b${ENTRY_VERB}\b${ENTRY_SPAN}${HIS_DETAILS}\b`,
  // "Enter the code", "Enter the code from your phone": the code itself, with no other word naming it.
  String.raw`\b${ENTRY_VERB}\s+(?:the|your|a|this)\s+codes?(?=\s*(?:[.,;:)!]|$|\s+(?:from|on|in|that|it|they|your)\b))`,
  String.raw`\b(?:type|typing|enter|entering)\s+your\s+(?:usual\s+|own\s+)?(?:email(?:\s+address)?|username|user\s+name|login(?:\s+details)?|sign[ -]?in\s+details)\b`,
  // His signature, typed as his name.
  String.raw`\b(?:type|typing|enter|entering)\s+your\s+(?:full\s+)?name\s+(?:as|for)\s+(?:your|the|a)\s+(?:e-?)?signature\b`,
  // His declarations, however he ticks or answers them.
  String.raw`\btick(?:ing)?\s+(?:the\s+|both\s+|all\s+|each\s+)?(?:(?:two|three|2|3)\s+)?(?:declarations?|confirmations?|(?:declaration|confirmation)\s+box(?:es)?)\b`,
  String.raw`\btick(?:ing)?\s+(?:the\s+)?box(?:es)?\s+(?:to|that)\s+(?:agree|accept|confirm|declare)\b`,
  String.raw`\banswer(?:ing)?\s+(?:the\s+)?(?:\w+\s+)?(?:declarations?|security\s+questions?)(?:\s+questions?)?\b`,
  // A key on the keyboard, not a typed answer.
  String.raw`\b(?:press|hit)\s+(?:the\s+)?enter\b`,
].join('|'), 'gi');
// The robot's work, asked of Kevin: typing or ticking answers, or copying them off the card.
const COPYING = String.raw`\b(?:each|every|all(?:\s+the)?)\s+questions?\b|\bthe\s+questions\b|\bexactly as\b`
  + String.raw`|\b(?:as|from|in|on)\s+the\s+screenshot\b|\bscreenshot\s+shows\b|\bas (?:the card|listed)\b|\bas shown (?:on|in) the (?:card|screenshot)\b`
  + String.raw`|\b(?:shown|listed) on the card\b|\bfrom (?:the|your) card\b|\bthe rest of the form\b|\bcomplete the form\b|\bcopy\b|\bput in\b`
  + String.raw`|\b(?:each|every) page\b|\bdecide (?:every|each|all)\b`;
const KEVIN_REENTRY_RE = new RegExp(String.raw`\bre-?(?:enter|type)(?:ing)?\b|\bretyp(?:e|ing)\b|\bfill(?:ing)?\b|\benter(?:ing)?\b`
  + String.raw`|\btyp(?:e|ing)\b(?!\s+of\b)|\btick(?:ing)?\b`
  + String.raw`|\banswer(?:ing)?\s+(?:the|each|every|all|as|exactly|whether|them|these|those|it|yes|no|questions?)\b|` + COPYING, 'i');
// His own statement is his to make (the answer itself), but never the robot's answers typed again.
const KEVIN_STATEMENT_REENTRY_RE = new RegExp(String.raw`\bre-?(?:enter|type)(?:ing)?\b|\bretyp(?:e|ing)\b|\bfill(?:ing)?\b|\benter(?:ing)?\b`
  + String.raw`|\btyp(?:e|ing)\b(?!\s+of\b)|` + COPYING, 'i');
// The words in TEXT that ask Kevin for the robot's work, or '' when there are none.
function kevinRobotWork(text, statement = false) {
  const t = String(text || '').replace(KEVIN_ONLY_RE, ' ');
  const m = t.match(statement ? KEVIN_STATEMENT_REENTRY_RE : KEVIN_REENTRY_RE);
  return m ? m[0] : '';
}
const ROBOT_WORK_HELP = 'The robot fills every answer the plan\'s sources hold, as goto, click, check, select and fill steps; '
  + 'Kevin\'s part is only his sign-in, a code, card or bank details, his declarations, submit and pay. '
  + 'A question the sources cannot answer goes on his card as a decision, by name.';
// What the window says when the robot stops before Kevin's part (7 Oct 2026). A plan now leaves him
// only the last step, so a stop earlier must say that everything from there is his, never read as
// "your part is the declarations" over a form the robot left half done.
function stuckBanner(stuck, why) {
  return `The robot stopped at step ${stuck.step} (${String((stuck && stuck.error) || '').slice(0, 160)}). Everything from here is `
    + `yours: finish by hand, or close this window. At the end: ${why}.`;
}

// "Replace a key" (finding 20261118-agent-dispatch-1352): on 18 Nov a plan sent Kevin to paste an eBay key into
// + Replace a key when the private key register had no row for it, so the app could not take it. A plan that sends
// him there now names the key in "key", and that name must be on the register (`key-register.py names`, names
// only, never a value), or the plan is refused at its dry run and again before the window opens.
// Tied to the Robot sign-in app, never to the bare words (attack on PR 1069): "replace a key for the front door" is
// a house key. It fires on a text that names the app (or writes its key box as a name: "+ Replace a key",
// "replace-a-key") AND speaks of replacing or pasting a key, in any wording ("Replace the key", "Replace an API
// key", "Paste the new key into the robot sign-in app"). "key safe" and "keyboard" are not a key.
const ROBOT_APP_RE = /robot(?:'s)?[\s-]*sign[\s-]*in|\+\s*replace[\s-]+a[\s-]+key|replace-a-key/i;
const KEY_ACT_RE = /\b(?:replac|past|swap|renew|updat)\w*\b/i;
const A_KEY_RE = /\bkeys?\b(?![\s-]*(?:safe|ring|fob)\b)/i;
function sendsToReplaceKey(text) {
  const t = String(text || '');
  return ROBOT_APP_RE.test(t) && KEY_ACT_RE.test(t) && A_KEY_RE.test(t);
}
function registeredKeyNames() {
  let out;
  try {
    out = execFileSync('python3', [process.env.KEY_REGISTER_SCRIPT || path.join(REPO, 'scripts', 'key-register.py'), 'names'],
      { encoding: 'utf8', timeout: 30000 });
  } catch (e) {
    die(`could not read the key register's names, so a plan that sends Kevin to Replace a key was not checked: ${String(e.stderr || e.message || e).trim().slice(0, 200)}`);
  }
  return new Set(String(out).split('\n').map(l => l.split('\t')[0].trim()).filter(Boolean));
}

function assertHandoverPlan(plan, now = new Date()) {
  if (!plan || !Array.isArray(plan.steps) || !plan.steps.length) die('the plan has no steps');
  // Each text on its own, so a house key in one step and the app in another never add up to a key paste.
  const toReplace = [plan.why, plan.label, ...plan.steps.map(s => s && s.say)].some(sendsToReplaceKey);
  if (toReplace) {
    if (typeof plan.key !== 'string' || !plan.key.trim()) {
      die('this plan sends Kevin to "Replace a key" but does not name the key: add "key": "<its name in `python3 scripts/key-register.py names`>"');
    }
    if (!registeredKeyNames().has(plan.key.trim())) {
      die(`this plan sends Kevin to "Replace a key" for "${plan.key.trim()}", which the key register does not list, so the app cannot take it. `
        + 'The register must list the key before he is sent there.');
    }
  }
  if (!String(plan.why || '').trim()) die('the plan needs "why": what Kevin does when it is his turn (for example "tick the declarations and pay")');
  const whyAsks = kevinRobotWork(plan.why);
  if (whyAsks) die(`the plan's "why" asks Kevin to "${whyAsks}". ${ROBOT_WORK_HELP}`);
  // An answer that holds only until a day (the DWP form's arrears answer, scripts/rent_form_plan.py):
  // after that day, London time, the window does not open on it. Its card is raised again with a fresh count.
  if (plan.validUntil !== undefined) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(plan.validUntil))) die(`the plan's "validUntil" must be a date (YYYY-MM-DD), got "${plan.validUntil}"`);
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London' }).format(now);
    if (today > plan.validUntil) die(`this plan's answers were good until ${plan.validUntil}, and a rent has fallen due since. The rent check raises a fresh card.`);
  }
  // "answers" (7 Oct 2026): the exact words of each radio or tick box the robot may answer although
  // they read like a declaration ("Is the registered office correct?" Yes). Each is quoted in the
  // plan's "sources", which is what makes it a sourced answer; a declaration in the first person, or
  // a submit, pay, send, file or sign, is never one.
  if (plan.answers !== undefined) {
    if (!Array.isArray(plan.answers) || plan.answers.some(a => typeof a !== 'string' || !a.trim())) {
      die('the plan\'s "answers" must be a list of the exact words of each answer the robot may give');
    }
    for (const a of plan.answers) {
      if (HARD_ACTION_RE.test(a) || NEARBY_DECLARATION_RE.test(a)) die(`the plan names "${a}" in "answers": a declaration, submit, payment or signature is Kevin's, never a named answer`);
      if (!String(plan.sources || '').includes(a)) die(`the plan names "${a}" in "answers" but its "sources" never quote it: say where that answer comes from`);
    }
  }
  // "carryOn" (9 Oct 2026): the robot goes on page by page from where the steps end. Its facts are
  // the only source the planner may answer from, so a plan without them cannot carry on.
  // "factsFor" (Nov 2026): whose form it is, so the stored facts (scripts/form-facts.js) are read first.
  // Only its shape is checked here; the file is read by storedFactsFor. With it, carryOn's own facts may be empty.
  if (plan.factsFor !== undefined) {
    const f = plan.factsFor;
    const okOwner = f && (f.owner === undefined || (typeof f.owner === 'string' && f.owner.trim()));
    const okProps = f && (f.properties === undefined || (Array.isArray(f.properties) && f.properties.every(r => typeof r === 'string' && r.trim())));
    if (!f || typeof f !== 'object' || Array.isArray(f) || !okOwner || !okProps || (f.owner === undefined && f.properties === undefined)) {
      die('the plan\'s "factsFor" must be {"owner": "<name>", "properties": ["<address>", ...]} with at least one of the two');
    }
  }
  if (plan.carryOn !== undefined) {
    const c = plan.carryOn;
    const facts = c && (Array.isArray(c.facts) ? c.facts.join('\n') : String(c.facts || ''));
    if (!c || typeof c !== 'object' || (!facts.trim() && plan.factsFor === undefined)) die('the plan\'s "carryOn" needs "facts": every answer the form may ask for, one per line, from its sources');
    if (c.maxPages !== undefined && !(Number(c.maxPages) >= 1 && Number(c.maxPages) <= CARRY_ON_MAX_PAGES)) die(`"carryOn.maxPages" must be 1 to ${CARRY_ON_MAX_PAGES}`);
  }
  plan.steps.forEach((s, i) => {
    const d = s && s.do;
    if (!HANDOVER_STEPS.has(d)) die(`step ${i + 1} is "${d}". A handover plan never submits, pays or uploads: the last click is Kevin's.`);
    if (s.frame !== undefined && frameShapeProblem(s)) die(`step ${i + 1} names a frame: ${frameShapeProblem(s)}.`);
    if ([s.selector, s.for, s.gone, s.untilSelector].some(x => ENTER_FRAME_RE.test(String(x || '')))) {
      die(`step ${i + 1}: a selector may not reach into a frame by itself; name the frame in "frame".`);
    }
    // "labelIs" only means something on a check step, and a misspelt key would be dropped without a word (attack on PR 1069).
    if (s.labelIs !== undefined && (d !== 'check' || typeof s.labelIs !== 'string' || !s.labelIs.trim())) {
      die(`step ${i + 1}: "labelIs" is the exact words of the label, on a check step only.`);
    }
    for (const k of Object.keys(s || {})) {
      const known = STEP_KEYS.find(x => x.toLowerCase() === k.toLowerCase());
      if (known && known !== k) die(`step ${i + 1} has "${k}": the robot reads "${known}", so "${k}" would be ignored.`);
    }
    if (d === 'press' && !HANDOVER_KEYS.has(String(s.key || ''))) {
      die(`step ${i + 1} presses "${s.key}". A handover presses only Tab and Space: Enter can submit a form, and an arrow key picks a radio answer.`);
    }
    if (d === 'kevin' && (!String(s.say || '').trim() || !(s.untilUrl || s.untilSelector || s.untilText))) {
      die(`step ${i + 1} (kevin) needs "say" and one of untilUrl, untilSelector, untilText: what he does and how the robot knows he has.`);
    }
    if (d === 'kevin') {
      const say = String(s.say);
      const statement = KEVIN_STATEMENT_SAY_RE.test(say);
      const last = i === plan.steps.length - 1;
      if (!last && !statement && !KEVIN_SIGNIN_SAY_RE.test(say) && !KEVIN_CODE_SAY_RE.test(say) && !KEVIN_PRESS_SAY_RE.test(say)) {
        die(`step ${i + 1} (kevin) sits in the middle of the plan and is not his sign-in, a code only he receives, a press only he `
          + `may make (submit, send, pay), or a reason or declaration only he can give (one the robot's guard refuses, which its `
          + `say calls "your own statement"). Every step before Kevin's last one is the robot's. ${ROBOT_WORK_HELP}`);
      }
      const asks = kevinRobotWork(say, statement);
      if (asks) die(`step ${i + 1} (kevin) asks Kevin to "${asks}". ${ROBOT_WORK_HELP}`);
    }
  });
  return plan;
}

// {{today}} in a value: today's date the way UK forms want it (DD/MM/YYYY, London).
function fillTokens(v, now = new Date()) {
  if (typeof v !== 'string') return v;
  const d = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', day: '2-digit', month: '2-digit', year: 'numeric' }).format(now);
  return v.replace(/\{\{today\}\}/g, d);
}

async function turnBanner(page, text) {
  await page.evaluate(t => {
    let b = document.getElementById('od-your-turn');
    if (!b) {
      b = document.createElement('div');
      b.id = 'od-your-turn';
      // At the bottom and click-through: at the top it sat on a page's own buttons and
      // swallowed the robot's clicks (found by the test on 30 Sep 2026).
      b.style.cssText = 'position:fixed;bottom:0;left:0;right:0;z-index:2147483647;pointer-events:none;background:#1f6f43;color:#fff;' +
        'font:600 15px -apple-system,system-ui,sans-serif;padding:10px 16px;text-align:center;box-shadow:0 -2px 6px rgba(0,0,0,.3)';
      document.documentElement.appendChild(b);
    }
    b.textContent = t;
  }, text).catch(() => {});   // a page that blocks scripts still gets the window; the terminal says it too
}

// What a click, press or tick would act on, in words: the element, the control it sits
// inside (a span inside a Buy button), their labels however attached, and aria-labelledby.
// Throws (the step is then stuck and the window his) on a final action, a declaration
// tick box, or a target it cannot read.
// Is the step after this one a HARD control on this same page, or Kevin's own press of one?
async function nextIsHard(page, n) {
  if (!n) return false;
  if (n.do === 'kevin') return HARD_ACTION_RE.test(String(n.say || '').replace(/\b(?:sign|log)[ -]?(?:in|on)\b/gi, ' '));
  if (!['click', 'press', 'check'].includes(n.do)) return false;
  if (HARD_ACTION_RE.test(String(n.selector || ''))) return true;
  if (!page) return false;                 // its frame is not up yet: guarded in its own right when it is reached
  const loc = page.locator(n.selector).first();
  // A selector this page cannot even parse, or a control not on it: not "on the same page". The next
  // step is guarded in its own right when the robot reaches it.
  const here = await loc.count().catch(() => 0);
  if (!here) return false;
  const words = await loc.evaluate(el => {
    const c = el.closest('button,a,label,input,[role=button],[role=link]') || el;
    return [c.innerText || c.textContent || '', c.value || '', c.getAttribute('aria-label') || ''].join(' ');
  }).catch(e => { throw new Error(`could not read the step after this one, so this one was not touched: ${String(e.message || e).slice(0, 100)}`); });
  return HARD_ACTION_RE.test(words);
}
// A radio or tick box whose own words, exactly, are one the plan names in "answers".
function planNamed(seen, answers) {
  const mine = String((seen && (seen.option || seen.boxOption)) || '').replace(/\s+/g, ' ').trim();
  return !!(seen && seen.tick && mine && Array.isArray(answers)
    && answers.some(a => String(a).replace(/\s+/g, ' ').trim() === mine));
}

async function assertNotFinalAction(page, s, ctx = {}) {
  // Tab only moves between fields: nothing is pressed. (Arrow keys select in a radio group,
  // so a handover never presses them: review round 4.)
  if (s.do === 'press' && s.key !== 'Space') return;
  const presses = ['click', 'press', 'check'].includes(s.do);
  if (presses && HARD_ACTION_RE.test(String(s.selector || ''))) throw new Error(`refused: "${s.selector}" looks like the final action, which is Kevin's`);
  let seen;
  try {
    seen = await page.locator(s.selector).first().evaluate(el => {
      const textOf = (n, attr) => String(n.getAttribute(attr) || '').split(/\s+/).filter(Boolean)
        .map(id => { const t = document.getElementById(id); return t ? t.textContent || '' : ''; });
      // The question a control answers: all its labels, the fieldset legend, the group's aria
      // text and a placeholder. Read for declarations (and, on a text box, a signature) only,
      // so a "Yes" to "I declare..." is his however it is given (review rounds 3 and 4).
      // The words around it, for a question set in plain text beside its answers (an <h3> or
      // <span> next to Yes and No: review round 5): the largest box round it that is under 300
      // characters and holds no other question's control (a text box, a dropdown, or a radio of
      // another group; Yes/No buttons belong together), without any dropdown's options (round 6).
      const nearby = c => {
        // The answers' own words ("Yes No") are not the question: the climb goes on past them (round 8).
        const own = [];
        for (const g of (c.name ? Array.from(document.getElementsByName(c.name)) : [c])) {
          if (g.labels) for (const l of g.labels) own.push(String(l.innerText || l.textContent || '').trim());
        }
        const beyond = x => own.reduce((y, l) => (l ? y.split(l).join(' ') : y), x).replace(/\s+/g, '').length > 0;
        let t = '';
        for (let n = c.parentElement; n && n !== document.body; n = n.parentElement) {
          const other = Array.from(n.querySelectorAll('input,select,textarea,[role=radio],[role=checkbox]')).some(o => o !== c
            && !['button', 'submit', 'reset', 'image', 'hidden'].includes(String(o.type || '').toLowerCase())
            && !(c.name && o.name === c.name));
          if (other && t && beyond(t)) break;   // read until there are words: a consent row, or a styled span round the box, can hold an email box too (round 7)
          let x = String(n.innerText || '');
          for (const sel of n.querySelectorAll('select')) if (sel.innerText) x = x.split(sel.innerText).join(' ');   // an empty one would split every letter
          x = x.replace(/\s+/g, ' ').trim();
          if (x.length > 300) break;
          t = x;
        }
        return t;
      };
      const question = c => {
        const q = [];
        if (c.labels) for (const l of c.labels) q.push(l.textContent || '');
        // A label naming the control's name, not an id (forms round 2, as snapshotForm reads it): more words
        // for the guard to read, never fewer.
        if (!c.id && c.name && !document.getElementById(c.name)) {
          const n = CSS.escape(c.name);
          const ls = document.querySelectorAll(`label[for="${n}"]`);
          if (ls.length === 1 && document.querySelectorAll(`input[name="${n}"],select[name="${n}"],textarea[name="${n}"]`).length === 1) q.push(ls[0].textContent || '');
        }
        const fs = c.closest('fieldset'); const lg = fs && fs.querySelector('legend');
        if (lg) q.push(lg.textContent || '');
        for (const n of [c, c.closest('[role=radiogroup],[role=group]')].filter(Boolean)) {
          q.push(n.getAttribute('aria-label') || '', ...textOf(n, 'aria-labelledby'), ...textOf(n, 'aria-describedby'));
        }
        q.push(c.getAttribute('placeholder') || '');
        return q;
      };
      const squash = a => a.join(' ').replace(/\s+/g, ' ').slice(0, 600);
      // A text box or dropdown is not pressed: its question ("What year did you buy it?") is
      // not a Buy button (found on AXA, 30 Sep 2026), but it can still answer a declaration.
      const type = String(el.type || '').toLowerCase();
      const entry = ['TEXTAREA', 'SELECT'].includes(el.tagName)
        || (el.tagName === 'INPUT' && !['submit', 'button', 'image', 'reset', 'checkbox', 'radio'].includes(type));
      if (entry) {
        const options = el.tagName === 'SELECT'
          ? Array.from(el.options).map(o => ({ value: o.value, label: (o.label || o.textContent || '').replace(/\s+/g, ' ').trim() })) : null;
        return { entry: true, words: '', question: squash(question(el)), around: options ? nearby(el) : '', tick: false, options };
      }
      // Anything else is read, a plain div with a click listener included (review round 2).
      // A control, never a region: role="main" or "dialog" would read the whole page (round 3).
      const host = el.closest('button,a,label,summary,input,[onclick],[role=button],[role=link],[role=checkbox],' +
        '[role=radio],[role=menuitem],[role=tab],[role=switch],[role=option]') || el;
      const control = host.tagName === 'LABEL' ? host.control : host;
      // A label clicked for a control on show that takes no pointer (RightSure, 15 Nov 2026: snapshotForm now
      // names its label where it once named the input) is read as the control would be, all its labels
      // included, so the label route refuses all the input route did. Any other label keeps the reading
      // below (AXA, 30 Sep 2026: the control's other label is the question, not the option).
      const onShow = n => { const r = n.getBoundingClientRect(); const st = getComputedStyle(n); return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none' && Number(st.opacity) !== 0; };
      const asControl = host.tagName === 'LABEL' && !!control && onShow(control) && getComputedStyle(control).pointerEvents === 'none';
      const ctype = control ? String(control.type || '').toLowerCase() : '';
      const crole = control ? String(control.getAttribute('role') || '').toLowerCase() : '';
      const parts = [];
      for (const n of new Set([el, host, control].filter(Boolean))) {
        parts.push(n.innerText || n.textContent || '', n.value || '', n.getAttribute('aria-label') || '', n.getAttribute('title') || '');
        // A pressed control's labels, however attached (a label wrapping a tick box). Not
        // when the robot clicks one label: the control's other label is the question
        // ("How would you like to pay?"), not the option (found on AXA, 30 Sep 2026).
        if (n.labels && !(host.tagName === 'LABEL' && n === control && !asControl)) for (const l of n.labels) parts.push(l.textContent || '');
        parts.push(...textOf(n, 'aria-labelledby'));
      }
      // An answer: a tick box, radio, ARIA toggle, or a short button such as "Yes" (round 4).
      const own = control ? String(control.innerText || control.textContent || control.value || '').trim() : '';
      // A radio's own option text, read from its labels only, for a site's named answers; a tick
      // box's the same way, for the plan's named answers (7 Oct 2026).
      const labelled = (k) => control && ctype === k && control.labels
        ? Array.from(control.labels).map(l => String(l.textContent || '')).join(' ').replace(/\s+/g, ' ').trim() : '';
      const option = labelled('radio');
      const boxOption = labelled('checkbox');
      const answer = !!control && (['checkbox', 'radio'].includes(ctype) || ['checkbox', 'radio', 'switch'].includes(crole)
        || control.hasAttribute('aria-checked') || control.hasAttribute('aria-pressed')
        || ((control.tagName === 'BUTTON' || crole === 'button') && own.length <= 12));
      return { entry: false, words: squash(parts), question: answer ? squash(question(control)) : '', around: answer ? nearby(control) : '', tick: answer, option,
               boxOption, value: control ? String(control.value || '') : '' };
    }, null, { timeout: Math.min(Number(s.timeout) || 20000, 60000) });
  } catch (e) {
    throw new Error(`could not read what "${s.selector}" is, so it was not touched: ${String(e.message || e).slice(0, 120)}`);
  }
  if (seen.entry) {
    if (s.do === 'select') {
      // The option it picks can be the declaration itself ("I agree with all the assumptions"): round 5.
      const pick = seen.options ? pickOption(seen.options, String(s.label !== undefined ? s.label : s.value)).option : null;
      const asked = ((pick ? pick.label : '') + ' ' + seen.question).trim();
      if (DECLARATION_RE.test(asked) || NEARBY_DECLARATION_RE.test(seen.around)) throw new Error(`refused: "${(asked + ' ' + seen.around).trim().slice(0, 80)}" reads like a declaration, which is Kevin's`);
    }
    if (s.do === 'fill' && SIGNATURE_RE.test(seen.question)) throw new Error(`refused: "${seen.question.slice(0, 80)}" looks like a signature, which is Kevin's`);
    return;
  }
  if (!presses) return;
  if (HARD_ACTION_RE.test(seen.words) && !namedAnswer(page.url(), seen)) throw new Error(`refused: "${seen.words.trim().slice(0, 60)}" looks like the final action, which is Kevin's`);
  const asked = (seen.words + ' ' + seen.question).trim();
  const declaration = () => new Error(`refused: "${(asked + ' ' + seen.around).trim().slice(0, 80)}" reads like a declaration, which is Kevin's`);
  // His declarations, in the first person: never the robot's, named or not.
  if (seen.tick && (NEARBY_DECLARATION_RE.test(asked) || NEARBY_DECLARATION_RE.test(seen.around))) throw declaration();
  const soft = seen.tick ? DECLARATION_RE.test(asked) : SOFT_PRESS_RE.test(seen.words);
  if (!soft) return;
  if (planNamed(seen, ctx.answers)) return;
  if (!MOVES_ON_RE.test(seen.words)) {
    if (seen.tick) throw declaration();
    throw new Error(`refused: "${seen.words.trim().slice(0, 60)}" looks like the final action, which is Kevin's`);
  }
  if (await nextIsHard(ctx.nextPage === undefined ? page : ctx.nextPage, ctx.next)) {
    throw new Error(`refused: "${seen.words.trim().slice(0, 60)}" is the last step before a submit, pay or send on this page, which is Kevin's`);
  }
}

// A radio whose own option text is one of the site's named `answers`, exactly, and whose words
// say nothing else the guard refuses. Only a radio, only on that site, only those words.
function namedAnswer(url, seen) {
  if (!seen || !seen.tick || !seen.option) return false;
  let h;
  try { h = new URL(url).hostname.toLowerCase(); } catch { return false; }
  // The exact host only: a sub-domain of the named site is not the named form.
  const site = loadSites()[h];
  if (!site || !Array.isArray(site.answers) || !site.answers.includes(seen.option)) return false;
  // Only the option's own words are set aside, and its value when that is the same words in another
  // spelling ("direct-rent-payment"): anything else the guard reads still counts.
  const wordsOf = t => String(t || '').replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const own = new Set(wordsOf(seen.option));
  let rest = seen.words.split(seen.option).join(' ');
  if (seen.value && wordsOf(seen.value).every(w => own.has(w))) rest = rest.split(seen.value).join(' ');
  return !FINAL_ACTION_RE.test(rest);
}

// A goto to an address worded like the last step (/checkout/confirm) is his too.
function assertNotFinalUrl(u) {
  let words;
  try { const x = new URL(u); words = decodeURIComponent(x.pathname + ' ' + x.search).replace(/[^a-z]+/gi, ' '); } catch { words = String(u); }
  if (FINAL_ACTION_RE.test(words)) throw new Error(`refused: ${u} looks like the final step, which is Kevin's`);
}

// A signed-in page can keep a hidden change-password form: only a box he can see counts
// (review round 2: a hidden one timed the sign-in wait out).
async function visiblePasswordFieldCount(page) {
  // A site that blocks scripts falls back to counting every box: slower to move on, never early.
  try { return await page.locator('input[type=password]:visible').count(); } catch { return passwordFieldCount(page); }
}

// Waits while Kevin does his own step (a sign-in). Reads only where the page is
// and whether an element or words are there: never a field's value.
async function waitForKevin(page, s, maxMs, onTick) {
  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline) {
    if (page.isClosed()) return false;
    if (onTick) onTick();
    try {
      const seen = (s.untilUrl && page.url().includes(s.untilUrl))
        || (s.untilSelector && await page.locator(s.untilSelector).first().isVisible())
        || (s.untilText && (await domText(page, 20000)).includes(s.untilText));
      // Never while a password box is still on the page: a sign-in page can carry the
      // same words, and the robot must not move on while he is still typing (review).
      if (seen && Number(await visiblePasswordFieldCount(page)) === 0) return true;
    } catch { /* mid-navigation: look again */ }
    await new Promise(r => setTimeout(r, 1000));
  }
  return false;
}

const FILLING = 'The robot is filling this in for you: hands off until this bar says Your turn.';

// Runs the plan up to Kevin's turn. A step that fails does not throw: the window
// stays his, with the step named, so he can finish by hand. A plan with "carryOn" goes on
// from where its steps end, or past a step whose box or button was not there (the Swinton
// plans' missing email box, 9 Oct 2026), page by page to the price. A refusal (the guard,
// the allowlist, the credential check) is never carried past.
async function runHandover(page, plan, opts = {}) {
  const done = [];
  // The boxes the plan's own steps filled since its last move (a goto, click, press or his step), handed to the
  // carry-on so a box he changes there can be told from one the site filled (review round 3).
  let pageFills = new Set();
  const onward = async () => {
    const c = await carryOn(page, plan, Object.assign({}, opts, { pageFills: [...pageFills] }));
    return { done: done.concat(c.done), stuck: c.stuck, end: c.end || null };
  };
  for (let i = 0; i < plan.steps.length; i++) {
    const s = plan.steps[i];
    try {
      // A {{fact:...}} the facts file could not supply (forms round 2): this step fails, and is carried past as a missing box is.
      if (opts.factsMissing && opts.factsMissing.has(i)) throw new Error(`the fact ${opts.factsMissing.get(i)} is not on file`);
      // Belt (review R5): a step still holding a token in ANY field (a selector, dialogText, url, say), or a
      // malformed one, never runs.
      if (malformedIn(s)) throw new Error(`the fact token "${malformedIn(s).slice(0, 60)}" is not on file`);
      if (JSON.stringify(s).includes('{{fact:')) {
        const m = JSON.stringify(s).match(/\{\{fact:([^{}@"]*)/);
        throw new Error(`the fact ${(m ? m[1] : '').trim() || 'token'} is not on file`);
      }
      if (s.do === 'kevin') {
        if (opts.skipKevin) continue;            // a dry run: his steps are skipped, and still seen by the step before
        if (s.goto) {
          if (!hostAllowed(s.goto)) throw new Error(retiredRefusal(s.goto) || `${s.goto} is not on the allowlist`);
          await page.goto(s.goto, { waitUntil: 'domcontentloaded', timeout: 45000 });
        }
        await turnBanner(page, 'Your turn: ' + s.say + ' The robot carries on when you have.');
        const ok = await waitForKevin(page, s, opts.kevinMs || Math.min(Number(s.minutes) || 10, 20) * 60 * 1000, opts.onTick);
        if (!ok) throw new Error('not done in time: ' + s.say);
        done.push({ do: 'kevin', executed: true, say: s.say });
        pageFills = new Set();
        await turnBanner(page, FILLING);
        continue;
      }
      // The step after this one is read in ITS frame (none yet: it is guarded in its own right when reached).
      const next = plan.steps[i + 1];
      const nextPage = next && next.frame !== undefined ? await frameFor(page, next, 2000).catch(() => null) : page;
      const guard = { next, answers: plan.answers, nextPage };
      if (s.frame !== undefined) {
        // Inside a frame the guard reads the very element the step then acts on (runFrameStep).
        done.push(await runFrameStep(page, s, { guard: ['click', 'check', 'select', 'fill'].includes(s.do) ? guard : null }));
      } else {
        if (['click', 'press', 'check', 'select', 'fill'].includes(s.do)) await assertNotFinalAction(page, s, guard);
        if (s.do === 'goto') assertNotFinalUrl(s.url);
        const r = await runSteps(page, [s], false, null);
        done.push(...r.done);
      }
      if (['fill', 'select', 'check'].includes(s.do)) pageFills.add(s.selector); else pageFills = new Set();
      if (opts.onTick) opts.onTick();
      if (!opts.quiet) await turnBanner(page, FILLING);   // a new page drops the bar: put it back (not in a dry run's screenshot)
    } catch (e) {
      const error = String((e && e.message) || e).slice(0, 300);
      if (plan.carryOn && s.do !== 'kevin' && CARRY_PAST_RE.test(error) && !NEVER_PAST_RE.test(error)) {
        done.push({ do: s.do, executed: false, error, carriedOnPast: true });
        return onward();
      }
      return { done, stuck: { step: i + 1, do: s.do, error } };
    }
  }
  return plan.carryOn ? onward() : { done, stuck: null };
}

// The window is his until he closes it (the tab, the window or Chrome itself).
// Never closes it on him (review: a 45-minute cut-off could land mid-payment). capMs is
// for tests only; onTick keeps the robots' hold fresh while the window is his.
async function waitForWindowClose(ctx, capMs, onTick) {
  const deadline = capMs ? Date.now() + capMs : Infinity;
  let closed = false;
  ctx.once('close', () => { closed = true; });
  while (!closed && Date.now() < deadline) {
    if (!ctx.pages().length) break;
    if (onTick) onTick();
    await new Promise(r => setTimeout(r, 1500));
  }
}

// ── The robot carries on (Kevin, 9 Oct 2026) ─────────────────────────────────
// "It signs in, starts doing stuff, but then it gets stuck. It asks me to do one thing and then
// doesn't carry on again. It's basically opening up a page and then expecting me to do everything
// for it." A plan is written before it runs, so it could only cover pages an agent had seen: the
// Everywhen plan filled page 1 (22 steps) and handed him "the claims and declaration questions, then
// read the price"; both Swinton plans died at step 18 on a box that is not there when he is signed in.
// A plan with "carryOn" now goes on from where its steps end (or past a step whose box was missing):
// the robot reads the page, a planner maps each question to the plan's facts, and Next moves it on,
// page after page, until the price is on screen. A question no fact answers is HIS, by name: in his
// window the robot waits for him to answer it and press Next, then carries on; in a dry run it stops
// and the agent puts it on his card.
// DECLARATIONS ARE HIS PAGE (review, 9 Oct 2026). Kevin ruled the robot may answer declarations from
// his standing answers, but three review rounds showed no reading of an arbitrary insurer's page can
// say for certain which question a box answers (a list under a legend, a block inserted above Next, a
// vague label), and a wrong declaration can void a policy. So a page whose form mentions claims,
// convictions, CCJs, bankruptcy, refused or cancelled insurance, charges or a first-person declaration
// is handed to him whole: the robot touches nothing on it and carries on once he presses Next.
// MAPPED PAGES (estate fix 3, Nov 2026). One exception, and only one shape of it: a page in
// scripts/declaration-maps.json, matched by its exact address, its exact text from the first declaration
// question to the end, and exactly the mapped questions with their exact Yes and No radios. On that page
// the robot fills the other questions as on any page, then answers No to a mapped question only when his
// standing answers file (HANDOVER_DIR/standing-answers.json, its "exact" list) holds his own No to those
// exact words for the owner this plan is for, the question is not marked his, and it names nothing on the
// never list (convictions, insolvency and the rest: NEVER_ROBOT_RE). It never presses Next there: the page
// is always his to check. Anything not exactly as mapped is the whole page handed to him, as before; no
// reading of a page decides which box answers which declaration.
// The planner never decides alone: it may answer only a radio, tick box, dropdown or text box the robot
// read on the page, citing one whole fact line and giving that line's own words, and press only a
// button worded as moving on, read again the moment before it is pressed.
// FORMS ROUND 2 (15 Nov 2026). Three gaps closed, each narrow. (A) The checks accept a Yes or No whose
// question IS the fact line's label word for word, a negated option ("Not Listed") only when the line's whole
// value IS that option, and a read-only combobox, filled by clicking its one option of that exact text.
// (B) A scripted step may read a fact by key ({{fact:<key>}}), resolved before the window opens. (C) What
// Kevin answers in his own window, on a page that is not a declaration hand-over, to a question the robot
// listed for him (or a box the robot filled that he changed) is RECORDED in the facts file's "captured" list,
// written after his window closes: never a declaration, a loss, a never-list question, a password, card, bank
// or identity detail. A record never answers anything: the agent files real facts from it with `set`. (D) A
// mapped page may grow by a declared optional group (scripts/declaration-maps.json) and stay mapped, and a
// typeahead combobox is filled by its one exact option. The declaration rules above are unchanged.
const STANDING_FILE = () => process.env.AGENT_STANDING_ANSWERS || path.join(HANDOVER_DIR, 'standing-answers.json');
const { DECLARATION_TOPIC_RE, namesGasSafety } = require('./declaration-words');   // shared with form-facts.js, which never stores one
const normWords = t => String(t || '').replace(/\s+/g, ' ').trim().toLowerCase();
// A form that asks for a declaration, anywhere in it however long: his page.
function declarationWords(text) {
  const t = String(text || '');
  const m = t.match(DECLARATION_TOPIC_RE) || t.match(NEARBY_DECLARATION_RE);
  return m ? m[0] : '';
}

// The facts on his standing file that every quote form may ask (his address, email-only contact,
// monthly instalments). Never fatal: a missing or unreadable file only means fewer facts.
function loadStandingFacts(file = STANDING_FILE()) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Array.isArray(raw && raw.facts) ? raw.facts.map(String) : [];
  } catch { return []; }
}

// ── Mapped declaration pages (estate fix 3, Nov 2026) ─────────────────────────────────────────────
// The built-in maps are public (the site's own wording only). AGENT_DECLARATION_MAPS is for tests: a map
// in that file counts only when its host is this machine, so the switch can never widen which real
// sites get robot-answered declarations.
const DECLARATION_MAPS_FILE = path.join(__dirname, 'declaration-maps.json');
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
const ID_SELECTOR_RE = /^#[A-Za-z][A-Za-z0-9_-]*$/;
const nonEmpty = v => typeof v === 'string' && v.trim() !== '';
// A loopback map's host with its port ("127.0.0.1:5123"), exactly; anything else is not loopback.
function loopbackHost(h) {
  try { const u = new URL(`http://${h}`); return u.host === String(h).toLowerCase() && LOOPBACK_HOSTS.has(u.hostname); } catch { return false; }
}
// Each map checked whole: a map with any bad part is dropped, never half used. Never throws: a file that
// cannot be read means no mapped page (the page is handed to him whole, as before), with the reason.
function loadDeclarationMaps() {
  const override = process.env.AGENT_DECLARATION_MAPS;
  const file = override || DECLARATION_MAPS_FILE;
  let raw;
  try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) {
    return { maps: [], problems: [`the declaration maps file ${file} cannot be read: ${String(e.message || e).slice(0, 160)}`] };
  }
  const maps = [], problems = [];
  if (!raw || !Array.isArray(raw.maps)) return { maps, problems: [`the declaration maps file ${file} has no "maps" list`] };
  raw.maps.forEach((m, i) => {
    const bad = why => problems.push(`declaration map ${i + 1}${m && nonEmpty(m.site) ? ` (${m.site})` : ''}: ${why}`);
    if (!m || typeof m !== 'object' || ![m.site, m.host, m.path, m.tail, m.text].every(nonEmpty)) return bad('needs site, host, path, tail and text');
    if (!normWords(m.text).endsWith(normWords(m.tail))) return bad('its text does not end with its tail');
    if (!Array.isArray(m.items) || !m.items.length || !m.items.every(it => Array.isArray(it) && it.length === 2 && it.every(nonEmpty))) {
      return bad('needs "items": every question on the page as [kind, question], in order');
    }
    if (override && !loopbackHost(m.host)) return bad(`host ${m.host} is not this machine, so a test file cannot map it`);
    if (!override && !/^[a-z0-9.-]+$/.test(m.host)) return bad(`host ${m.host} is not a plain host name`);
    if (!m.path.startsWith('/')) return bad('path must start with /');
    const qs = m.questions;
    if (!Array.isArray(qs) || !qs.length) return bad('has no questions');
    const tail = normWords(m.tail), ids = new Set(), sels = new Set();
    for (const q of qs) {
      if (!q || typeof q !== 'object' || ![q.id, q.text, q.name, q.yes, q.no, q.yesValue, q.noValue].every(nonEmpty)) return bad('a question needs id, text, name, yes, no, yesValue and noValue');
      if (!ID_SELECTOR_RE.test(q.yes) || !ID_SELECTOR_RE.test(q.no)) return bad(`"${q.id}": yes and no must be fixed #id selectors`);
      if (ids.has(q.id) || sels.has(q.yes) || sels.has(q.no) || q.yes === q.no) return bad(`"${q.id}": an id or selector repeats`);
      if (!tail.includes(normWords(q.text))) return bad(`"${q.id}": its words are not in the tail`);
      ids.add(q.id); sels.add(q.yes); sels.add(q.no);
    }
    // Its questions, in order, are the radios among its items.
    const radios = m.items.filter(([k, t]) => k === 'radio' && qs.some(q => normWords(q.text) === normWords(t))).map(([, t]) => normWords(t));
    if (radios.join('\n') !== qs.map(q => normWords(q.text)).join('\n')) return bad('its questions are not radios in its items, in the same order');
    // Forms round 2 D1: a declared group of questions the page inserts after one of its own non-declaration
    // questions (RightSure's occupation and business type, once an occupation type is chosen). Every item in it is
    // a typed or picked box whose words are no declaration and nothing on the never list; one bad part drops the map.
    const optional = [];
    if (m.optional !== undefined) {
      if (!Array.isArray(m.optional)) return bad('"optional" must be a list of groups');
      for (const g of m.optional) {
        if (!g || typeof g !== 'object' || !nonEmpty(g.after) || !Array.isArray(g.items) || !g.items.length) return bad('an optional group needs "after" and "items"');
        const afterHits = m.items.filter(([, t]) => normWords(t) === normWords(g.after));
        if (afterHits.length !== 1 || qs.some(q => normWords(q.text) === normWords(g.after)) || declarationWords(g.after) || neverRobot(g.after)) {
          return bad(`optional group: "${g.after}" is not one of the map's own non-declaration questions`);
        }
        for (const it of g.items) {
          if (!Array.isArray(it) || it.length !== 2 || !it.every(nonEmpty) || !['text', 'select', 'combobox', 'number', 'date', 'email', 'tel'].includes(it[0])
            || declarationWords(it[1]) || neverRobot(it[1])) return bad(`optional group after "${g.after}": ${JSON.stringify(it)} is not a plain non-declaration question`);
        }
        optional.push({ after: g.after, items: g.items.map(([k, t]) => [k, t]) });
      }
    }
    maps.push({ optional, site: m.site, host: m.host.toLowerCase(), path: m.path, tail: m.tail, text: m.text, items: m.items.map(([k, t]) => [k, t]), loopback: !!override,
      questions: qs.map(q => ({ id: q.id, text: q.text, name: q.name, yes: q.yes, no: q.no, yesValue: q.yesValue, noValue: q.noValue, his: q.his ? String(q.his) : '' })) });
  });
  return { maps, problems };
}

// Kevin's exact approvals: his own No to one site's exact question words, for named owners, with where he
// said it. Read only, never written by code. A missing file or list means no covers; anything else wrong
// drops that entry (or the whole list) and says why. Never throws: the live window always opens.
const COVER_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
function loadExactCovers(file = STANDING_FILE()) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch (e) {
    if (e.code === 'ENOENT') return { covers: [], problems: [] };
    return { covers: [], problems: [`the standing answers file cannot be read: ${String(e.message || e).slice(0, 160)}`] };
  }
  let data;
  try { data = JSON.parse(raw); } catch (e) { return { covers: [], problems: [`the standing answers file is not valid JSON: ${String(e.message || e).slice(0, 160)}`] }; }
  if (!data || typeof data !== 'object' || !Object.prototype.hasOwnProperty.call(data, 'exact')) return { covers: [], problems: [] };
  if (!Array.isArray(data.exact)) return { covers: [], problems: ['the standing answers "exact" is not a list'] };
  const covers = [], problems = [];
  data.exact.forEach((c, i) => {
    const ok = c && typeof c === 'object' && [c.site, c.question, c.said, c.date].every(nonEmpty)
      && COVER_DATE_RE.test(c.date) && !Number.isNaN(Date.parse(c.date + 'T00:00:00Z'))
      && Array.isArray(c.owners) && c.owners.length > 0 && c.owners.every(nonEmpty) && c.pick === 'No';
    if (!ok) { problems.push(`standing answers "exact" entry ${i + 1} was not used: it needs site, question, said, a YYYY-MM-DD date, a list of owners and pick "No"`); return; }
    covers.push({ site: c.site, question: c.question, pick: 'No', owners: c.owners.slice(), said: c.said, date: c.date });
  });
  return { covers, problems };
}

// A question the robot never answers, whatever his covers say: crime, insolvency, motoring, "anything
// else", material facts, and any declaration in the first person.
// NEVER_ROBOT_RE: in scripts/declaration-words.js (forms round 2), read at the top of this file with NEARBY_DECLARATION_RE.
// A question naming other people. On its own it is never the robot's; the only door is an exact cover
// of those words (which every robot answer needs anyway), and the never list still comes first.
const OTHER_PEOPLE_RE = /\b(any persons? to be insured|anyone|any other persons?|directors?|partners?|tenants?)\b/i;
const neverRobot = t => NEVER_ROBOT_RE.test(String(t || '')) || NEARBY_DECLARATION_RE.test(String(t || ''));
// The words an item carries, as declarationPage reads them: its question and every option label.
const itemWords = i => [i.question, i.option || ''].concat((i.options || []).map(o => (typeof o === 'string' ? o : o.label))).join(' ');
// The page's address on a map's terms: the exact host (with its port for a loopback map, and https for a
// real one), and the path with one trailing slash taken off.
function mapForUrl(maps, url) {
  let u;
  try { u = new URL(String(url || '')); } catch { return null; }
  let p = u.pathname;
  if (p.length > 1 && p.endsWith('/')) p = p.slice(0, -1);
  const hits = (maps || []).filter(m => (m.loopback ? u.host === m.host : (u.protocol === 'https:' && u.hostname === m.host)) && p === m.path);
  return hits.length === 1 ? hits[0] : null;
}

// The two targets snapshotForm gives a radio with this #id: the input itself when it is shown, or its one
// visible label when the input is hidden behind it (RightSure styles the label as the button).
const radioTargets = sel => [sel, `label[for="${sel.slice(1)}"] >> nth=0`];
// Is this snapshot EXACTLY a mapped page? null when anything differs (the old rule then hands the page
// over whole). FIRST (the default) is the first look in a run, before anything on the page is touched:
// the whole form text and every question, kind and order must be the map's. A re-check later in the same
// visit (after a planner step or a tick) may see validation words added, so it needs the tail exact and
// the questions still exactly the map's. When it holds, each mapped question carries the robot's
// decision: its own No only under one exact cover for this owner, never on a question that is his or on
// the never list. OWNERWHY says why there is no owner, when the caller knows.
const sameItems = (snap, map) => snap.items.length === map.items.length
  && snap.items.every((it, k) => it.kind === map.items[k][0] && normWords(it.question) === normWords(map.items[k][1]));
// D1 (later in a visit only): the base items, with each declared optional group either wholly present, in order,
// straight after its own question, or wholly absent. Half a group, a group elsewhere or anything extra: false.
function sameItemsOrGroups(snap, map) {
  const is = (it, [k, q]) => !!it && it.kind === k && normWords(it.question) === normWords(q);
  let j = 0;
  for (const base of map.items) {
    if (!is(snap.items[j], base)) return false;
    j++;
    for (const g of (map.optional || []).filter(x => normWords(x.after) === normWords(base[1]))) {
      if (g.items.every((gi, n) => is(snap.items[j + n], gi))) j += g.items.length;
    }
  }
  return j === snap.items.length;
}
function mappedDeclarations(snap, url, { covers = [], ownerKey = null, maps, first = true, ownerWhy = '' } = {}) {
  if (!snap || !Array.isArray(snap.items)) return null;
  const map = mapForUrl(maps === undefined ? loadDeclarationMaps().maps : maps, url);
  if (!map) return null;
  // At first sight the base list exactly; later in the visit a declared optional group may have appeared (D1).
  if (!(sameItems(snap, map) || (!first && sameItemsOrGroups(snap, map)))) return null;
  if (first && normWords(snap.formText) !== normWords(map.text)) return null;
  const text = normWords(snap.formText), tail = normWords(map.tail);
  if (!tail || !text.endsWith(tail)) return null;
  if (declarationWords(text.slice(0, text.length - tail.length)) !== '') return null;
  const asked = snap.items.filter(i => declarationWords(itemWords(i)) !== '');
  if (asked.length !== map.questions.length) return null;
  const owner = nonEmpty(ownerKey) ? ownerKey : null;
  const questions = [];
  for (let k = 0; k < map.questions.length; k++) {
    const q = map.questions[k], item = asked[k];
    if (item.kind !== 'radio' || normWords(item.question) !== normWords(q.text)) return null;
    const opts = item.options || [];
    if (opts.length !== 2) return null;
    const yes = opts.filter(o => o.label === 'Yes'), no = opts.filter(o => o.label === 'No');
    if (yes.length !== 1 || no.length !== 1 || !radioTargets(q.yes).includes(yes[0].target) || !radioTargets(q.no).includes(no[0].target)) return null;
    let decision;
    if (q.his || neverRobot(q.text)) decision = { robot: false, why: 'always your own answer' };
    else {
      const sameWords = (covers || []).filter(c => c.site === map.site && normWords(c.question) === normWords(q.text));
      const forOwner = owner ? sameWords.filter(c => Array.isArray(c.owners) && c.owners.includes(owner)) : [];
      if (!sameWords.length) {
        decision = { robot: false, why: OTHER_PEOPLE_RE.test(q.text) ? 'it asks about other people, and your standing answers do not cover these exact words'
          : 'your standing answers do not cover these exact words' };
      }
      else if (!owner) decision = { robot: false, why: nonEmpty(ownerWhy) ? ownerWhy : 'this plan does not say whose policy it is' };
      else if (!forOwner.length) decision = { robot: false, why: `not covered for ${owner}` };
      else if (forOwner.length > 1 || forOwner[0].pick !== 'No') decision = { robot: false, why: `your standing answers hold these words more than once for ${owner}` };
      else decision = { robot: true, pick: 'No', said: forOwner[0].said, date: forOwner[0].date };
    }
    questions.push({ id: q.id, text: q.text, name: q.name, yes: q.yes, no: q.no, yesValue: q.yesValue, noValue: q.noValue, item, decision });
  }
  return { map, questions };
}

// The robot's one press on a declaration: the mapped No, and only when the element IS that No. Each of
// the No input and its Yes twin must be exactly one input[type=radio] with the mapped id, the mapped group
// name and the mapped value, with exactly ONE label, that label shown and reading exactly "No" (or "Yes").
// The input is never clicked with the pointer: on RightSure it sits under its label with pointer-events
// off, and a click on it never settles (measured live, 15 Nov 2026). The one label is clicked; if that
// throws, the one element with the exact id gets a DOM click, and nothing else does.
// Neither may already be ticked Yes. Read back after: this No ticked, its Yes not. Throws on anything else;
// an error after a click was tried carries `clicked: true`, so the hand-over says to check that answer.
// It does not go through assertNotFinalAction's declaration refusal: the map and his cover are its
// authority. A final action's words on it are still refused.
function mappedRadioProblem(x, sel, label, name, value) {
  if (!x || !x.radio || x.count !== 1 || x.id !== sel.slice(1)) return `"${sel}" is not exactly one radio with that id`;
  if (x.name !== name) return `"${sel}" is not in the group "${name}"`;
  if (String(x.value || '').trim().toLowerCase() !== String(value).trim().toLowerCase()) return `"${sel}" sends "${x.value}", not "${value}"`;
  if (!Array.isArray(x.labels) || x.labels.length !== 1) return `"${sel}" has ${Array.isArray(x.labels) ? x.labels.length : 'no'} labels, not exactly one`;
  if (!x.labels[0].shown) return `the label of "${sel}" is not shown`;
  if (x.labels[0].text !== label) return `the label of "${sel}" reads "${x.labels[0].text}", not "${label}"`;
  return '';
}
async function clickMappedNo(page, q) {
  if (!ID_SELECTOR_RE.test(q.no) || !ID_SELECTOR_RE.test(q.yes)) throw new Error(`refused: "${q.no}" is not a fixed #id selector`);
  if (![q.name, q.yesValue, q.noValue].every(nonEmpty)) throw new Error(`refused: the map gives "${q.id}" no group name or values`);
  const read = () => page.evaluate(([noId, yesId]) => {
    const clean = t => String(t || '').replace(/\s+/g, ' ').trim();
    const shown = el => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none' && Number(s.opacity) !== 0; };
    const of = id => {
      const all = document.querySelectorAll('#' + CSS.escape(id));
      const el = all[0];
      if (!el) return null;
      const labels = Array.from(el.labels || []);
      return { count: all.length, radio: el.tagName === 'INPUT' && String(el.type).toLowerCase() === 'radio', id: el.id, name: el.name, value: el.value,
        inputShown: shown(el), checked: !!el.checked, labels: labels.map(l => ({ text: clean(l.textContent), shown: shown(l), forId: l.htmlFor || '' })),
        words: [el.value, el.getAttribute('aria-label'), el.getAttribute('title')].concat(labels.map(l => l.textContent)).map(clean).join(' ') };
    };
    return { no: of(noId), yes: of(yesId) };
  }, [q.no.slice(1), q.yes.slice(1)]);
  const s = await read();
  const bad = mappedRadioProblem(s.no, q.no, 'No', q.name, q.noValue) || mappedRadioProblem(s.yes, q.yes, 'Yes', q.name, q.yesValue);
  if (bad) throw new Error(`refused: ${bad}`);
  if (HARD_ACTION_RE.test(s.no.words)) throw new Error(`refused: "${s.no.words.slice(0, 60)}" looks like the final action, which is Kevin's`);
  if (s.yes.checked) throw new Error(`refused: "${q.text}" is already answered Yes on the page`);
  // Already No when the robot arrived: not its tick. Nothing is clicked, and the caller says so.
  if (s.no.checked) return 'already';
  const tried = msg => Object.assign(new Error(msg), { clicked: true });
  {
    // Its one label, found by its for= or as the label round the input.
    const id = q.no.slice(1);
    const label = s.no.labels[0].forId === id ? page.locator(`label[for="${id}"]`) : page.locator(q.no).locator('xpath=ancestor::label[1]');
    if (await label.count() !== 1) throw new Error(`refused: the No of "${q.text}" could not be found as one label to click`);
    try {
      await label.click({ timeout: 5000 });
    } catch (e1) {
      let ok;
      try {
        // Re-checked on the element itself, in the same breath as the click: the one element with the id, a
        // connected radio, not disabled, in the mapped group, sending the mapped No value.
        ok = await page.evaluate(({ i, name, value }) => {
          const all = document.querySelectorAll('#' + CSS.escape(i));
          const el = all.length === 1 ? all[0] : null;
          if (!el || !el.isConnected || el.tagName !== 'INPUT' || String(el.type).toLowerCase() !== 'radio' || el.disabled
            || el.name !== name || String(el.value || '').trim().toLowerCase() !== String(value).trim().toLowerCase()) return false;
          el.click();
          return true;
        }, { i: id, name: q.name, value: q.noValue });
      } catch (e2) { throw tried(`"${q.text}": No could not be clicked (${String(e1.message || e1).slice(0, 80)}; then ${String(e2.message || e2).slice(0, 80)})`); }
      // The label click was tried, so this counts as tried: the hand-over asks him to check it.
      if (!ok) throw tried(`"${q.text}": the label could not be clicked (${String(e1.message || e1).slice(0, 80)}), and its input was no longer one enabled radio sending "${q.noValue}" in "${q.name}"`);
    }
  }
  let after;
  try { after = await read(); } catch (e) { throw tried(`"${q.text}": No could not be read back (${String(e.message || e).slice(0, 120)})`); }
  if (!(after.no && after.no.checked && after.yes && !after.yes.checked)) throw tried(`"${q.text}": No did not read back as ticked`);
  return 'ticked';
}

const CARRY_ON_MAX_PAGES = 25;
const CARRY_ON_ROUNDS = 3;            // rounds on one page: an answer can reveal follow-up questions
const EMPTY_BOX_MAX = 8;              // boxes named on a hand-over: enough to act on, short enough to read
const CARRY_ON_KEVIN_MS = 20 * 60 * 1000;
// The buttons that end the robot's part when the page shows a price: the quote is ready to buy.
const BUY_RE = /\b(buy|purchase|pay|payment|check ?out|place (?:my |your )?order|proceed to (?:payment|checkout)|complete (?:my |your )?(?:purchase|order|payment))\b/i;
// The only words the robot presses to move on. Anything else ("No", "Yes, that is right") can be an
// answer, so it is his (review, 9 Oct 2026).
const MOVE_ON_RE = /^(?:next|next step|continue|save and continue|proceed|get (?:a |my |your )?(?:quote|quotes|price)|see (?:my |your )?(?:quote|quotes|price)|find (?:my |an |the )?address|look ?up address|search|calculate(?: my)?(?: quote| price)?)\s*[>›»→]?$/i;

// What the page asks, in a form the planner can answer: every visible question with a target the
// robot can act on. Radios are grouped by name and their option labels are the targets (Acturis forms
// hide the input and style the label). A group's question is the text round it with its own answer
// labels taken out, so "No" is never read as part of the question.
async function snapshotForm(page) {
  return page.evaluate(() => {
    const clean = t => String(t || '').replace(/\s+/g, ' ').trim();
    const shown = el => {
      if (!el || !el.getBoundingClientRect) return false;
      const r = el.getBoundingClientRect(); const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none' && Number(s.opacity) !== 0;
    };
    const cssId = id => '#' + CSS.escape(id);
    const path = el => {
      const parts = []; let n = el;
      while (n && n.nodeType === 1 && n !== document.body) {
        let i = 1, s = n; while ((s = s.previousElementSibling)) if (s.tagName === n.tagName) i++;
        parts.unshift(`${n.tagName.toLowerCase()}:nth-of-type(${i})`); n = n.parentElement;
      }
      return 'body > ' + parts.join(' > ');
    };
    const target = el => {
      if (el.id && document.querySelectorAll(cssId(el.id)).length === 1) return cssId(el.id);
      if (el.name && document.getElementsByName(el.name).length === 1) return `[name="${CSS.escape(el.name)}"]`;
      return path(el);
    };
    const byId = ids => String(ids || '').split(/\s+/).filter(Boolean).map(i => { const t = document.getElementById(i); return t ? t.textContent : ''; }).join(' ');
    const isControl = o => !['button', 'submit', 'reset', 'image', 'hidden'].includes(String(o.type || '').toLowerCase());
    // The text of N without the given elements (a group's own labels, any dropdown's options).
    const textWithout = (n, drop) => {
      const c = n.cloneNode(true);
      const marks = new Set(drop);
      const walkPair = (a, b) => { if (marks.has(a)) { b.remove(); return; } const ac = Array.from(a.children), bc = Array.from(b.children); for (let i = 0; i < ac.length; i++) if (bc[i]) walkPair(ac[i], bc[i]); };
      walkPair(n, c);
      c.querySelectorAll('select,option,script,style').forEach(x => x.remove());
      return clean(c.textContent);
    };
    // The words round a control: the largest box round it under 300 characters holding no other
    // question's control, less the control's own labels.
    const around = (c, own) => {
      let t = '';
      for (let n = c.parentElement; n && n !== document.body; n = n.parentElement) {
        const other = Array.from(n.querySelectorAll('input,select,textarea')).some(o => o !== c && isControl(o) && !(c.name && o.name === c.name));
        if (other) break;
        const x = textWithout(n, own);
        if (x.length > 300) break;
        t = x;
      }
      return t;
    };
    // A label whose for= names the control's NAME, not an id (react-bootstrap-typeahead on RightSure, 15 Nov
    // 2026: the input has no id). Only when the control has no id, no element has that id, exactly one
    // control has that name, and exactly one label names it.
    const byNameLabel = c => {
      if (c.id || !c.name || document.getElementById(c.name)) return null;
      const n = CSS.escape(c.name);
      if (document.querySelectorAll(`input[name="${n}"],select[name="${n}"],textarea[name="${n}"]`).length !== 1) return null;
      const ls = document.querySelectorAll(`label[for="${n}"]`);
      return ls.length === 1 ? ls[0] : null;
    };
    const question = c => {
      const q = [];
      if (c.labels) for (const l of c.labels) q.push(l.textContent);
      const nl = byNameLabel(c); if (nl) q.push(nl.textContent);
      const fs = c.closest('fieldset'); const lg = fs && fs.querySelector('legend'); if (lg) q.push(lg.textContent);
      q.push(c.getAttribute('aria-label') || '', byId(c.getAttribute('aria-labelledby')), c.getAttribute('placeholder') || '');
      // A box with its own label is asked by that label; the words around it can hold the next question.
      const own = clean(q.join(' '));
      return (own || around(c, [])).slice(0, 400);
    };
    // The heading of the section a box sits in (ruling 4, review round 4): a site can put "Gas safety" in a
    // heading over a question that does not say it ("Is the certificate current?"). The nearest visible h1-h6
    // or role=heading before the box, in page order. A title styled as plain text is not seen, and a gas
    // heading carries on until the next one: wider than the section, which only ever sends a question to him.
    const heads = Array.from(document.querySelectorAll('h1,h2,h3,h4,h5,h6,[role=heading]')).filter(shown);
    const sectionOf = el => {
      let s = '';
      for (const h of heads) { if (h.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING) s = h.textContent; else break; }
      return clean(s).slice(0, 120);
    };
    const items = []; const groups = {};
    for (const el of document.querySelectorAll('input,select,textarea')) {
      const type = String(el.type || '').toLowerCase();
      if (['hidden', 'submit', 'button', 'reset', 'image', 'file', 'password'].includes(type)) continue;
      if (type === 'radio' || type === 'checkbox') {
        // The label he would click when the box itself is hidden; the shortest one is the option.
        const labels = Array.from(el.labels || []).filter(l => shown(l) && clean(l.textContent)).sort((a, b) => clean(a.textContent).length - clean(b.textContent).length);
        // An input that takes no pointer (RightSure's sit under their labels with pointer-events off, 15 Nov
        // 2026) is clicked by its label, as a hidden one is: a click on the input itself never settles. Only
        // when its id is unique and that label points at it by for=; otherwise the input stays the target.
        const noPointer = shown(el) && getComputedStyle(el).pointerEvents === 'none' && labels[0]
          && el.id && document.querySelectorAll(cssId(el.id)).length === 1 && labels[0].htmlFor === el.id;
        const clickable = shown(el) && !noPointer ? el : labels[0];
        if (!clickable) continue;
        const t = clickable === el ? target(el) : (el.id ? `label[for="${CSS.escape(el.id)}"] >> nth=${Array.from(document.querySelectorAll(`label[for="${CSS.escape(el.id)}"]`)).indexOf(labels[0])}` : target(labels[0]));
        const option = clean(labels.length ? labels[0].textContent : el.value);
        if (type === 'radio' && el.name) {
          let g = groups[el.name];
          if (!g) {
            g = groups[el.name] = { kind: 'radio', question: '', section: sectionOf(el), options: [], _el: el };
            items.push(g);
          }
          // Only the option's own label is taken out of the question: a form can tie its question label to the box too.
          g.options.push({ label: option, target: t, checked: !!el.checked, _labels: labels.slice(0, 1) });
        } else {
          items.push({ kind: 'checkbox', question: question(el), section: sectionOf(el), option, target: t, checked: !!el.checked });
        }
        continue;
      }
      if (!shown(el)) continue;
      // A typed input hidden from assistive tech is the page's own machinery (the typeahead's hint box), not a
      // question. Only an <input> of a typed kind: a select, textarea, radio or tick box keeps its old reading.
      if (el.tagName === 'INPUT' && ['text', 'search', 'tel', 'email', 'number', 'url', 'date'].includes(type || 'text') && el.getAttribute('aria-hidden') === 'true') continue;
      // A typed box that opens a list ("combobox"): still a typed value for the planner, chosen from the list.
      const combo = el.tagName === 'INPUT' && String(el.getAttribute('role') || '').toLowerCase() === 'combobox'
        && String(el.getAttribute('aria-haspopup') || '').toLowerCase() === 'listbox';
      const it = { kind: el.tagName === 'SELECT' ? 'select' : (el.tagName === 'TEXTAREA' ? 'text' : (combo ? 'combobox' : (type || 'text'))),
                   question: question(el), section: sectionOf(el), target: target(el), value: clean(el.value).slice(0, 120), required: !!el.required };
      if (el.tagName === 'SELECT') {
        it.options = Array.from(el.options).map(o => clean(o.label || o.textContent)).filter(Boolean).slice(0, 60);
        it.value = el.selectedIndex >= 0 && el.options[el.selectedIndex] ? clean(el.options[el.selectedIndex].label || el.options[el.selectedIndex].textContent) : '';
      }
      items.push(it);
    }
    // A radio group's question: its legend, else the words round the group less its own labels.
    for (const g of Object.values(groups)) {
      const el = g._el;
      const fs = el.closest('fieldset'); const lg = fs && fs.querySelector('legend');
      const ownLabels = [].concat(...g.options.map(o => o._labels));
      let q = lg ? clean(lg.textContent) : '';
      if (!q) {
        let best = '';
        for (let n = el.parentElement; n && n !== document.body; n = n.parentElement) {
          const all = Array.from(n.querySelectorAll('input,select,textarea')).filter(isControl);
          if (all.some(o => o.name !== el.name)) break;
          const x = textWithout(n, ownLabels); if (x.length > 300) break; best = x;
        }
        q = best;
      }
      g.question = q.slice(0, 400);
      delete g._el;
      for (const o of g.options) delete o._labels;
    }
    const buttons = [];
    for (const el of document.querySelectorAll('button,input[type=submit],input[type=button],a[role=button],[role=button],a.btn,a.button')) {
      if (!shown(el)) continue;
      const text = clean(el.innerText || el.value || el.getAttribute('aria-label') || '');
      if (!text || text.length > 40) continue;
      buttons.push({ kind: 'button', text, target: target(el) });
    }
    const headings = Array.from(document.querySelectorAll('h1')).filter(shown).map(h => clean(h.textContent)).filter(Boolean).slice(0, 4);
    const errors = Array.from(document.querySelectorAll('[role=alert],.error,.errors,.validation-message,.field-validation-error,.error-message,[aria-invalid=true]'))
      .filter(shown).map(e => clean(e.innerText || e.getAttribute('aria-label') || '')).filter(Boolean).slice(0, 10);
    const body = clean(document.body.innerText || '');
    const prices = (body.match(/£\s?\d[\d,]*(?:\.\d{2})?[^.£]{0,40}/g) || []).slice(0, 8);
    // The forms' whole text, however long: every <form> that holds a visible answer, and the smallest
    // box round the answers that sit in no form (a footer's "Make a claim" link stays outside both).
    const inputs = Array.from(document.querySelectorAll('input,select,textarea')).filter(el => isControl(el) && String(el.type || '').toLowerCase() !== 'password'
      && (shown(el) || Array.from(el.labels || []).some(shown)));
    const boxes = new Set(inputs.map(i => i.closest('form')).filter(Boolean));
    const loose = inputs.filter(i => !i.closest('form'));
    if (loose.length) {
      let box = loose[0].parentElement;
      while (box && box !== document.body && !loose.every(i => box.contains(i))) box = box.parentElement;
      boxes.add(box || document.body);
    }
    const formText = Array.from(boxes).map(b => clean(b.innerText || '')).join(' | ');
    return { url: location.href, title: document.title, headings, errors, prices, formText, items: items.slice(0, 90), buttons: buttons.slice(0, 40) };
  });
}

// Where a page stands: its address and main headings. A follow-up question appearing is not a move.
function pageSignature(snap) {
  return JSON.stringify([String(snap.url).split('#')[0], snap.headings]);
}
// He has moved the page on: a new address or headings, or none of the questions he was handed left.
function movedOn(before, now) {
  if (pageSignature(before) !== pageSignature(now)) return true;
  const was = new Set(before.items.map(i => i.question).filter(Boolean));
  return was.size > 0 && !now.items.some(i => was.has(i.question));
}

// The model the planner uses: the platform's default (js/ai-models.js), never a literal here.
function plannerModel() {
  try {
    const m = /default:\s*'([^']+)'/.exec(fs.readFileSync(path.join(REPO, 'js', 'ai-models.js'), 'utf8'));
    if (m) return m[1];
  } catch { /* said below */ }
  throw new Error('js/ai-models.js has no default model, so the page planner cannot run');
}

const PLANNER_SCHEMA = {
  type: 'object',
  properties: {
    steps: { type: 'array', items: { type: 'object', properties: {
      do: { type: 'string', enum: ['fill', 'select', 'click', 'check'] }, target: { type: 'string' }, value: { type: 'string' },
      question: { type: 'string' }, source: { type: 'string' } }, required: ['do', 'target', 'question', 'source'] } },
    next: { type: ['string', 'null'] },
    unknown: { type: 'array', items: { type: 'string' } },
    done: { type: 'string', enum: ['no', 'price', 'blocked'] },
    reason: { type: 'string' },
  },
  required: ['steps', 'next', 'unknown', 'done'],
};
const PLANNER_RULES = [
  'You fill in ONE page of a UK web form (an insurance quote, usually) inside a robot browser for Kevin Brittain.',
  'Answer only from FACTS. Every step names in "source" the ONE whole fact line it used, copied exactly. A Yes or No needs a fact line about that same thing.',
  'Use only the targets listed on the page items. To answer a radio question, click the target of the option you choose. Never click a button as a step: the only button you may name is "next".',
  'A typed value ("fill") must be copied exactly from the fact line you cite (dates as DD/MM/YYYY; TODAY is given).',
  'A combobox takes a fill with the exact text of the option wanted.',
  'If no fact answers a question the page needs, put the question in "unknown" and do not guess. Skip optional questions no fact answers.',
  'Leave a question alone when its current value is already right.',
  'A fact line whose label ends with a tag in square brackets ("Year built [12 Test Lane]: 1930") is about that house only. Cite it only for a question about that house; if the page does not say which house it is asking about, put the question in "unknown".',
  'Never answer a declaration (claims, convictions, CCJs, bankruptcy, insurance refused or cancelled, charges, "I declare"): put it in "unknown". Kevin answers those himself.',
  'Never touch: a password, card or bank details, a signature, a final "I declare / I confirm the information is true" box, or any Buy, Pay, Purchase, Submit, Confirm, Accept or Agree button.',
  'Contact or marketing preferences: email only, never phone, SMS, text, post or WhatsApp. Payment: monthly instalments.',
  'When every needed question on this page is answered, set "next" to the target of the button that moves on (Next, Continue, Get a quote, Find address when an address lookup is needed). Otherwise null.',
  'Set "done" to "price" when this page shows the quote price to buy, "blocked" (with "reason") when the site says it cannot quote, else "no".',
].join('\n');

function claudePlanner(input) {
  const bin = process.env.AGENT_CLAUDE_BIN || path.join(os.homedir(), '.local', 'bin', 'claude');
  const env = { ...process.env };
  // The robots' own token (never on the command line); a desktop session's keychain login goes stale.
  const tokenFile = path.join(os.homedir(), '.config', 'od', 'claude_oauth_token');
  if (!env.CLAUDE_CODE_OAUTH_TOKEN && fs.existsSync(tokenFile)) env.CLAUDE_CODE_OAUTH_TOKEN = fs.readFileSync(tokenFile, 'utf8').trim();
  const r = require('child_process').spawnSync(bin, ['-p', '--model', plannerModel(), '--output-format', 'json',
    '--json-schema', JSON.stringify(PLANNER_SCHEMA), '--tools', '', '--setting-sources', '', '--strict-mcp-config',
    '--no-session-persistence', '--system-prompt', PLANNER_RULES], {
    input: JSON.stringify(input), cwd: os.tmpdir(), env, encoding: 'utf8', timeout: 180000, maxBuffer: 8 * 1024 * 1024 });
  if (r.error) throw new Error(`the page planner could not run: ${r.error.message}`);
  let out;
  try { out = JSON.parse(r.stdout); } catch { throw new Error(`the page planner gave no answer (exit ${r.status}): ${String(r.stderr || r.stdout).slice(0, 200)}`); }
  if (out.is_error || !out.structured_output) throw new Error(`the page planner failed: ${String(out.result || out.subtype || '').slice(0, 200)}`);
  return out.structured_output;
}

function planner() {
  // Tests stand a planner in (a module exporting one function); a run uses the robots' Claude.
  return process.env.AGENT_HANDOVER_PLANNER ? require(path.resolve(process.env.AGENT_HANDOVER_PLANNER)) : claudePlanner;
}

const lineKey = t => normWords(t).replace(/[.;,\s]+$/, '');
const squashFact = t => normWords(t).replace(/[\s,£]/g, '');
const tokensOf = t => normWords(t).match(/[a-z0-9]+/g) || [];
// What a fact line says: the part after its first colon (the whole line when it has none).
const valueSide = line => { const s = String(line); const i = s.indexOf(':'); return i < 0 ? s : s.slice(i + 1); };
// A typed value is the cited line's own words: in its VALUE side (spaces, commas and £ aside), a short
// value as a whole word of it, never a fragment ("0" inside "2009"); or it is today. The label never
// backs a value: "Trees over 20 ft within 30 ft: No" never backs a typed 20.
function valueInLine(v, line) {
  const want = squashFact(fillTokens(v));
  if (!want) return false;
  if (want === squashFact(fillTokens('{{today}}'))) return true;
  const said = valueSide(line);
  if (want.length < 3) return tokensOf(said).includes(want);
  return squashFact(said).includes(want);
}
const COMMON_WORDS = new Set(['property', 'insurance', 'insured', 'there', 'which', 'would', 'other', 'about', 'years', 'house',
  'please', 'select', 'answer', 'question', 'details', 'currently', 'within', 'under']);
const stems = t => new Set(tokensOf(t).filter(w => w.length >= 5 && !COMMON_WORDS.has(w)).map(w => w.slice(0, 6)));
// A picked option is the cited line's own words. A Yes or No comes from a line about the same thing
// ("Listed: No" for "Is the property listed?") holding that one answer and no other; any other option,
// every word of it in what the line says it IS (the part after "never", "not" or "no" set aside, so
// "email only; never phone" never ticks Phone), and never an option worded with a negation.
// A "Label: value" line (Nov 2026) must ALSO hold the answer in its value and, for a Yes or No, its
// subject in its label with any "[house]" tag taken out: "House in multiple occupation (HMO): No" never
// ticks HMO, and a "No" or a word inside an address never answers anything. Both checks only ever ADD to
// the first, so a line refused before is refused still.
// Forms round 2 (15 Nov 2026, the real RightSure property page): two narrow doors, each exact.
//  - A1: a Yes or No whose subject is all short words ("Is the property sub-let?") shares no stem, so the
//    subject also counts when the question IS the line's label word for word (exactLabel below).
//  - A3: an option worded with a negation ("Not Listed") stays refused unless the line's whole value IS
//    that option ("Listed building: Not listed") and its label shares the question's subject.
// A select's hint in its label ("What is the dwelling type?Please select an option": RightSure) is taken
// off for that comparison only; the snapshot still reports the question as the page shows it.
const SELECT_HINT_RE = /\s*please\s+(?:select\s+an\s+option|choose\b[^?]*|enter\b[^?]*)\s*$/i;
function bareQuestion(q) {
  let s = String(q || '');
  const i = s.indexOf('?');
  if (i >= 0) s = s.slice(0, i + 1) + s.slice(i + 1).replace(SELECT_HINT_RE, '');
  return s.replace(/\s*\?+\s*$/, '');
}
// A "Label: value" line's label, any "[house]" tag taken out; '' for a line with no colon.
const lineLabel = text => { const i = String(text).indexOf(':'); return i < 0 ? '' : String(text).slice(0, i).replace(/\[[^\]]*\]/g, ' '); };
// The question, bare, is the line's label, bare, word for word (lineKey on both). Never for a no-colon line,
// and never for a line tagged with a house (review R3): "Sub-let [12 Test Lane]: No" is about that house only,
// so it is matched by the stems rule or not at all.
function exactLabel(question, text) {
  const i = String(text).indexOf(':');
  if (i < 0 || /\[[^\]]*\]/.test(String(text).slice(0, i))) return false;
  const label = lineKey(bareQuestion(lineLabel(text)));
  return !!label && label === lineKey(bareQuestion(question));
}
function pickInLine(label, line, question = '') {
  const words = tokensOf(label);
  if (!words.length) return false;
  const text = String(line);
  const colon = text.indexOf(':');
  const inValue = new Set(tokensOf(valueSide(text)));
  if (words.length === 1 && /^(yes|no)$/.test(words[0])) {
    const yn = new Set(tokensOf(text).filter(w => w === 'yes' || w === 'no'));
    const subject = stems(question);
    const sameLabel = exactLabel(question, text);   // A1: the one alternative to a shared stem
    if (!(yn.size === 1 && yn.has(words[0]) && ([...stems(text)].some(w => subject.has(w)) || sameLabel))) return false;
    if (colon < 0) return true;
    return inValue.has(words[0]) && ([...stems(text.slice(0, colon).replace(/\[[^\]]*\]/g, ' '))].some(w => subject.has(w)) || sameLabel);
  }
  if (/\b(no|not|never|none|nil|free|without)\b/i.test(label)) {
    // Never pickable, as before, with one exception (A3): the whole value IS the whole option, the label
    // shares the question's subject (a stem, or the exact label), and nothing in it is a declaration.
    if (colon < 0 || lineKey(valueSide(text)) !== lineKey(label)) return false;
    if (declarationWords(`${text} ${question}`) !== '') return false;
    const subject = stems(question);
    return [...stems(lineLabel(text))].some(w => subject.has(w)) || exactLabel(question, text);
  }
  const picked = words.filter(w => w.length >= 3 || /^\d+$/.test(w));
  const said = normWords(text).replace(/\b(never|not|no|none)\b[^;.]*/g, ' ');
  const have = new Set(tokensOf(said));
  if (!picked.every(w => have.has(w))) return false;
  return colon < 0 || picked.every(w => inValue.has(w));
}
// Is this value any fact line's own words? (The dry-run report.)
function valueInFacts(v, factsText) {
  return String(factsText || '').split('\n').some(l => valueInLine(v, l));
}

const planFactLines = plan => {
  const own = plan.carryOn && plan.carryOn.facts;
  return (Array.isArray(own) ? own : String(own || '').split('\n')).map(l => String(l).trim()).filter(Boolean);
};
// The gas safety question is answered only from the house's own record (Kevin, 16 Nov 2026, decision card
// recinoFWz6fQ6JVVB, ruling 4). Only a stored house fact may say it: a line in a plan or in his standing
// facts that names the topic anywhere would answer every house, so it is left out, and the question is his.
const saysGasSafety = l => namesGasSafety(l);
// The plan's own lines first, then the stored facts, then his standing facts; a line that repeats an
// earlier one whole is dropped.
function factsOf(plan, standingFacts, storedLines) {
  const seen = new Set();
  return [].concat(planFactLines(plan).filter(l => !saysGasSafety(l)), storedLines || [], (standingFacts || []).filter(l => !saysGasSafety(l)))
    .map(l => String(l).trim()).filter(Boolean)
    .filter(l => { const k = lineKey(l); if (seen.has(k)) return false; seen.add(k); return true; });
}

// The stored facts for a plan that says whose form it is ("factsFor"). A dry run refuses a name the file
// does not hold, a file it cannot read, and a plan line that says otherwise than a stored fact, so the
// card never carries a wrong answer. The live window runs the plan Kevin approved as approved: its own
// line wins, the stored line with the same label is left out, and both are returned for the ledger line;
// a facts file it cannot read is a ledger problem, and the window opens on the plan's own and standing facts.
function storedFactsFor(plan, { dryRun = false, today, file } = {}) {
  const none = { lines: [], used: [], expired: [], missing: [], conflicts: [], problems: [], ownerDiffers: [], resolved: { owner: null, properties: [] } };
  if (!plan || !plan.factsFor) return none;
  const ff = require('./form-facts');
  let store;
  try { store = ff.loadStore(file); } catch (e) {
    if (dryRun) die(`the facts file cannot be read: ${e.message}`);
    return Object.assign({}, none, { problems: [{ scope: 'file', ref: String((e && e.message) || e).slice(0, 300) }] });
  }
  const r = ff.linesFor(store, { owner: plan.factsFor.owner, properties: plan.factsFor.properties || [], today });
  if (dryRun && r.problems.length) {
    const p = r.problems[0];
    die(`${p.ref} is not in the facts file: add it with \`node scripts/form-facts.js ${p.scope === 'owner' ? 'add-owner --key <key> --name <name>'
      : 'add-property --key <record id> --address <first line> --town <town> --postcode <postcode> --owner <owner key>'}\``);
  }
  // Only the stored FACT lines: a plan's own "Property:" address line is never a clash.
  const clash = ff.conflicts(planFactLines(plan), r.used.map(u => u.line));
  if (dryRun && clash.length) {
    const c = clash[0];
    const u = r.used.find(x => x.line === c.stored);
    die(`the plan says '${c.plan}' but the facts file holds '${c.stored}' (${u ? `${u.source}, ${u.date}` : 'the facts file'}). If the fact has changed, `
      + 'store the new one with `node scripts/form-facts.js set ...` and take the line out of the plan; else take the line out of the plan.');
  }
  const out = new Set(clash.map(c => c.stored));
  return { lines: r.lines.filter(l => !out.has(l)), used: r.used.filter(u => !out.has(u.line)), expired: r.expired, missing: r.missing,
    conflicts: clash, problems: r.problems, ownerDiffers: r.ownerDiffers || [], resolved: r.resolved };
}

// ── Plan steps read the facts file by key (forms round 2, 15 Nov 2026) ──
// A scripted step typed a literal ("value": "1970") the facts file could neither supply nor contradict. Now a
// step's "value" or "label" may say {{fact:<key>}} or {{fact:<key>@<house>}} (form-facts.js resolveFact), read
// before any browser opens. The dry run refuses a token it cannot read (no "factsFor", an unknown or ambiguous
// key, an out-of-date fact), naming the step and the fix. The live window runs what Kevin approved: an
// out-of-date fact is typed as it stands (his card showed it), and a token that cannot be read at all fails
// THAT step ("the fact <key> is not on file"), carried past as any missing box is. runSteps refuses any
// fill or select still holding "{{fact:", so the token itself is never typed.
// Well formed only (review round 3): lower-case "fact", a fact key, and optionally "@" and a ref key, no spaces.
const FACT_TOKEN_RE = /\{\{fact:([a-z0-9][a-z0-9-]*)(?:@([A-Za-z0-9][A-Za-z0-9-]*))?\}\}/g;
// Any "{{" or "}}" left once {{today}} and every well-formed {{fact:...}} are taken out: a malformed token.
const malformedToken = v => typeof v === 'string' && /\{\{|\}\}/.test(v.replace(/\{\{today\}\}/g, ' ').replace(FACT_TOKEN_RE, ' '));
// The first string field of a step (arrays included) holding a malformed token, or null.
function malformedIn(step) {
  const strings = [];
  const walk = v => { if (typeof v === 'string') strings.push(v); else if (Array.isArray(v)) v.forEach(walk); else if (v && typeof v === 'object') Object.values(v).forEach(walk); };
  walk(step);
  return strings.find(malformedToken) || null;
}
const FACT_TOKEN_FIELDS = new Set(['value', 'label']);
const CAPTURED_HINT = 'Kevin answered questions in his own window before: run `node scripts/form-facts.js captured --task <id>` (or --owner), and store each '
  + 'one that is a real fact with `node scripts/form-facts.js set ... --source "<where it came from>"`. A recorded answer never answers a form by itself.';
const FACT_SET_HELP = 'node scripts/form-facts.js set --scope property|owner|general [--ref <ref>] --key <key> --value <v> --source <s>';
function resolvePlanFacts(plan, { dryRun = false, today, file } = {}) {
  const out = { plan, tokens: [], missing: new Map(), problems: [] };
  const found = [];
  (plan.steps || []).forEach((s, i) => {
    // A malformed token ("{{ fact:x}}", "{{FACT:x}}", "{{fact:x}", "x{{fact:") is never read and never typed.
    const bad = malformedIn(s);
    if (bad) {
      if (dryRun) die(`step ${i + 1}: "${bad.slice(0, 80)}" holds a malformed token. Write {{fact:<key>}} or {{fact:<key>@<house key>}} exactly (lower case, no spaces), or {{today}}.`);
      if (!out.missing.has(i)) out.missing.set(i, `token "${bad.slice(0, 60)}"`);
      return;
    }
    for (const [field, v] of Object.entries(s || {})) {
      if (typeof v !== 'string' || !v.includes('{{fact:')) continue;
      if (!FACT_TOKEN_FIELDS.has(field)) {
        if (dryRun) die(`step ${i + 1}: "${field}" holds a {{fact:...}} token, and a token is read only in a step's "value" or "label". Take it out of "${field}".`);
        // Live (review R5): never read there, so the step never runs; it fails as a missing fact does.
        const m = v.match(/\{\{fact:([^{}@]*)/);
        if (!out.missing.has(i)) out.missing.set(i, (m ? m[1] : '').trim() || field);
        continue;
      }
      for (const m of v.matchAll(FACT_TOKEN_RE)) found.push({ i, field, token: m[0], key: m[1].trim(), at: m[2] === undefined ? undefined : m[2].trim() });
    }
  });
  if (!found.length) return out;
  const ff = require('./form-facts');
  const fix = (t, why) => `step ${t.i + 1}: ${t.token} cannot be read: ${why}. Store the fact with \`${FACT_SET_HELP}\`, or write the step without the token.`;
  let store = null;
  if (!plan.factsFor) {
    if (dryRun) die(`step ${found[0].i + 1}: ${found[0].token} reads the facts file, but the plan does not say whose form it is. Add "factsFor": {"owner": "<name>", "properties": ["<address>"]}.`);
    out.problems.push('the plan has {{fact:...}} tokens but no "factsFor"');
  } else {
    try { store = ff.loadStore(file); } catch (e) {
      if (dryRun) die(`the facts file cannot be read: ${e.message}`);
      out.problems.push(String((e && e.message) || e).slice(0, 300));
    }
  }
  const values = new Map();
  for (const t of found) {
    let r = store ? ff.resolveFact(store, { owner: plan.factsFor.owner, properties: plan.factsFor.properties || [], key: t.key, at: t.at, today, allowExpired: !dryRun })
      : { refused: `the fact ${t.key} is not on file`, code: 'unknown' };
    // The belt over resolveFact's own (which screens the key, the label and the value as the store does, so
    // an occupation of "Administrator" still reads): a key on the declaration list, or a first-person
    // declaration in the value, is never typed.
    if (!r.refused && (declarationWords(t.key.replace(/-/g, ' ')) || NEARBY_DECLARATION_RE.test(r.value))) r = { refused: `"${t.key}" reads as a declaration, which is Kevin's`, code: 'declaration' };
    if (r.refused) {
      if (dryRun) die(fix(t, r.refused));
      if (!out.missing.has(t.i)) out.missing.set(t.i, t.key);
      continue;
    }
    values.set(`${t.i}|${t.token}`, r.value);
    out.tokens.push({ step: t.i + 1, key: t.key, scope: r.scope, expired: r.expired });
  }
  // The steps with every readable token put in. A step with a token it could not read keeps its literal, and
  // runHandover fails it before it reaches the page (runSteps would refuse the literal anyway).
  const steps = (plan.steps || []).map((s, i) => {
    if (out.missing.has(i)) return s;
    const c = Object.assign({}, s);
    for (const field of FACT_TOKEN_FIELDS) {
      if (typeof c[field] === 'string' && c[field].includes('{{fact:')) c[field] = c[field].replace(FACT_TOKEN_RE, tok => values.get(`${i}|${tok}`));
    }
    return c;
  });
  out.plan = Object.assign({}, plan, { steps });
  return out;
}
// A typed literal the facts file already holds, by the label of that fact (never its value): the agent can
// swap it for a token. A hint for the dry run, never a refusal.
function typedFacts(plan, used) {
  const out = [];
  (plan.steps || []).forEach((s, i) => {
    if (!s || !['fill', 'select'].includes(s.do)) return;
    const lit = s.do === 'select' && s.label !== undefined ? s.label : s.value;
    if (typeof lit !== 'string' || lit.includes('{{')) return;
    const k = lineKey(lit);
    if (!k) return;
    for (const label of new Set((used || []).filter(u => lineKey(u.value) === k).map(u => u.label))) out.push({ step: i + 1, label });
  });
  return out;
}

// A step that names the gas safety topic (ruling 4) in its question, the option it ticks or picks, or the
// value it types is answered only from a "Label: value" line whose own label names the topic and that carries
// no "[house]" tag: on a one-house form that is the house's own stored fact. Never from a line that only
// shares a word ("Fire safety certificate: Yes"), and never on a form naming two or more houses, where one
// house's line could answer for another. '' when the line may answer, else why not.
function gasLineProblem(asked, line) {
  if (!namesGasSafety([].concat(asked).map(t => String((t && t.label) || t || '')).join(' | '))) return '';
  const text = String(line || '');
  const i = text.indexOf(':');
  if (i < 0) return 'a gas safety answer comes only from a "Label: value" line';
  if (/\[[^\]]*\]/.test(text.slice(0, i))) return 'a gas safety question on a form naming two or more houses is his';
  if (!namesGasSafety(text.slice(0, i))) return 'a gas safety answer comes only from a line whose label names it';
  return '';
}

// The planner's steps, checked. Each must target an answer the robot read on the page (a radio
// option, a tick box, a dropdown or a text box: never a button), cite one whole fact line, and give
// words that are in that line. Anything else is a question for Kevin, never a guess.
function checkPlannerSteps(out, snap, facts) {
  const lines = new Map(facts.map(l => [lineKey(l), l]));
  const answers = new Map();
  for (const it of snap.items) {
    if (it.kind === 'radio') for (const o of it.options || []) answers.set(o.target, { item: it, pick: o.label, kind: 'click' });
    else if (it.kind === 'checkbox') answers.set(it.target, { item: it, pick: it.option, kind: 'click' });
    else if (it.kind === 'select') answers.set(it.target, { item: it, kind: 'select' });
    // A combobox is a typed value, checked by valueInLine as a text box is (runSteps then picks its one option).
    else if (it.kind === 'combobox') answers.set(it.target, { item: it, kind: 'fill' });
    else answers.set(it.target, { item: it, kind: 'fill' });
  }
  const buttons = new Map(snap.buttons.map(b => [b.target, b]));
  const steps = [], unknown = [...new Set((out.unknown || []).map(String).filter(Boolean))];
  for (const s of out.steps || []) {
    const a = answers.get(s.target);
    const q = String((a && a.item.question) || s.question || s.target || '').slice(0, 160);
    const line = lines.get(lineKey(s.source));
    const want = s.do === 'check' ? 'click' : s.do;
    if (!a) { unknown.push(buttons.has(s.target) ? `press "${buttons.get(s.target).text}"` : q); continue; }
    if (a.kind !== want || !line || !a.item.question) { unknown.push(q); continue; }
    // The question, its section heading, the option ticked and the value asked for. A dropdown's own pick is
    // screened again below, once known: a partial match can pick an option that names gas safety for a bare
    // "Yes". Never every option on offer: an occupation list holds "Gas Fitter" and "Safety Officer".
    if (gasLineProblem([a.item.question, a.item.section, a.pick, a.item.option, s.value], line)) { unknown.push(q); continue; }
    if (a.kind === 'fill') {
      if (!valueInLine(s.value, line)) { unknown.push(q); continue; }
      // A combobox answer is a pick from a list (review R2): the same checks as a select's, the Yes/No subject
      // rule and the negation rule included, on top of the typed-value check.
      if (a.item.kind === 'combobox' && !pickInLine(String(s.value), line, a.item.question)) { unknown.push(q); continue; }
      steps.push({ do: 'fill', selector: s.target, value: String(s.value), question: q, item: a.item });
      continue;
    }
    if (a.kind === 'select') {
      const pick = pickOption((a.item.options || []).map(l => ({ value: l, label: l })), String(s.value || '')).option;
      if (!pick || !pickInLine(pick.label, line, a.item.question) || gasLineProblem([a.item.question, a.item.section, pick.label], line)) { unknown.push(q); continue; }
      steps.push({ do: 'select', selector: s.target, label: pick.label, question: q, item: a.item, pick: pick.label });
      continue;
    }
    if (!pickInLine(a.pick, line, a.item.question)) { unknown.push(q); continue; }
    steps.push({ do: 'click', selector: s.target, question: q, item: a.item, pick: a.pick });
  }
  const next = out.next && buttons.has(out.next) ? buttons.get(out.next) : null;
  return { steps, unknown: [...new Set(unknown)], next, done: out.done || 'no', reason: String(out.reason || '') };
}

// Errors that mean a box or button was not there (a plan step written for another state of the page):
// the robot carries on past these. A refusal by the guard, the allowlist or the credential check never.
// A plan step whose {{fact:...}} the file could not supply (forms round 2) is carried past the same way.
const CARRY_PAST_RE = /Timeout \d+ms exceeded|waiting for (?:locator|selector)|resolved to 0 elements|element is not (?:visible|attached)|^the fact .{1,80} is not on file$/i;
const NEVER_PAST_RE = /^(refused|BROWSER REFUSED)|not on the allowlist|password|credential/i;

// Goes on from the page the plan's steps left, page by page. Returns { done, stuck, end }: end is
// 'price' (the quote is on screen: his turn to buy); otherwise stuck says where and why it stopped.
// Never throws: his window stays his.
async function carryOn(page, plan, opts = {}) {
  const done = [];
  try {
    return await carryOnPages(page, plan, opts, done);
  } catch (e) {
    return { done, stuck: { step: 'carry-on', do: 'carry-on', error: `the robot stopped reading the page: ${String(e.message || e).slice(0, 240)}` } };
  }
}

async function carryOnPages(page, plan, opts, done) {
  const facts = factsOf(plan, opts.standingFacts === undefined ? loadStandingFacts() : opts.standingFacts, opts.storedFacts);
  const plan_ = opts.planner || planner();
  const maxPages = Math.min(Number(plan.carryOn.maxPages) || 15, CARRY_ON_MAX_PAGES);
  let lastSig = '', samePage = 0;
  // The targets the robot itself acted on in this run, so a value he changed can be told from one he gave.
  // The boxes the robot itself filled on THIS page visit (review round 3): cleared when the page moves, so a later
  // page reusing a selector is never read as one the robot filled. Seeded with the plan's own fills since its
  // last move (runHandover's pageFills).
  let pageFills = new Set(opts.pageFills || []);
  const robotTargets = () => new Set(pageFills);
  // ── Boxes the robot could have answered and left empty (finding 20261116-agent-dispatch-1329) ──
  // Seen on RightSure's Your Details page, 15 Nov 2026: one dry run filled Address Line 1 to 3 and Town
  // from the stored correspondence address, the next left all four empty and listed nothing, so Kevin met
  // them blank with no word of it. READ-ONLY: readAnswers clicks, focuses and types nothing, so this is
  // never a guess and never an action. A declaration item is never named here — its whole page is his
  // anyway, and naming it would read as the robot asking him to fill one in.
  const stillEmpty = async (snapNow) => {
    const items = snapNow && Array.isArray(snapNow.items) ? snapNow.items : [];
    if (!items.length) return [];
    let read;
    try { read = await readAnswers(page, { items }); } catch (e) { return []; }   // unreadable: say nothing, never guess
    const byIndex = new Map((read || []).map(a => [a.index, a]));
    const out = [];
    items.forEach((i, k) => {
      const a = byIndex.get(i.index === undefined ? k : i.index);
      if (!a || a.kind === 'checkbox') return;        // a tick box always reads Yes or No, so it is never empty
      if (nonEmpty(a.answer)) return;
      if (!nonEmpty(i.question) || declarationWords(itemWords(i))) return;
      out.push(i.question.trim());
    });
    return [...new Set(out)].slice(0, EMPTY_BOX_MAX);
  };
  const emptyLine = qs => `boxes still empty: ${qs.join(' | ')}`;
  // A HAND-OVER IS NOT THE ONLY WAY A PAGE REACHES HIM (review of PR 1082, round 1). A page the
  // robot was WORKING can also end as a plain `stuck` — "the planner found no way on from this
  // page" is the finding's own shape, where the planner filled some boxes, offered no Next and
  // listed no unknowns. Those say the same thing a hand-over does: which answerable boxes were
  // left empty. The note goes in `notes`, the field his() uses, and on the end of the reason.
  const stuckEmpties = async (stuck, snapNow) => {
    const empties = await stillEmpty(snapNow);
    if (!empties.length) return { done, stuck };
    const line = emptyLine(empties);
    return { done, stuck: Object.assign({}, stuck, { notes: (stuck.notes || []).concat([line]),
      error: `${stuck.error} (${line})` }) };
  };
  const his = async (p, questions, snapBefore, banner, notes, capture, hisWhole) => {
    // His turn, mid-form: he answers these and presses Next himself; the robot then carries on. A mapped
    // page brings its own BANNER, built so its first line can never be cut off, and its NOTES (lines that
    // are not questions), which a dry run lists apart so the card carries only real questions.
    // CAPTURE (forms round 2, live only): this page is not a declaration hand-over, so what he answers on it
    // is RECORDED for the agent (never answered from): { listed } the snapshot positions of the questions the
    // robot handed him, { skip } a mapped page's declaration questions. Any failure in it is noted on the
    // ledger line and never stops or delays his window.
    // Every hand-over of a page the robot was WORKING says which answerable boxes it left empty, as a
    // NOTE and never as a question, in a dry run and in the live window alike: he is never handed a
    // page with blanks nobody mentioned. A declarations page, mapped or not, is `hisWhole`: every
    // question on it is already listed for him by name and he presses Next himself, so naming its
    // empty boxes tells him nothing he is not being shown, and would read as the robot asking him to
    // fill in a declaration.
    const empties = hisWhole ? [] : await stillEmpty(snapBefore);
    const emptyNote = empties.length ? emptyLine(empties) : '';
    const list = emptyNote ? questions.concat([emptyNote]) : questions;
    const notes_ = emptyNote ? new Set([...(notes || []), emptyNote]) : notes;
    if (opts.skipKevin) {
      const stuck = { step: `page ${p}`, do: 'carry-on', error: 'questions only Kevin can answer: ' + list.join(' | ').slice(0, 400),
        unknown: notes_ ? list.filter(x => !notes_.has(x)) : list };
      if (notes_) stuck.notes = list.filter(x => notes_.has(x));
      return { done, stuck };
    }
    const log = opts.captureLog;
    const noted = e => { if (log) log.errors.push(String((e && e.message) || e).slice(0, 200)); };
    let cap = null;
    if (capture && log) {
      try { cap = await captureStart(page, snapBefore, { skip: capture.skip, listed: capture.listed, robot: robotTargets() }); } catch (e) { noted(e); }
    }
    const bar = banner || `Your turn: ${questions.slice(0, 3).join(' | ').slice(0, 300)}. Answer ${questions.length === 1 ? 'it' : 'them'} and press Next: the robot carries on.`;
    await turnBanner(page, emptyNote ? `${bar} ${emptyNote}.` : bar);
    const poll = cap ? () => capturePoll(page, cap).catch(noted) : null;
    const moved = await waitForPageMove(page, snapBefore, opts.kevinMs || CARRY_ON_KEVIN_MS, opts.onTick, poll);
    if (!moved) return { done, stuck: { step: `page ${p}`, do: 'kevin', error: 'not done in time: ' + list.join(' | ').slice(0, 300) } };
    if (cap) {
      try {
        let u = null;
        if (!cap.off) { try { u = new URL(cap.url); } catch (e) { noted(new Error(`the page address could not be read, so nothing was kept: ${e.message}`)); } }
        if (u) for (const c of captureEnd(cap)) log.pending.push(Object.assign(c, { site: u.hostname.toLowerCase(), path: u.pathname, carryOn: p }));
      } catch (e) { noted(e); }
    }
    done.push({ do: 'kevin', executed: true, say: list.join(' | ').slice(0, 300), carryOn: p });
    await turnBanner(page, FILLING);
    lastSig = '';
    return null;
  };
  // A page that asks for a declaration is his, whole: every question on it, by name.
  const declarationPage = async (p, snap) => {
    // The forms' text, and every question and option the robot read, wherever its words sit.
    const word = declarationWords([snap.formText].concat(snap.items.map(i => [i.question, i.option || '']
      .concat((i.options || []).map(o => (typeof o === 'string' ? o : o.label))).join(' '))).join(' | '));
    if (!word) return undefined;
    const qs = snap.items.map(i => i.question).filter(Boolean);
    return his(p, [`this page asks your declarations ("${word}")`].concat(qs).slice(0, 12), snap, undefined, undefined, undefined, true);
  };
  // ── A mapped declarations page (estate fix 3, Nov 2026) ──
  const decl = opts.declarationMaps || loadDeclarationMaps();
  // His covers come from the handover (read once per run); a caller that passes none has them read the
  // first time a page maps, so no other page reads his standing answers for them.
  let covers = opts.covers || null;
  const ownerKey = nonEmpty(opts.ownerKey) ? opts.ownerKey : null;
  const ownerWhy = nonEmpty(opts.ownerWhy) ? opts.ownerWhy : '';
  // FIRST: the first look at the page in this run, the whole page exact; later re-checks in the same visit
  // need the declarations' text and every question still exact.
  const mapped = (s, first) => {
    if (!mappedDeclarations(s, s.url, { covers: [], ownerKey: null, maps: decl.maps, first })) return null;
    if (!covers) covers = loadExactCovers().covers;
    return mappedDeclarations(s, s.url, { covers, ownerKey, ownerWhy, maps: decl.maps, first });
  };
  // A mapped address is the robot's once per run: any later visit (validation bounced, the site reloaded,
  // he went Back) is his whole, so it never ticks a No over an answer he changed. The first visit's record
  // is kept, so the later one can remind him of it.
  const visited = new Map();
  const mapKey = mp => `${mp.host}${mp.path}`;
  const snapOr = async (last) => { try { return await snapshotForm(page); } catch (e) { return Object.assign({}, last, { readError: String(e.message || e).slice(0, 120) }); } };
  const plural = (n, one, many) => (n === 1 ? one : many);
  const leadLine = n => (n ? `The robot ticked No on ${n} declaration ${plural(n, 'question', 'questions')} below: check each one` : '');
  const alreadyLines = st => st.alreadyNo.map(a => `"${a.question}" was already ticked No when the robot arrived: check it`);
  const triedLines = st => st.attempted.map(a => `the robot tried to tick No on "${a.question}" and could not confirm it: check it`);
  // The banner on a mapped page: its first line always whole, then the rest cut to fit.
  const mappedBanner = (lead, rest) => {
    const r = rest.join(' | ');
    return `Your turn: ${lead ? `${lead}. ` : ''}${r.length > 300 ? `${r.slice(0, 299)}…` : r}`;
  };
  // The record goes on `done` before the page is his, built from what the robot itself did, on every way out.
  // A question the robot was never going to answer keeps its own reason; one it refused carries the refusal.
  const record = (p, m, st, why, refused) => {
    if (st.recorded) return;
    st.recorded = true;
    const touched = id => [st.answered, st.attempted, st.alreadyNo].some(l => l.some(a => a.id === id));
    done.push({ do: 'declarations', executed: true, carryOn: p, site: m.map.site, answered: st.answered.slice(), alreadyNo: st.alreadyNo.slice(),
      attempted: st.attempted.slice(),
      his: m.questions.filter(q => !touched(q.id)).map(q => ({ id: q.id, question: q.text,
        why: refused && refused.id === q.id ? refused.why : (!q.decision.robot ? q.decision.why : (why || q.decision.why || 'not answered')) })) });
  };
  // The page stopped being exactly as mapped: his whole, in the old words, led by what the robot had done.
  const wholePage = async (p, now, m, st, why = 'the page changed, so the robot stopped', refused) => {
    record(p, m, st, why, refused);
    const word = declarationWords([now.formText].concat((now.items || []).map(itemWords)).join(' | '));
    const qs = (now.items || []).map(i => i.question).filter(Boolean);
    const head = word ? `this page asks your declarations ("${word}")` : 'this page changed while the robot was answering it';
    const lead = leadLine(st.answered.length);
    const said = alreadyLines(st).concat(triedLines(st));
    const rest = said.concat([head], qs);
    const list = (lead ? [lead] : []).concat(rest).slice(0, 12);
    return his(p, list, now, mappedBanner(lead, rest), new Set((lead ? [lead] : []).concat(said)), undefined, true);
  };
  const mappedPage = async (p, snap, m, st) => {
    const targets = new Set([].concat(...m.questions.map(q => [q.yes, q.no])));
    // What the planner sees: the page without the mapped questions, their items or their words.
    const hide = s => {
      const flat = String(s.formText || '').replace(/\s+/g, ' ').trim();
      const tail = normWords(m.map.tail);
      const before = flat.length === flat.toLowerCase().length && flat.toLowerCase().endsWith(tail) ? flat.slice(0, flat.length - tail.length).trim() : '';
      return Object.assign({}, s, { formText: before, items: s.items.filter(i => declarationWords(itemWords(i)) === '') });
    };
    const mappedTexts = new Set(m.questions.map(q => normWords(q.text)));
    const unknown = [];
    let view = hide(snap);
    for (let round = 1; round <= CARRY_ON_ROUNDS; round++) {
      let out;
      try {
        const raw = await plan_({ today: fillTokens('{{today}}'), task: plan.label || plan.site || '', facts, page: view });
        // A press on a mapped radio is never the planner's, and neither is Next: both dropped unread.
        const kept = Object.assign({}, raw, { next: null, steps: (raw.steps || []).filter(s => !targets.has(String(s.target || '').trim())) });
        out = checkPlannerSteps(kept, view, facts);
      } catch (e) {
        record(p, m, st, 'the page planner failed, so the robot stopped');
        return { done, stuck: { step: `page ${p}`, do: 'carry-on', error: String(e.message || e).slice(0, 300) } };
      }
      if (out.done === 'blocked') {
        record(p, m, st, 'the site would not go on');
        return { done, stuck: { step: `page ${p}`, do: 'carry-on', error: `the site will not go on: ${out.reason || 'no reason given'}` } };
      }
      for (let i = 0; i < out.steps.length; i++) {
        const s = out.steps[i];
        try {
          await assertNotFinalAction(page, s, { next: out.steps[i + 1], answers: plan.answers });
          const r = await runSteps(page, [s], false, null);
          done.push(...r.done.map(d => Object.assign(d, { carryOn: p })));
          if (['fill', 'select', 'click', 'check'].includes(s.do)) pageFills.add(s.selector);
          await page.waitForTimeout(400);
        } catch (e) {
          const why = String(e.message || '');
          if (/^(refused|could not read|BROWSER REFUSED)/.test(why)) out.unknown.push(`${s.question} (${why.slice(0, 160)})`);
        }
        const now = await snapOr(snap);
        if (now.readError || !mapped(now, false)) return wholePage(p, now, m, st);
      }
      for (const u of out.unknown) if (!mappedTexts.has(normWords(u)) && !unknown.includes(u)) unknown.push(u);
      const after = await snapOr(snap);
      if (after.readError || !mapped(after, false)) return wholePage(p, after, m, st);
      const fresh = after.items.some(i => !snap.items.some(j => j.question === i.question));
      // D2: an answer that inserted questions (a declared optional group) earns the planner another round on
      // them, even with questions already left for Kevin; never more than CARRY_ON_ROUNDS in all.
      const grew = after.items.length > snap.items.length;
      snap = after;
      view = hide(after);
      if ((unknown.length && !grew) || (!out.steps.length && !fresh)) break;
    }
    // His covered declarations, one by one, each by its exact No; the page and its address re-checked after every one.
    for (const q of m.questions) {
      if (!q.decision.robot) continue;
      let how;
      try {
        how = await clickMappedNo(page, q);
      } catch (e) {
        const error = String(e.message || e).slice(0, 200);
        if (e.clicked) st.attempted.push({ id: q.id, question: q.text, error });
        done.push({ do: 'click', executed: false, selector: q.no, carryOn: p, error });
        return wholePage(p, await snapOr(snap), m, st, 'the robot stopped at an earlier question, so it did not answer this one',
          e.clicked ? null : { id: q.id, why: error.replace(/^refused: /, '') });
      }
      if (how === 'already') { st.alreadyNo.push({ id: q.id, question: q.text }); continue; }
      st.answered.push({ id: q.id, question: q.text, pick: 'No', said: q.decision.said, date: q.decision.date });
      done.push({ do: 'click', executed: true, selector: q.no, carryOn: p, declaration: q.id });
      if (mapForUrl(decl.maps, page.url()) !== m.map) {
        // The page moved under the robot: it stops, says what it ticked, and touches nothing more.
        record(p, m, st, 'the page moved to another address, so the robot stopped');
        const lead = leadLine(st.answered.length);
        const rest = alreadyLines(st).concat(['the page moved to another address after the robot ticked No, so it stopped: go Back and check its answers']);
        const list = [lead].concat(rest);
        return his(p, list, await snapOr(snap), mappedBanner(lead, rest), new Set(list), undefined, true);
      }
      await page.waitForTimeout(300);    // an answer can redraw the form
      const now = await snapOr(snap);
      if (now.readError || !mapped(now, false)) return wholePage(p, now, m, st);
      snap = now;
    }
    const after = await snapOr(snap);
    if (after.readError || !mapped(after, false)) return wholePage(p, after, m, st);
    record(p, m, st);
    // Never Next on this page: the robot's ticks first, his questions by name, then Next is his.
    const lead = leadLine(st.answered.length);
    const said = alreadyLines(st);
    const asks = m.questions.filter(q => !q.decision.robot).map(q => `"${q.text}" (${q.decision.why})`).concat(unknown);
    const rest = said.concat(asks, ['press Next when the page is right']);
    // What he answers on it may be kept, its mapped declaration questions never (forms round 2).
    return his(p, (lead ? [lead] : []).concat(rest), after, mappedBanner(lead, rest), new Set((lead ? [lead] : []).concat(said, ['press Next when the page is right'])),
      { skip: mappedTexts, listed: listedItems(after, unknown) }, true);
  };
  for (let p = 1; p <= maxPages; p++) {
    if (p > 1) pageFills = new Set();   // a new page visit: none of these boxes are the robot's yet
    await page.waitForLoadState('domcontentloaded', { timeout: 30000 }).catch(() => {});
    await page.waitForTimeout(Number(opts.settleMs) || 1500);
    if (opts.onTick) opts.onTick();
    let snap = await snapshotForm(page);
    const sig = pageSignature(snap) + JSON.stringify(snap.items.map(i => i.question));
    samePage = sig === lastSig ? samePage + 1 : 0;
    lastSig = sig;
    if (samePage >= 2) {
      return stuckEmpties({ step: `page ${p}`, do: 'carry-on', error: `the page did not move on after Next${snap.errors.length ? ': ' + snap.errors.join('; ').slice(0, 200) : ''}` }, snap);
    }
    // The quote: a price on screen with a button to buy it. The robot's part ends here, whatever else
    // the page asks (its "I declare" tick is his with the Buy, as it always was).
    if (snap.prices.length && snap.buttons.some(x => BUY_RE.test(x.text))) return { done, stuck: null, end: 'price' };
    // A page mapped exactly (scripts/declaration-maps.json) is filled and its covered declarations answered,
    // then handed to him to check and press Next. Any other page goes on exactly as before.
    const at = mapForUrl(decl.maps, snap.url);
    if (at && visited.has(mapKey(at))) {
      const before = visited.get(mapKey(at));
      const n = before ? before.answered.length + before.attempted.length : 0;
      const lead = n ? `The robot ticked No on ${n} declaration ${plural(n, 'question', 'questions')} on this page earlier: check each one is still as you want it` : '';
      const again = 'the robot has already been on this page once in this run, so it is yours whole: the robot touches nothing on it';
      const rest = [again].concat(snap.items.map(i => i.question).filter(Boolean));
      const list = (lead ? [lead] : []).concat(rest).slice(0, 12);
      const r = await his(p, list, snap, mappedBanner(lead, rest), new Set((lead ? [lead] : []).concat([again])), undefined, true);
      if (r) return r;
      continue;
    }
    if (at) visited.set(mapKey(at), null);
    const m = mapped(snap, true);
    if (m) {
      const st = { answered: [], attempted: [], alreadyNo: [], recorded: false };
      visited.set(mapKey(at), st);
      let r;
      try {
        r = await mappedPage(p, snap, m, st);
      } catch (e) {
        record(p, m, st, 'the robot stopped reading the page');
        throw e;
      }
      if (r) return r;
      continue;
    }
    const dec = await declarationPage(p, snap);
    if (dec === null) continue;
    if (dec) return dec;
    let next = null, handed = false;
    for (let round = 1; round <= CARRY_ON_ROUNDS; round++) {
      let out;
      try {
        out = checkPlannerSteps(await plan_({ today: fillTokens('{{today}}'), task: plan.label || plan.site || '', facts, page: snap }), snap, facts);
      } catch (e) {
        return stuckEmpties({ step: `page ${p}`, do: 'carry-on', error: String(e.message || e).slice(0, 300) }, snap);
      }
      if (out.done === 'price') return { done, stuck: null, end: 'price' };
      if (out.done === 'blocked') return stuckEmpties({ step: `page ${p}`, do: 'carry-on', error: `the site will not go on: ${out.reason || 'no reason given'}` }, snap);
      for (let i = 0; i < out.steps.length; i++) {
        const s = out.steps[i];
        try {
          await assertNotFinalAction(page, s, { next: out.steps[i + 1], answers: plan.answers });
          const r = await runSteps(page, [s], false, null);
          done.push(...r.done.map(d => Object.assign(d, { carryOn: p })));
          if (['fill', 'select', 'click', 'check'].includes(s.do)) pageFills.add(s.selector);
          await page.waitForTimeout(400);    // an answer can redraw the form
        } catch (e) {
          const why = String(e.message || '');
          // A refused answer is his question; a missed click is the planner's to retry next round.
          if (/^(refused|could not read|BROWSER REFUSED)/.test(why)) out.unknown.push(`${s.question} (${why.slice(0, 160)})`);
        }
        // An answer can bring a declaration onto the page: from then on the page is his.
        const now = await snapshotForm(page);
        const d2 = await declarationPage(p, now);
        if (d2 === null) { handed = true; break; }
        if (d2) return d2;
      }
      if (handed) break;
      const after = await snapshotForm(page);
      if (out.unknown.length) {
        const r = await his(p, [...new Set(out.unknown)], after, undefined, undefined, { listed: listedItems(after, out.unknown) });
        if (r) return r;
        handed = true;
        break;
      }
      const fresh = after.items.some(i => !snap.items.some(j => j.question === i.question));
      snap = after;
      if (out.next && !fresh) { next = out.next; break; }
      if (!out.steps.length && !fresh) break;
    }
    // ONE more round naming ONLY the answerable boxes still empty (finding 20261116-agent-dispatch-1329).
    // The planner sometimes neither answers a box nor lists it as unknown, so nothing on this page says it
    // was left blank. Showing it the empty boxes on their own is the cheapest way to find out whether it
    // can answer them; whatever stays empty is named on the hand-over above. The extra round is a bonus,
    // so any failure in it is swallowed: it never costs him his window and never presses Next.
    if (!handed) {
      const empties = await stillEmpty(snap);
      if (empties.length) {
        const only = new Set(empties.map(normWords));
        const view = Object.assign({}, snap, { items: snap.items.filter(i => only.has(normWords(i.question))) });
        let out = null;
        try {
          const raw = await plan_({ today: fillTokens('{{today}}'), task: plan.label || plan.site || '', facts, page: view });
          out = checkPlannerSteps(Object.assign({}, raw, { next: null }), view, facts);
        } catch (e) { out = null; }
        for (const s of (out && !['price', 'blocked'].includes(out.done) ? out.steps : [])) {
          try {
            await assertNotFinalAction(page, s, { answers: plan.answers });
            const r = await runSteps(page, [s], false, null);
            done.push(...r.done.map(d => Object.assign(d, { carryOn: p, emptyRound: true })));
            if (['fill', 'select', 'click', 'check'].includes(s.do)) pageFills.add(s.selector);
            await page.waitForTimeout(400);
          } catch (e) { /* it stays empty and is named on the hand-over */ }
        }
        if (out && out.steps.length) snap = await snapOr(snap);
      }
    }
    if (handed) continue;
    if (!next) return stuckEmpties({ step: `page ${p}`, do: 'carry-on', error: 'the planner found no way on from this page' }, snap);
    // The one button that moves on, worded as moving on; anything else ("Agree and continue", "Sign in",
    // "No") is his, by name. (A price with a Buy button already ended the robot's part above.)
    if (!MOVE_ON_RE.test(next.text.trim())) {
      const r = await his(p, [`press "${next.text}"`], snap, undefined, undefined, {});
      if (r) return r;
      continue;
    }
    try {
      // Read again the moment before the press: the page can have changed under a saved target.
      const [nowText, nowAria] = await page.locator(next.target).first().evaluate(el => [String(el.innerText || el.value || '').replace(/\s+/g, ' ').trim(),
        [el.getAttribute('aria-label'), el.getAttribute('title')].filter(Boolean).join(' ')], null, { timeout: 15000 });
      const nowSnap = await snapshotForm(page);
      // Its hidden words count too: "Continue" labelled "Accept and continue" is an agreement.
      if (!MOVE_ON_RE.test(nowText) || HARD_ACTION_RE.test(nowAria) || SOFT_PRESS_RE.test(nowAria) || declarationWords(nowAria)
          || declarationWords([nowSnap.formText].concat(nowSnap.items.map(i => i.question)).join(' | '))) {
        const r = await his(p, [`press "${nowText || next.text}" (the page changed before the robot pressed it)`], nowSnap, undefined, undefined, {});
        if (r) return r;
        continue;
      }
      const s = { do: 'click', selector: next.target };
      await assertNotFinalAction(page, s, { answers: plan.answers });
      await runSteps(page, [s], false, null);
      done.push({ do: 'click', executed: true, selector: next.target, carryOn: p, next: true });
    } catch (e) {
      const why = String(e.message || e);
      if (/^(refused|could not read|BROWSER REFUSED)/.test(why)) {
        const r = await his(p, [`press "${next.text}" (${why.slice(0, 120)})`], snap, undefined, undefined, {});
        if (r) return r;
        continue;
      }
      return stuckEmpties({ step: `page ${p}`, do: 'carry-on', error: why.slice(0, 300) }, snap);
    }
    if (!opts.quiet) await turnBanner(page, FILLING);
  }
  return { done, stuck: { step: `page ${maxPages}`, do: 'carry-on', error: `${maxPages} pages and still no price` } };
}

// ── What Kevin answers in his own window is RECORDED (forms round 2, 15 Nov 2026; cut down by review R1) ──
// A kept answer never answers anything by itself: it is a private record (form-facts.js "captured") the agent
// reads after his window (`node scripts/form-facts.js captured --task <id>`) and files as a real fact with
// `set` and its source. Only two things are recorded: an item the robot itself listed for him on that page,
// and a box the robot filled in this run that he changed ("was": the robot's value; "corrected" on the ledger).
//
// The current answer of each given item, read in ONE read-only page.evaluate that never clicks or focuses
// anything: a typed box's value (text, number, date, combobox), a dropdown's chosen option TEXT, a radio
// group's ticked option LABEL, a tick box as "Yes" or "No". An item it cannot find or read gives nothing, and
// a password box (or one whose name or autocomplete says card, password, code or token) is never read. The
// result carries where the page stood, built as snapshotForm builds it (address, VISIBLE h1s), so a read of
// the next page is never taken for this one, and a hidden h1 never makes this page look like another.
async function readAnswers(page, snap) {
  const items = (snap.items || []).map((i, k) => ({ index: i.index === undefined ? k : i.index, question: String(i.question || ''), kind: i.kind, target: i.target || null,
    options: (i.options || (i.option ? [i.option] : [])).map(o => (typeof o === 'string' ? { label: o, target: null } : { label: o.label, target: o.target })) }));
  const r = await page.evaluate(({ items: rows, secretSrc }) => {
    const clean = t => String(t || '').replace(/\s+/g, ' ').trim();
    const shown = el => {
      if (!el || !el.getBoundingClientRect) return false;
      const b = el.getBoundingClientRect(); const st = getComputedStyle(el);
      return b.width > 0 && b.height > 0 && st.visibility !== 'hidden' && st.display !== 'none' && Number(st.opacity) !== 0;
    };
    const one = sel => {
      if (!sel) return null;
      const m = /^(.*) >> nth=(\d+)$/.exec(sel);
      try { return m ? (document.querySelectorAll(m[1])[Number(m[2])] || null) : document.querySelector(sel); } catch (e) { return null; }   // a target this page cannot parse: nothing to read
    };
    const control = el => (el && el.tagName === 'LABEL' ? el.control : el);
    const secretName = new RegExp(secretSrc, 'i');
    const secret = el => String(el.type || '').toLowerCase() === 'password'
      || /\b(?:cc-|current-password|new-password|one-time-code)/i.test(String(el.getAttribute('autocomplete') || ''))
      || secretName.test([el.getAttribute('name'), el.id, el.getAttribute('autocomplete'), el.getAttribute('aria-label')].filter(Boolean).join(' '));
    const answers = [];
    for (const it of rows) {
      const base = { index: it.index, question: it.question, kind: it.kind, options: it.options.map(o => o.label) };
      if (it.kind === 'radio') {
        const ctls = it.options.map(o => control(one(o.target)));
        if (ctls.some(c => c && secret(c))) continue;
        const ticked = it.options.filter((o, n) => !!(ctls[n] && ctls[n].checked));
        answers.push(Object.assign(base, { answer: ticked.length === 1 ? ticked[0].label : '' }));
        continue;
      }
      const el = control(one(it.target));
      if (!el || secret(el)) continue;
      if (it.kind === 'checkbox') { answers.push(Object.assign(base, { answer: el.checked ? 'Yes' : 'No' })); continue; }
      if (el.tagName === 'SELECT') {
        const o = el.selectedIndex >= 0 ? el.options[el.selectedIndex] : null;
        answers.push(Object.assign(base, { answer: o && o.value !== '' ? clean(o.label || o.textContent) : '' }));
        continue;
      }
      if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') answers.push(Object.assign(base, { answer: String(el.value || '') }));
    }
    return { url: location.href, headings: Array.from(document.querySelectorAll('h1')).filter(shown).map(h => clean(h.textContent)).filter(Boolean).slice(0, 4), answers };
  }, { items, secretSrc: SECRET_NAME_RE.source });
  const out = r.answers;
  out.page = { url: r.url, headings: r.headings };
  return out;
}

// Never recorded, checked on the question, its options and the answer (form-facts.js checks again on write).
function captureRefusal(a) {
  const words = [a.question].concat(a.options || [], [a.answer, a.was || '']).join(' | ');
  if (declarationWords(words) || neverRobot(words) || CAPTURE_LOSS_RE.test(words)) return 'a declaration, a loss, or on the never list';
  // The credential guard's own words (a one-time code, a token, a security answer), over the private list.
  if (SECRET_NAME_RE.test(String(a.question || '')) || /\bcodes?\b/i.test(String(a.question || ''))) return 'a credential or a code';
  return require('./form-facts').capturedRefusal(a);
}
const SETTLED_KINDS = new Set(['select', 'radio', 'checkbox']);
// The page as he was handed it. LISTED: the snapshot positions of the items the robot listed for him; ROBOT: the
// targets the robot acted on in this run; SKIP: a mapped page's declaration questions (never read). Only listed
// items and robot-filled boxes are watched. Nothing on the page is recorded when it is a pay page, or when any
// item, or the form's text, holds a declaration, a never-list word or a loss ("loss or damage", "subsidence").
async function captureStart(page, snap, { skip = new Set(), listed = new Set(), robot = new Set() } = {}) {
  const cap = { sig: pageSignature(snap), off: '', listed, robotFilled: new Set(), first: new Map(), prev: new Map(), stable: new Map(), items: [] };
  const all = (snap.items || []).map((i, index) => Object.assign({}, i, { index })).filter(i => !skip.has(normWords(i.question)));
  if ((snap.prices.length && snap.buttons.some(x => BUY_RE.test(x.text))) || BUY_RE.test([snap.formText].concat(snap.headings || []).join(' | '))) cap.off = 'a payment page';
  else if (all.some(i => declarationWords(itemWords(i)) || neverRobot(itemWords(i)) || CAPTURE_LOSS_RE.test(itemWords(i)))) cap.off = 'the page asks a declaration or a loss';
  else if (CAPTURE_LOSS_RE.test(String(snap.formText || ''))) cap.off = 'the page asks about a loss';
  if (cap.off) return cap;
  const targetsOf = i => [i.target].concat((i.options || []).map(o => o && o.target)).filter(Boolean);
  for (const i of all) if (targetsOf(i).some(t => robot.has(t))) cap.robotFilled.add(i.index);
  cap.items = all.filter(i => listed.has(i.index) || cap.robotFilled.has(i.index));
  cap.url = snap.url;
  if (!cap.items.length) { cap.off = 'nothing on the page is watched'; return cap; }
  for (const a of await readAnswers(page, { items: cap.items })) { cap.first.set(a.index, a); cap.prev.set(a.index, a.answer); cap.stable.set(a.index, a); }
  return cap;
}
// A poll of this same page (a read of another page, or one that fails mid-move, is not one). A pick is taken at
// once; a typed answer only when two polls in a row read it the same, so a half-typed "19" is never kept.
async function capturePoll(page, cap) {
  if (cap.off) return;
  let r;
  try { r = await readAnswers(page, { items: cap.items }); } catch (e) { return; }   // mid-navigation: the last settled read stands
  if (pageSignature(r.page) !== cap.sig) return;
  for (const a of r) {
    if (SETTLED_KINDS.has(a.kind) || cap.prev.get(a.index) === a.answer) cap.stable.set(a.index, a);
    cap.prev.set(a.index, a.answer);
  }
}
// What to record: a listed item he answered, and a robot-filled box he changed (with "was").
function captureEnd(cap) {
  if (cap.off) return [];
  const out = [];
  for (const [index, now] of cap.stable) {
    const before = cap.first.has(index) ? String(cap.first.get(index).answer).trim() : '';
    const answer = String(now.answer).trim();
    if (!answer || answer === before) continue;
    const corrected = cap.robotFilled.has(index) && !!before;
    if (!cap.listed.has(index) && !corrected) continue;
    const e = { question: now.question, kind: now.kind, index, answer, options: now.options };
    if (corrected) e.was = before;
    if (captureRefusal(e)) continue;
    out.push(e);
  }
  return out.sort((x, y) => x.index - y.index);
}
// The snapshot positions of the questions the robot handed him by name: each one that is exactly one item's question.
function listedItems(snap, questions) {
  const out = new Set();
  for (const q of questions || []) {
    const hits = (snap.items || []).map((i, k) => [i, k]).filter(([i]) => i.question && normWords(i.question) === normWords(q));
    if (hits.length === 1) out.add(hits[0][1]);
  }
  return out;
}

// True once he has moved the page on (movedOn) and no password box is showing. BEFORE is the page as
// the robot left it, taken after its own answers, so a follow-up the robot revealed is not his move.
// ONPOLL (forms round 2) runs every 250 ms between those looks, inside the same 1.5 s, so the move is seen no later.
async function waitForPageMove(page, before, maxMs, onTick, onPoll) {
  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline) {
    if (page.isClosed()) return false;
    if (onTick) onTick();
    try {
      if (movedOn(before, await snapshotForm(page)) && Number(await visiblePasswordFieldCount(page)) === 0) return true;
    } catch { /* mid-navigation: look again */ }
    const until = Date.now() + 1500;
    while (Date.now() < until) {
      if (onPoll && !page.isClosed()) await onPoll();
      await new Promise(r => setTimeout(r, Math.max(0, Math.min(onPoll ? 250 : 1500, until - Date.now()))));
    }
  }
  return false;
}

function readPlan(p) {
  // `--plan -` reads STDIN. On 28 Aug 2026 an agent could not write to its own
  // scratch dir and fell back to /tmp world-readable; a plan names the document
  // and the signer, so it gets the same treatment as the letter spec. Piping
  // adobe-plan.js straight in means the whole signing path writes no temp file.
  if (!p) die('--plan FILE.json or --plan - (stdin) is required');
  let raw;
  try {
    raw = p === '-' ? fs.readFileSync(0, 'utf8') : fs.readFileSync(p, 'utf8');
  } catch (e) { die(`could not read ${p === '-' ? 'stdin' : p}: ${e.message}`); }
  let plan;
  try { plan = JSON.parse(raw); } catch (e) { die(`plan is not valid JSON: ${e.message}`); }
  if (!plan || !Array.isArray(plan.steps)) die('plan has no steps array');
  // A plan aimed at a retired site is refused here, before any browser opens (15 Nov 2026): the
  // `goto` check would refuse it too, but only after the window was up.
  for (const s of plan.steps) {
    for (const u of [s && s.url, s && s.goto]) {
      const retired = u ? retiredRefusal(u) : '';
      if (retired) die(retired);
    }
  }
  return plan;
}

// The page's links whose href contains `needle`, with their words, first seen first, one per href, capped.
// Kept pure so a test can drive it without a browser (21 Sep 2026: the Spotify show page names each
// episode only in its link).
function pickLinks(anchors, needle, cap = 500) {
  const byHref = new Map();
  for (const a of anchors || []) {
    const href = String((a && a.href) || '');
    if (!needle || !href.includes(needle)) continue;
    const text = String(a.text || '').trim().slice(0, 200);
    const had = byHref.get(href);
    if (had) { if (!had.text && text) had.text = text; continue; }   // a cover image linked ahead of the title
    if (byHref.size >= cap) continue;
    byHref.set(href, { href, text });
  }
  return [...byHref.values()];
}

function arg(argv, name, dflt) {
  const i = argv.indexOf('--' + name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : dflt;
}

// ── Signing for Kevin (Kevin, 16 Oct 2026) ───────────────────────────────────
// "with signing things, the initial request is to come to me, but if I say so, I can give you
// approval to sign on my behalf ... a legal signature: if I'm happy, I'm going to approve you to do
// it, then you can do that as well."
//
// The chain, each link in code:
//  1. `sign --task T --agreement NAME --dry-run` finds the ONE agreement of that name waiting for
//     info@agilelets.co.uk's signature, reads Adobe's own id for it, downloads the unsigned copy and
//     prints the SIGN AS KEVIN card block. It presses nothing that signs.
//  2. The agent submits that card with the copy attached; Kevin approves it in his queue.
//  3. `sign --task T` reads the approval through agent-dispatch.py `outcome` (Approved as-is, real
//     approval marks, card unchanged since, not his legal matter, not signed before), opens the
//     agreement BY THAT ID, checks Adobe still shows the approved name and "Waiting For Me to Sign",
//     applies the account's saved signature (Kevin's), refuses if Adobe asks for anything more,
//     presses Submit, and believes it only when Adobe's own agreement page has stopped reading
//     "Waiting For Me to Sign". Then it writes its ledger row (what `complete` asks for), stamps the
//     task and arms the signature watch to file the copy everyone signed.
// Every other command refuses a signing press on Adobe (adobeSignRefusal).
const SIGN_LEDGER = process.env.SIGN_FOR_KEVIN_LEDGER ||
  path.join(os.homedir(), 'knowledge-os', 'logs', 'sign-for-kevin', 'signed.jsonl');
// The doors the robot holds. Kept identical to SIGN_AS_KEVIN_SIGNERS in scripts/agent_email_format.py
// (tests/sign-for-kevin.test.js). `savedSignature` is the name Adobe shows on the account's saved
// signature, which is Kevin's (Kevin, 28 Sep 2026); the robot refuses if Adobe puts anything else in a box.
const SIGN_DOORS = {
  'info@agilelets.co.uk': { kind: 'account', profile: 'default', savedSignature: 'Agile Lets' },
  // Links Adobe emails to Kevin's Gmail (16 Oct 2026): no Adobe account behind them, so the signature is his
  // typed name, and the link opens in a profile with NO Adobe session (the main profile is info@'s, and Adobe
  // refuses another signer's link there: "You are currently logged in as info@agilelets.co.uk").
  'kevinbrittain@gmail.com': { kind: 'link', profile: 'esign-link', typedName: 'Kevin Brittain' },
};
const SIGN_LIST_URL = 'https://acrobat.adobe.com/link/documents/agreements/#agreement_type=agreement&agreement_state=waiting_for_you';
const WAITING_RE = /Waiting For Me to Sign/i;
// What Adobe's agreement page reads once this account has signed: done, or out to the next signer. Anything
// else after a Submit (cancelled, expired, declined, a reworded wait) is NOT proof (review, 16 Oct 2026).
const SIGNED_STATUS_RE = /^(?:signed|completed?|waiting for others?(?: to sign)?|waiting for (?!me\b|you\b)[\w .,'&-]+ to sign|out for signature|in progress)\b/i;
// "In progress" and "Out for signature" are broad, so anything that still names this account waiting refuses.
const NOT_SIGNED_STATUS_RE = /cancel|expire|declin|recall|reject|abort|waiting for (?:me|you)\b|your signature/i;
const OWN_SIGNER_NAMES = Object.values(SIGN_DOORS).map((d) => (d.savedSignature || d.typedName).toLowerCase());
const signedStatus = (st) => SIGNED_STATUS_RE.test(normName(st)) && !NOT_SIGNED_STATUS_RE.test(st)
  && !OWN_SIGNER_NAMES.some((n) => normName(st).toLowerCase().includes(n));
// A status that ends the agreement without this signature: the lock on an unproved Submit can clear.
const FINAL_STATUS_RE = /^(?:cancel|expire|declin|recall|reject|abort)/i;
const AGREEMENT_ID_RE = /^[A-Za-z0-9_\-:.]{12,200}$/;
// Adobe's screens, measured 16 Oct 2026: the list paints about 20 s after its nav; the agreement and
// signing pages within 30 s. Overridable so a test against fixture pages does not wait for Adobe.
const SIGN_WAIT = {
  list: Number(process.env.AGENT_SIGN_LIST_MS || 20000),
  settle: Number(process.env.AGENT_SIGN_SETTLE_MS || 4000),
  page: 90000,
  confirmTries: 4,
  confirmGap: Number(process.env.AGENT_SIGN_CONFIRM_GAP_MS || 15000),
};
const normName = (s) => String(s || '').replace(/\s+/g, ' ').trim();
const safeFileName = (s) => String(s).replace(/[^A-Za-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 60) || 'agreement';

function agreementPageUrl(id) {
  return 'https://acrobat.adobe.com/link/signatures/?signUri=' +
    encodeURIComponent(`/public/agreements/view/${id}?type=esign&app=dc`);
}

// Adobe's id out of the agreement page's own address (…?signUri=/public/agreements/view/<id>?…).
function agreementIdFromUrl(url) {
  try {
    const sign = new URL(url).searchParams.get('signUri') || '';
    const m = sign.match(/\/public\/agreements\/view\/([^?/#]+)/);
    return m && AGREEMENT_ID_RE.test(m[1]) ? m[1] : '';
  } catch { return ''; }
}

function signLedgerRows() {
  try {
    return fs.readFileSync(SIGN_LEDGER, 'utf8').split('\n').filter(Boolean)
      .map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  } catch { return []; }
}
function signLedger(entry) {
  fs.mkdirSync(path.dirname(SIGN_LEDGER), { recursive: true });
  fs.appendFileSync(SIGN_LEDGER, JSON.stringify(Object.assign({ at: new Date().toISOString() }, entry)) + '\n');
}
function robotSigned(task, id) {
  return signLedgerRows().some((r) => r.cmd === 'signed' && r.task === task && r.agreementId === id);
}
// A Submit that was pressed and never proved: nothing signs that agreement again until Adobe is read
// (`sign --task T --check`), because a second Submit could be a second signature.
// Every agreement on this task with an unproved Submit, with the name it was pressed under.
function signLocks(task) {
  const seen = new Map();
  for (const r of signLedgerRows()) {
    if (r.task !== task || !r.agreementId) continue;
    const s = seen.get(r.agreementId) || { agreementId: r.agreementId, agreement: '', signer: '', at: '' };
    s.agreement = r.agreement || s.agreement;
    s.signer = r.signer || s.signer;
    if (r.cmd === 'unconfirmed') s.at = r.pressedAt || r.at || s.at;
    seen.set(r.agreementId, s);
  }
  return [...seen.values()].filter((l) => signUnconfirmed(task, l.agreementId));
}
function signUnconfirmed(task, id) {
  const mine = signLedgerRows().filter((r) => r.task === task && r.agreementId === id && ['unconfirmed', 'cleared'].includes(r.cmd));
  return !!mine.length && mine[mine.length - 1].cmd === 'unconfirmed' && !robotSigned(task, id);
}

// The approval, read through agent-dispatch.py like every other gate here (assertApproved), so the
// signature and the approval loop can never disagree about what Kevin approved.
function signBinding(taskId) {
  if (!/^rec[A-Za-z0-9]{14}$/.test(taskId || '')) die(`--task must be an Airtable record id, got "${taskId}"`);
  let out;
  try {
    out = execFileSync('python3', [process.env.AGENT_OUTCOME_SCRIPT || path.join(REPO, 'scripts', 'agent-dispatch.py'), 'outcome', taskId],
                       { encoding: 'utf8', timeout: 60000 });
  } catch (e) {
    die(`could not read the approval state for ${taskId}: ${(e.stderr || e.message || '').toString().trim()}`);
  }
  let state;
  try { state = JSON.parse(out); } catch { die(`unreadable approval state for ${taskId}: ${out.slice(0, 200)}`); }
  if (state.signProblem) die(`task ${taskId} may not be signed: ${state.signProblem}.`);
  const card = state.signAsKevin || {};
  const door = SIGN_DOORS[String(card.signer || '').toLowerCase()];
  // The same answer twice: the Python check above, and the plain fields every gate reads.
  if (state.outcome !== 'Approved as-is' || state.approved !== true || state.formCard || state.trial) {
    die(`task ${taskId} is not approved as it stands (Approval Outcome: ${state.outcome || 'not set'}).`);
  }
  if (!door || !AGREEMENT_ID_RE.test(card.agreementId || '') || !normName(card.agreement)) {
    die(`task ${taskId}'s card does not name one agreement on a door the robot holds.`);
  }
  if (robotSigned(taskId, card.agreementId)) die(`the robot has already signed ${card.agreementId} for ${taskId}.`);
  if (signUnconfirmed(taskId, card.agreementId)) {
    die(`a Submit on ${card.agreementId} was pressed for ${taskId} and never proved. Read Adobe first: `
      + `node scripts/agent-browser.js sign --task ${taskId} --check --shot <png>`);
  }
  if (!/^https:\/\//.test(card.documentUrl || '')) die(`task ${taskId}'s card carries no link to the copy Kevin read.`);
  if (!/^[0-9a-f]{64}$/.test(card.documentSha256 || '')) die(`task ${taskId} has no fingerprint of the copy Kevin was shown.`);
  return Object.assign({}, card, { door });
}

// Dry run only: the one agreement of this exact name waiting for the door's signature, and its id.
async function findWaitingAgreement(page, name) {
  await page.goto(SIGN_LIST_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
  // THE CONTROL: an empty list is also what a signed-out session looks like, so the agreements app
  // must have drawn its own nav before "not found" is believed (signature-watch.js does the same).
  try {
    // Attached, not visible: Adobe draws the nav three times and the first copy is hidden (16 Oct 2026).
    await page.locator('text=/Waiting for you \\(\\d+\\)/').first().waitFor({ state: 'attached', timeout: SIGN_WAIT.page });
  } catch {
    die('the Adobe agreements list did not draw, so "no such agreement" cannot be told from a signed-out '
      + 'session. Check: node scripts/agent-browser.js session --site acrobat.adobe.com');
  }
  await page.waitForTimeout(SIGN_WAIT.list);
  const rows = page.locator(`[role=row]:has([title=${JSON.stringify(name)}])`);
  const n = await rows.count();
  if (!n) die(`no agreement named "${name}" is waiting for info@agilelets.co.uk's signature in Adobe.`);
  if (n > 1) die(`${n} agreements named "${name}" are waiting: one of them is a duplicate. Cancel it in Adobe `
    + '(Waiting for you > Cancel, "Notify recipients" unticked) before asking Kevin to approve either.');
  await rows.first().locator('[role=gridcell]').nth(1).click({ position: { x: 3, y: 3 } });
  const open = page.locator('button:has-text("Open Agreement")').first();
  try { await open.waitFor({ state: 'visible', timeout: 30000 }); } catch { die(`"${name}" opened no agreement panel.`); }
  await open.click();
  await page.waitForURL(/signUri=/, { timeout: 60000 }).catch(() => {});
  const id = agreementIdFromUrl(page.url());
  if (!id) die(`Adobe's agreement page for "${name}" carries no readable agreement id (${page.url().slice(0, 120)}).`);
  return id;
}

// The agreement's own page, opened by id: the name Kevin approved and Adobe's status for it.
async function readAgreement(page, id, name) {
  await page.goto(agreementPageUrl(id), { waitUntil: 'domcontentloaded', timeout: 60000 });
  try { await page.locator('text=/Status:/').first().waitFor({ state: 'attached', timeout: SIGN_WAIT.page }); } catch {
    die(`Adobe's page for agreement ${id} did not draw (signed out, or no such agreement).`);
  }
  await page.waitForTimeout(SIGN_WAIT.settle);
  const text = await page.locator('body').innerText();
  if (!text.split('\n').map(normName).includes(normName(name))) {
    die(`Adobe's agreement ${id} is not named "${name}", the document Kevin approved.`);
  }
  return { status: normName((text.match(/Status:\s*([^\n]+)/) || [])[1]) };
}

// The signing page for that agreement, opened from its own View & Sign; it must be for the same id and name.
async function openSigningPage(page, ctx, id, name) {
  const view = page.locator('button:has-text("View & Sign")').first();
  try { await view.waitFor({ state: 'visible', timeout: 30000 }); } catch {
    die(`Adobe offers no View & Sign on agreement ${id}: it is not waiting for this account's signature.`);
  }
  const popup = ctx.waitForEvent('page', { timeout: 30000 }).catch(() => null);
  await view.click();
  const p = (await popup) || page;
  try { await p.waitForSelector('[data-testid="signature-form-field"]', { timeout: SIGN_WAIT.page }); } catch {
    die('the signing page shows no signature box for this account.');
  }
  await p.waitForTimeout(SIGN_WAIT.settle);
  const u = adobeHostOf(p.url());
  if (!u || !ADOBE_SIGN_PAGE_RE.test(u.pathname)) die(`View & Sign did not open an Adobe signing page (${p.url().slice(0, 120)}).`);
  if (u.searchParams.get('aid') !== id) die(`the signing page is for agreement ${u.searchParams.get('aid')}, not ${id}. Nothing was signed.`);
  const title = await p.locator('input[aria-label="Document Title"]').first().inputValue().catch(() => '');
  if (normName(title) !== normName(name)) die(`the signing page's document is "${title}", not "${name}". Nothing was signed.`);
  return p;
}

// What the signing page asks of this account, before anything is applied.
async function signingAsks(p) {
  const labels = await p.locator('[data-testid="signature-form-field"]').evaluateAll(els => els.map(e => e.getAttribute('aria-label') || ''));
  const m = (await p.locator('body').innerText()).match(/(\d+) required fields? remaining/i);
  return { boxes: labels.length, empty: labels.filter(l => /click to sign/i.test(l)).length, remaining: m ? Number(m[1]) : null };
}

// Adobe's Submit never stops moving once every field is filled (a pulse; live, 16 Oct 2026: Playwright's
// click waited 30 s on "element is not stable" twice and nothing was signed). So prove it is the thing at
// its own centre, with nothing over it, and press it there without waiting for it to keep still.
async function assertSubmitPressable(p, footer) {
  const hit = await footer.evaluate((el) => {
    const r = el.getBoundingClientRect();
    const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return { onTop: !!top && (top === el || el.contains(top)), inView: r.width > 0 && r.height > 0
      && r.top >= 0 && r.left >= 0 && r.bottom <= innerHeight && r.right <= innerWidth };
  });
  if (!hit.inView || !hit.onTop) {
    die(`Adobe's Submit is ${hit.inView ? 'covered by something else' : 'not on screen'}, so it was not pressed. Nothing was signed.`);
  }
}

// Kevin's signature into every empty box, then Adobe's own word that nothing else is required. The
// account door's click applies the account's saved signature; the link door types his name in Adobe's
// signature dialog (its Type tab) and presses the dialog's Apply (probed live, 16 Oct 2026).
async function applySignature(p, door) {
  const boxes = p.locator('[data-testid="signature-form-field"]');
  const n = await boxes.count();
  const mine = door.savedSignature || door.typedName;
  for (let i = 0; i < n; i++) {
    if (!/click to sign/i.test(await boxes.nth(i).getAttribute('aria-label') || '')) continue;
    await boxes.nth(i).click();
    if (door.kind === 'link') {
      // The first box opens Adobe's dialog; a later one may take the name already given, with no dialog.
      const box = p.locator('[role=dialog] input[aria-label="Type your signature above"]').first();
      const filled = async () => (await boxes.nth(i).getAttribute('aria-label') || '').includes(door.typedName);
      let dialog = false;
      for (let t = 0; t < 40 && !dialog && !(await filled()); t++) {
        dialog = await box.isVisible().catch(() => false);
        if (!dialog) await p.waitForTimeout(500);
      }
      if (dialog) {
        const tab = p.locator('[data-testid="sign-canvas-type-tab"]').first();
        if (await tab.count()) await tab.click();
        await box.fill(door.typedName);
        await p.locator('[role=dialog] button', { hasText: /^\s*Apply\s*$/ }).first().click();
      } else if (!(await filled())) {
        die('Adobe opened no signature dialog and put no name in the box.');
      }
    }
    await p.waitForTimeout(2500);
  }
  const after = await boxes.evaluateAll(els => els.map(e => e.getAttribute('aria-label') || ''));
  const wrong = after.filter(l => !l.includes(mine));
  if (wrong.length) die(`Adobe put something other than "${mine}" in `
    + `${wrong.length} of ${n} box(es) ("${wrong[0].slice(0, 60)}"). Nothing was submitted.`);
  const footer = p.locator('[data-testid="footer-submit-button"]').first();
  try { await footer.waitFor({ state: 'visible', timeout: 20000 }); } catch { die('the signing page shows no Submit.'); }
  const said = (await footer.getAttribute('aria-label')) || '';
  if (!/all required fields complete/i.test(said)) {
    die(`the document asks for more than Kevin's signature (Adobe: "${said.slice(0, 100)}"). Nothing was submitted; `
      + 'it stays his own step.');
  }
  return { boxes: n, footer };
}

// Adobe's PDF of the agreement as it stands now, saved to `out`.
async function downloadAgreementPdf(page, id, out) {
  // An <a role=button> under the agreement's Actions (probed 16 Oct 2026), not a <button>.
  const dl = page.locator('[role=button]:has-text("Download PDF"), button:has-text("Download PDF")').first();
  if (!(await dl.count())) die(`Adobe offers no Download PDF on agreement ${id}.`);
  const [download] = await Promise.all([page.waitForEvent('download', { timeout: 90000 }), dl.click()]);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  await download.saveAs(out);
  return out;
}

// A PDF's pages and words, read by pypdf (scripts/adobe_audit.py uses it too). Two downloads of one
// agreement differ byte for byte, so the copy Kevin read and the one about to be signed are compared
// by their words.
function pdfWords(file) {
  const { spawnSync } = require('child_process');
  const r = spawnSync('python3', ['-c',
    'import sys, json\nfrom pypdf import PdfReader\nr = PdfReader(sys.argv[1])\n'
    + 'print(json.dumps({"pages": len(r.pages), "words": " ".join(" ".join((p.extract_text() or "").split()) for p in r.pages)}))',
    file], { encoding: 'utf8', timeout: 60000 });
  if (r.status !== 0) die(`could not read the words of ${path.basename(file)}: ${(r.stderr || '').trim().slice(-160)}`);
  return JSON.parse(r.stdout);
}

// Where the two copies are compared: private to this Mac's user (a tenancy agreement carries personal
// details), and emptied after each comparison.
function compareDir() {
  const d = path.join(path.dirname(SIGN_LEDGER), 'compare');
  fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  fs.chmodSync(d, 0o700);
  return d;
}

// The copy fetched from the task must be byte for byte the one stamped at submit: a file re-attached
// under the same name after his approval is not what he approved (second review, 16 Oct 2026).
function verifyApprovedCopy(bytes, sha256) {
  const got = require('crypto').createHash('sha256').update(bytes).digest('hex');
  if (got !== sha256) die('the copy on the task is not the one Kevin was shown when he approved (it was replaced). Nothing was signed.');
}

function assertSameDocument(approved, now) {
  const a = pdfWords(approved);
  const b = pdfWords(now);
  if (!a.words.trim() || !b.words.trim()) {
    die('the document has no words to compare, so the copy Kevin read cannot be shown to be the one in Adobe. '
      + 'It stays his own step.');
  }
  if (a.pages !== b.pages || a.words !== b.words) {
    die(`the agreement in Adobe is not the document Kevin approved (${a.pages} page(s) then, ${b.pages} now; `
      + 'the words differ). It was changed after he read it. Nothing was signed: it goes back to him as a new card.');
  }
}

// ── The link door (Kevin's Gmail) ──
// The request is found by scripts/adobe_sign_link.py (Adobe's own sender, to kevinbrittain@gmail.com, the
// exact "Signature requested on" subject, a Review and sign address on Adobe's signing host). The link is a
// credential: it stays in memory here and never reaches a card, a note or a log; the card names it by linkId.
function signLinkScript() { return process.env.AGENT_SIGN_LINK_SCRIPT || path.join(REPO, 'scripts', 'adobe_sign_link.py'); }
function signLinkFor(name) {
  let out;
  try {
    out = execFileSync('python3', [signLinkScript(), 'find', '--agreement', name],
                       { encoding: 'utf8', timeout: 90000, env: Object.assign({}, process.env, { ADOBE_SIGN_LINK_REVEAL: '1' }) });
  } catch (e) {
    let why = String(e.stdout || e.message || '').trim();
    try { why = JSON.parse(why).error || why; } catch { /* plain text */ }
    die(`no usable Adobe request for "${name}" in Kevin's Gmail: ${why.slice(0, 240)}`);
  }
  const r = JSON.parse(out);
  const u = adobeHostOf(r.link || '');
  if (!u || u.pathname !== '/public/esign' || !/^tsid-[0-9a-f]{40}$/.test(r.linkId || '')) {
    die(`the Gmail request for "${name}" does not point at Adobe's signing page.`);
  }
  return r;
}
function signedEmail(name, sinceIso) {
  try {
    const out = execFileSync('python3', [signLinkScript(), 'signed', '--agreement', name, '--since', sinceIso], { encoding: 'utf8', timeout: 90000 });
    return JSON.parse(out).signed === true;
  } catch { return false; }
}
// The signing page a link opens: the document must be the approved one, and say it waits for Kevin.
async function openLinkPage(page, link, name) {
  try { await page.goto(link, { waitUntil: 'domcontentloaded', timeout: 60000 }); } catch (e) {
    die(`Adobe's signing link did not load (${hideSignToken(String(e.message || e).split('\n')[0]).slice(0, 120)}).`);
  }
  try { await page.locator('input[aria-label="Document Title"]').first().waitFor({ state: 'attached', timeout: SIGN_WAIT.page }); } catch {
    const said = (await page.locator('body').innerText().catch(() => '')).replace(/\s+/g, ' ').slice(0, 160);
    die(`Adobe's signing link opened no document ("${said}").`);
  }
  await page.waitForTimeout(SIGN_WAIT.settle);
  const title = await page.locator('input[aria-label="Document Title"]').first().inputValue().catch(() => '');
  if (normName(title) !== normName(name)) die(`the link's document is "${title}", not "${name}", the document Kevin approved.`);
  const text = await page.locator('body').innerText();
  // This door's profile must hold no Adobe session: in one, Adobe signs as that account or refuses (16 Oct 2026).
  if (/currently logged in as/i.test(text)) die("the link door's browser profile is signed in to Adobe, and it must not be. Nothing was signed.");
  return { waiting: /your turn to sign/i.test(text) };
}
// The PDF behind the link, from Adobe's Options menu: no terms are agreed to read or download it.
async function downloadFromLink(page, out) {
  // Visible only: before Continue Adobe also draws a hidden actions-menu-button (live, 16 Oct 2026).
  await page.locator('[data-testid="lhp-options-btn"]:visible, [data-testid="actions-menu-button"]:visible').first().click();
  const dl = page.locator('[data-testid="actions-menu-item-agreement-download"]').first();
  try { await dl.waitFor({ state: 'visible', timeout: 15000 }); } catch { die('Adobe offers no Download PDF on this signing link.'); }
  const [download] = await Promise.all([page.waitForEvent('download', { timeout: 90000 }), dl.click()]);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  await download.saveAs(out);
  await page.keyboard.press('Escape').catch(() => {});
  return out;
}

async function runLinkFlow(page, o, door) {
  const found = signLinkFor(o.name);
  if (o.mode === 'sign' && found.linkId !== o.id) {
    die(`the newest Adobe request for "${o.name}" in Kevin's Gmail is not the one he approved (a new link was sent). `
      + 'Nothing was signed: it goes back to him as a new card.');
  }
  const first = await openLinkPage(page, found.link, o.name);
  if (!first.waiting) die(`Adobe's link for "${o.name}" is not waiting for Kevin's signature. Nothing was signed.`);
  if (o.mode === 'dry') {
    const unsigned = await downloadFromLink(page, path.join(UPLOAD_DIR, `unsigned_${o.task}_${safeFileName(o.name)}.pdf`));
    const asks = await signingAsks(page);
    const screenshot = o.shot ? await shoot(page, o.shot) : null;
    return { agreement: o.name, agreementId: found.linkId, requester: found.requester || '', status: 'Your turn to sign', unsigned, asks, screenshot,
             onlySignature: asks.empty > 0 && (asks.remaining === null || asks.remaining === asks.empty) };
  }
  if (!o.approvedCopy || !fs.existsSync(o.approvedCopy)) die('the copy Kevin approved could not be fetched, so it cannot be compared.');
  const now = await downloadFromLink(page, path.join(compareDir(), `${o.task}_adobe_now.pdf`));
  try { assertSameDocument(o.approvedCopy, now); } finally { fs.rmSync(now, { force: true }); }
  // Continue is Adobe's "I agree to the Terms of Use, Consumer Disclosure and to use electronic signatures":
  // pressed only here, for this one document, on Kevin's approval of the card that names it, read again first.
  if (o.recheck) await o.recheck();
  await page.locator('[data-testid="lhp-continue-btn"]').first().click();
  await page.locator('[data-testid="test-esign-gate"]').first().waitFor({ state: 'detached', timeout: 20000 }).catch(() => {});
  await page.waitForTimeout(SIGN_WAIT.settle);
  const applied = await applySignature(page, door);
  if (o.recheck) await o.recheck();
  await assertSubmitPressable(page, applied.footer);
  const pressedAt = new Date(Date.now() - 120000).toISOString();   // two minutes of clock slack for Gmail's own time
  try {
    await applied.footer.click({ force: true, timeout: 10000 });
    await page.waitForSelector(`text=/You(?:'|\u2019)re all set|You finished signing/i`, { timeout: 90000 });
    const screenshot = o.shot ? await shoot(page, o.shot).catch(() => null) : null;
    // Two of Adobe's own words: its success page, and its "You signed" email to Kevin.
    let mailed = false;
    for (let i = 0; i < SIGN_WAIT.confirmTries * 2 && !mailed; i++) {
      mailed = signedEmail(o.name, pressedAt);
      if (!mailed) await page.waitForTimeout(SIGN_WAIT.confirmGap);
    }
    if (!mailed) throw new Error(`Adobe's page said all set, but its "You signed" email to Kevin has not arrived`);
    return { agreement: o.name, agreementId: found.linkId, statusBefore: 'Your turn to sign',
             statusAfter: 'Signed (Adobe page and Adobe email)', boxes: applied.boxes, screenshot };
  } catch (err) {
    const e = new Error(`SIGN NOT CONFIRMED: Submit was pressed on ${found.linkId}, then ${String(err.message || err).replace(/^BROWSER REFUSED: /, '').slice(0, 240)}. `
      + `Treat it as NOT proved: read Adobe with \`sign --task ${o.task} --check\` before anything else.`);
    e.unconfirmed = true;
    e.pressedAt = pressedAt;
    throw e;
  }
}

// One run of the signing chain on an open page. `mode` is 'dry' (find, read, download, stop) or
// 'sign' (the approved card's id; press Submit and prove it on Adobe's record). In sign mode
// `approvedCopy` is the document Kevin opened on the card and `recheck` reads his approval again just
// before Submit. Exported for the tests, which drive it against fixture pages served at Adobe's own
// addresses.
async function runSignFlow(page, ctx, o) {
  const door = o.door || SIGN_DOORS['info@agilelets.co.uk'];
  if (door.kind === 'link') return runLinkFlow(page, o, door);
  let id = o.id;
  if (o.mode === 'dry') id = await findWaitingAgreement(page, o.name);
  const before = await readAgreement(page, id, o.name);
  if (!WAITING_RE.test(before.status)) {
    die(`agreement ${id} is not waiting for this account's signature (Adobe: "${before.status}"). Nothing was signed.`);
  }
  let unsigned = null;
  if (o.mode === 'dry') {
    unsigned = await downloadAgreementPdf(page, id, path.join(UPLOAD_DIR, `unsigned_${o.task}_${safeFileName(o.name)}.pdf`));
  } else {
    if (!o.approvedCopy || !fs.existsSync(o.approvedCopy)) die('the copy Kevin approved could not be fetched, so it cannot be compared.');
    const now = await downloadAgreementPdf(page, id, path.join(compareDir(), `${o.task}_adobe_now.pdf`));
    try { assertSameDocument(o.approvedCopy, now); } finally { fs.rmSync(now, { force: true }); }
  }
  const p = await openSigningPage(page, ctx, id, o.name);
  const asks = await signingAsks(p);
  if (o.mode === 'dry') {
    const screenshot = o.shot ? await shoot(p, o.shot) : null;
    return { agreement: o.name, agreementId: id, status: before.status, unsigned, asks, screenshot,
             onlySignature: asks.empty > 0 && asks.remaining === asks.empty };
  }
  const applied = await applySignature(p, door);
  // His approval, read again at the last moment: an Undo, a knock-back or a resubmission since the
  // run began stops it here (review, 16 Oct 2026).
  if (o.recheck) await o.recheck();
  await assertSubmitPressable(p, applied.footer);
  // From the press on, every failure is "not confirmed", never "nothing was signed": a click that
  // throws may still have landed (second review, 16 Oct 2026).
  try {
    await applied.footer.click({ force: true, timeout: 10000 });
    // Adobe moves off the form when it takes the signature. Believed only from its record, below.
    await applied.footer.waitFor({ state: 'detached', timeout: 90000 }).catch(() => {});
    await p.waitForTimeout(SIGN_WAIT.settle);
    const screenshot = o.shot ? await shoot(p, o.shot).catch(() => null) : null;
    let after = { status: '' };
    let lastRead = '';
    for (let i = 0; i < SIGN_WAIT.confirmTries; i++) {
      try {
        after = await readAgreement(page, id, o.name);
        if (signedStatus(after.status)) break;
      } catch (e) { lastRead = String(e.message || e).slice(0, 160); }
      await page.waitForTimeout(SIGN_WAIT.confirmGap);
    }
    if (!after.status && lastRead) throw new Error(lastRead);
    if (!signedStatus(after.status)) throw new Error(`Adobe's agreement page reads "${after.status || 'nothing'}"`);
    return { agreement: o.name, agreementId: id, statusBefore: before.status, statusAfter: after.status,
             boxes: applied.boxes, screenshot };
  } catch (err) {
    const e = new Error(`SIGN NOT CONFIRMED: Submit was pressed on ${id}, then ${String(err.message || err).replace(/^BROWSER REFUSED: /, '').slice(0, 240)}. `
      + `Treat it as NOT proved: read Adobe with \`sign --task ${o.task} --check\` before anything else.`);
    e.unconfirmed = true;
    throw e;
  }
}

// The signature run on an open page, with its ledger rows: 'signed' only on Adobe's proof, 'unconfirmed'
// on any failure after the press (that row locks the agreement until `--check`). Exported for the tests.
async function runSign(page, ctx, task, card, approvedCopy, shot, recheck) {
  let r;
  try {
    r = await runSignFlow(page, ctx, { mode: 'sign', task, name: card.agreement, id: card.agreementId, door: card.door,
                                       shot, approvedCopy, recheck });
  } catch (e) {
    // The lock first: if the run log cannot be written, the agreement must still be locked.
    if (e.unconfirmed) signLedger({ cmd: 'unconfirmed', task, agreementId: card.agreementId, agreement: card.agreement, signer: card.signer || '',
                                    pressedAt: e.pressedAt || new Date(Date.now() - 120000).toISOString() });
    ledger({ cmd: 'sign', task, agreementId: card.agreementId, agreement: card.agreement,
             refused: !!e.refusal, unconfirmed: !!e.unconfirmed, error: String(e.message || e).slice(0, 400) });
    throw e;
  }
  signLedger({ cmd: 'signed', task, agreementId: r.agreementId, agreement: r.agreement,
               statusBefore: r.statusBefore, statusAfter: r.statusAfter, boxes: r.boxes, screenshot: r.screenshot });
  ledger({ cmd: 'sign', task, agreementId: r.agreementId, agreement: r.agreement, statusAfter: r.statusAfter,
           screenshot: r.screenshot, signed: true });
  return r;
}

// After an unproved Submit: Adobe's agreement page decides. A signed status is recorded as the robot's
// signature; "Waiting For Me to Sign" clears the lock (the Submit never landed); anything else stays locked.
async function runSignCheck(page, task, card, shot) {
  if (!AGREEMENT_ID_RE.test(card.agreementId || '') || !signUnconfirmed(task, card.agreementId)) {
    die(`no unproved Submit is on record for ${task}, so there is nothing to check.`);
  }
  const door = SIGN_DOORS[String(card.signer || '').toLowerCase()] || SIGN_DOORS['info@agilelets.co.uk'];
  let r;
  if (door.kind === 'link') {
    // Adobe's own "You signed" email decides; failing that, a link still waiting means the Submit never landed.
    // From the press itself (the run's lock row carries it); a lock with no readable time cannot be judged by mail.
    if (!Date.parse(card.at || '')) die(`the lock on ${card.agreementId} carries no time, so Adobe's email cannot be matched to it. Look at Gmail by hand.`);
    const since = new Date(Date.parse(card.at)).toISOString();
    let statusAfter = '';
    let signed = signedEmail(card.agreement, since);
    if (signed) statusAfter = 'Signed (Adobe email)';
    else {
      const found = signLinkFor(card.agreement);
      const open = found.linkId === card.agreementId ? await openLinkPage(page, found.link, card.agreement) : { waiting: false };
      statusAfter = open.waiting ? 'Waiting For Me to Sign' : 'not proved';
    }
    r = { agreement: card.agreement, agreementId: card.agreementId, statusAfter, signed,
          screenshot: shot ? await shoot(page, shot).catch(() => null) : null };
  } else {
    const now = await readAgreement(page, card.agreementId, card.agreement);
    r = { agreement: card.agreement, agreementId: card.agreementId, statusAfter: now.status,
          signed: signedStatus(now.status), screenshot: shot ? await shoot(page, shot).catch(() => null) : null };
  }
  if (r.signed) {
    signLedger({ cmd: 'signed', task, agreementId: r.agreementId, agreement: r.agreement, statusAfter: r.statusAfter, confirmedLater: true });
  } else if (WAITING_RE.test(r.statusAfter) || FINAL_STATUS_RE.test(r.statusAfter)) {
    // Still waiting: the Submit never landed. Cancelled, expired or declined: it never will. Either way the
    // lock clears; a new sign is refused anyway unless Adobe still waits for this account (third review).
    signLedger({ cmd: 'cleared', task, agreementId: r.agreementId, agreement: r.agreement, statusAfter: r.statusAfter });
  }
  ledger({ cmd: 'sign-check', task, agreementId: r.agreementId, statusAfter: r.statusAfter, signed: r.signed });
  return r;
}

// The two steps after a proved signature: the dated line on the task, and the watch that files the copy
// everyone signed. A failure is said in `problems`, never hidden, and never undoes the signature.
function signFollowUps(task, r) {
  return [
    followUp('python3', [path.join(REPO, 'scripts', 'agent-dispatch.py'), 'signed-for-kevin', task,
      '--agreement', r.agreement, '--agreement-id', r.agreementId, '--status', r.statusAfter]),
    followUp('node', [path.join(REPO, 'scripts', 'signature-watch.js'), 'register', '--task', task,
      '--agreement', r.agreement, '--then', 'file']),
  ].filter(Boolean);
}

// Run another estate script after the signature; its failure is said, never hidden, and never undoes it.
function followUp(cmd, argv) {
  const { spawnSync } = require('child_process');
  // This node, never one found on PATH (the 25 Sep 2026 "command not found: node" wall).
  const r = spawnSync(cmd === 'node' ? process.execPath : cmd, argv, { encoding: 'utf8', timeout: 120000 });
  return r.status === 0 ? '' : `${path.basename(argv[0])} ${argv[1]} failed: ${((r.stderr || r.stdout || r.error || '') + '').trim().slice(0, 200)}`;
}

async function main() {
  const [, , cmd, ...rest] = process.argv;
  const profile = arg(rest, 'profile', 'default');

  // A Your turn whose window never opened (finding 20261118-agent-dispatch-1352). The Robot sign-in app showed
  // "could not open" in an alert and logged nothing, so on 18 Nov the cause could not be found. It now writes
  // what Kevin saw and the handover's exit code here, as a handover-failed line in the robot browser log.
  if (cmd === 'handover-failed') {
    const task = arg(rest, 'task');
    if (!/^rec[A-Za-z0-9]{14}$/.test(task || '')) die(`--task must be an Airtable record id, got "${task}"`);
    const code = Number(arg(rest, 'code'));
    const message = String(arg(rest, 'message', '')).slice(0, 800);
    if (!ledger({ cmd: 'handover-failed', task, exitCode: Number.isFinite(code) ? code : null, message })) process.exitCode = 1;
    return;
  }

  if (cmd === 'sites') {
    // --retired: the hosts Kevin took off the robot, each with why and the route instead.
    if (rest.includes('--retired')) { console.log(JSON.stringify(retiredSites(), null, 2)); return; }
    console.log(JSON.stringify(loadSites(), null, 2));
    return;
  }

  // One "label | host | url | profile" line per sign-in, for the Robot sign-in
  // app's picker. Unusable profile entries go to stderr by name.
  // --for URL: only the sign-ins of the site that address belongs to (its
  // owner, as recordLoginSite resolves it). The app's "Add a new site" asks
  // this first, so an address already covered opens on its own lines (a
  // Utilita flat's profile) and is never recorded as a second site.
  if (cmd === 'signin-list') {
    const problems = [];
    const forUrl = arg(rest, 'for', null);
    let only = null;
    if (forUrl) {
      let h;
      try { h = new URL(forUrl).hostname.toLowerCase(); } catch { die(`${forUrl} is not a web address.`); }
      const sites = loadSites();
      const found = signinOwner(h, sites);
      // A sibling counts only when it holds flats: www.utilita.co.uk IS the two
      // flats, while www.youtube.com is not YouTube Studio and is added as a site.
      only = found && (!found.sibling || Array.isArray(sites[found.key].profiles)) ? found.key : '';
    }
    for (const t of signinTargets(loadSites(), problems)) {
      if (only !== null && t.host !== only) continue;
      console.log([t.label, t.host, t.url, t.profile].join(' | '));
    }
    for (const p of problems) console.error('SKIPPED: ' + p);
    return;
  }

  if (cmd === 'login') {
    // The one-time human step. Headed on purpose: Kevin signs in himself, the
    // profile keeps the cookie, and no password ever reaches an agent.
    const url = arg(rest, 'url');
    if (!url) die('--url is required');
    if (!PROFILE_NAME_RE.test(profile)) die(`--profile ${profile} is not a plain folder name.`);
    // --add is a flag of its own, never the value of another (a label "--add").
    const add = rest.some((a, i) => a === '--add' && !['--url', '--profile', '--label', '--for-wall'].includes(rest[i - 1]));
    // The address a blocked robot asked Kevin to add (8 Oct 2026, the panel's "+ Add this site"):
    // written on the ledger line, so the blocker sweep can tell the agent which site he meant when he
    // signs in somewhere other than the address it named. A plain host name or nothing.
    const forWall = String(arg(rest, 'for-wall', '') || '').toLowerCase();
    if (forWall && !/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(forWall)) {
      die(`--for-wall ${forWall} is not a plain host name.`);
    }
    const rec = recordLoginSite(url, { label: arg(rest, 'label', null), profile, add });
    if (rec.refuse) die(rec.refuse);
    const host = new URL(url).hostname.toLowerCase();
    if (rec.changed) console.log(`Recorded ${rec.host} on the allowlist.`);
    if (rec.note) console.log('NOTE: ' + rec.note);                   // the Robot sign-in app shows NOTE lines

    // TWO TRAPS, both paid for on 2 Sep 2026 (Evernote):
    //
    // 1. A login window driven by Playwright is still an automated browser,
    //    whatever flags are hidden, and Evernote answered a CORRECT password
    //    with "the password entered is incorrect" three times in a row. So
    //    the sign-in window is a PLAIN Chrome process on the profile, with
    //    nothing attached to it, which Evernote accepted first time.
    //
    // 2. Plain Chrome encrypts cookies with the Mac keychain; Playwright
    //    launches Chrome with --use-mock-keychain. Opening the profile in
    //    bare Chrome wiped the TopCashback and Loom sessions (undecryptable
    //    cookies are dropped) and saved Evernote's in a form the agent could
    //    not read. The plain window MUST carry --use-mock-keychain so every
    //    cookie Kevin creates is readable by the agent's launch.
    //
    // Falls back to the Playwright-driven window only when Chrome is absent.
    const dir = path.join(PROFILE_ROOT, profile || 'default');
    if (fs.existsSync('/Applications/Google Chrome.app')) {
      fs.mkdirSync(dir, { recursive: true });
      const { spawn } = require('child_process');
      // Hold the profile, then let the step in flight finish (25 Sep 2026).
      takeSigninHold(dir);
      process.on('exit', () => releaseSigninHold(dir));
      // Still open when the 15 minutes ran out (8 Oct 2026): written on the ledger line for diagnosis
      // only. It is NOT used to excuse the window (review): closing the last window with the red
      // button leaves Chrome running, so a real try would read as walked away and be asked for again.
      let timedOut = false, stood = null;
      try {
        // A step that passed its last hold check a moment ago launches within
        // a second or two; wait for it to show before looking for a free profile.
        await new Promise(r => setTimeout(r, 3000));
        await waitForProfile(dir, 5 * 60 * 1000,
          'the robot is still finishing a step in its browser. Nothing is wrong: try this sign-in again in a minute.');
        stood = keepSignins(dir);
        spawn('open', ['-na', 'Google Chrome', '--args', `--user-data-dir=${dir}`,
          '--use-mock-keychain', '--no-first-run', url], { stdio: 'ignore' }).unref();
        console.log(`Plain Chrome window open for ${host} (no automation attached). Log in, then Cmd+Q that window.`);
        const opened = Date.now();
        const deadline = opened + (Number(process.env.AGENT_BROWSER_LOGIN_MS) || 15 * 60 * 1000);   // env: tests only
        let seen = false;
        while (Date.now() < deadline) {
          await new Promise(r => setTimeout(r, 2000));
          const running = plainWindowOpen(dir);
          if (running) seen = true;
          else if (seen) break;
          // No window two minutes on means it never opened: say so, never report a
          // sign-in that did not happen (the old loop waited 15 minutes, then
          // handed the tasks back as if it had).
          else if (Date.now() - opened > (Number(process.env.AGENT_BROWSER_WINDOW_OPEN_MS) || 2 * 60 * 1000)) {
            die('the sign-in window did not open, so nothing was signed in. Start this sign-in again.');
          }
        }
        timedOut = plainWindowOpen(dir);
      } finally {
        releaseSigninHold(dir);
      }
      const kept = persistSessionCookies(dir);
      console.log(`Kept ${kept} session cookie(s) alive (${SESSION_COOKIE_HOURS} hours, or the site's own sessionCookieHours).`);
      ledger({ cmd: 'login', host, profile, mode: 'plain-chrome-mock-keychain', sessionCookiesKept: kept,
               ...(forWall ? { forWall } : {}), ...(timedOut ? { timedOut: true } : {}) });
      if (!timedOut) spareAfterSignin(dir, stood);                     // a window still open is still writing
      return;
    }
    let timedOut = false;
    await withPage(profile, true, async (page) => {
      await page.goto(url, { waitUntil: 'domcontentloaded' });
      console.log(`Signed-in window open for ${host}. Log in, then close the window.`);
      await page.waitForEvent('close', { timeout: 15 * 60 * 1000 }).catch(() => { timedOut = true; });
    });
    // withPage kept them as it closed; a second pass would find none (review, 29 Sep 2026).
    ledger({ cmd: 'login', host, profile, sessionCookiesKept: lastKept,
             ...(forWall ? { forWall } : {}), ...(timedOut ? { timedOut: true } : {}) });
    return;
  }

  // ── session ────────────────────────────────────────────────────────────────
  // Is the robot signed in to SITE right now? Opens the site's door, walks its
  // sessionWalk (the clicks a live session sails through and a dead one stops
  // at), and reports where it landed. The verdict is code, so a pickup run
  // and the keep-alive read the same answer instead of judging a screenshot.
  if (cmd === 'session') {
    const site = String(arg(rest, 'site', '')).toLowerCase();
    const sites = loadSites();
    const entry = sites[site];
    if (!entry || !entry.login) die(retiredRefusal(site) || `${site || '(no --site)'} is not a login site on the allowlist.`);
    // checkUrl (7 Oct 2026): a page that shows the account when signed in and sends the robot to
    // the door when not (Virgin Media's bills page). Without one the check walks the loginUrl.
    const start = arg(rest, 'url') || entry.checkUrl || entry.loginUrl;
    if (!start) die(`${site} has no login page to open (no loginUrl).`);
    if (!hostAllowed(start)) die(retiredRefusal(start) || `${start} is not on the allowlist.`);
    const shot = arg(rest, 'shot');
    const walk = Array.isArray(entry.sessionWalk) ? entry.sessionWalk : [];
    const walkOnce = () => withPage(profile, false, async (page) => {
      // The answer to the page it ENDS on: a challenge answers 403 and then lets the robot through.
      let status = 0;
      page.on('response', (r) => { try { if (r.request().isNavigationRequest() && r.frame() === page.mainFrame()) status = r.status(); } catch { /* a page that went away */ } });
      await page.goto(start, { waitUntil: 'domcontentloaded', timeout: 45000 });
      await page.waitForTimeout(3000);
      // A short check on the door itself would stop the walk at its first click.
      await settleBotCheck(page);
      const clicked = [];
      for (const label of walk) {
        const re = new RegExp('^\\s*' + String(label).replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*$', 'i');
        const loc = page.getByRole('button', { name: re }).or(page.getByRole('link', { name: re })).first();
        if (!(await loc.count())) { clicked.push({ label, found: false, url: page.url() }); break; }
        await loc.click({ timeout: 20000 });
        // A click that starts a redirect chain returns after the FIRST hop;
        // give One Login's bounce back to WebFiling time to finish.
        await page.waitForLoadState('domcontentloaded', { timeout: 30000 }).catch(() => {});
        await page.waitForTimeout(6000);
        clicked.push({ label, found: true, url: page.url() });
      }
      // One Login's bounce back to the service can be slow; a verdict taken
      // while still on account.gov.uk would read "signed out" for a live
      // session (review, 8 Sep 2026). Give it up to 20 s more to land.
      for (let i = 0; i < 10 && sessionVerdict(page.url(), 0).atOneLogin; i++) {
        await page.waitForTimeout(2000);
      }
      await settleBotCheck(page);
      const url = page.url();
      const passwordFields = await passwordFieldCount(page);
      // SIGNIN_TEXT_WINDOW, not 600 (finding 20261117-agent-dispatch-1340): the
      // words that give a passwordless door away sit under the site's own header
      // and cookie notice. isBotCheck reads its own first 2000 of this.
      const text = await domText(page, SIGNIN_TEXT_WINDOW);
      const title = await page.title();
      const doors = { entry, start };
      // A site that must SHOW its account page needs more than the door window: "Application Keys"
      // sits under eBay's own header and cookie notice, well past 2000 characters.
      const proofText = Array.isArray(entry.signedInText) && entry.signedInText.length
        ? await domText(page, PROOF_TEXT_WINDOW) : text;
      const verdict = sessionVerdict(url, passwordFields, proofText, title, doors);
      const png = await shoot(page, shot);
      // The site's own error page is not the account either (1 Dec 2026).
      if (verdict.signedIn && (status >= 500 || [401, 403, 429].includes(status))) verdict.unproven = `the site answered with an error page (${status})`;
      return { site, signedIn: verdict.signedIn, botCheck: verdict.botCheck, url, title, passwordFields, walked: clicked, text, screenshot: png,
               signinPage: onSigninPage(url, passwordFields, text, title, doors), ...(verdict.door ? { door: verdict.door } : {}),
               ...(verdict.unproven ? { unproven: verdict.unproven } : {}) };
    });
    // The verdict on the ledger is the one AFTER the robot's own refresh, when the site has one.
    // The control itself never opens a refresh window and never asks for a control of its own.
    const asControl = !!process.env.AGENT_BROWSER_CONTROL;
    const res = asControl ? await walkOnce()
      : await withSelfRefresh(entry, path.join(PROFILE_ROOT, profile || 'default'), walkOnce, plainRefresh,
        (result) => ledger({ cmd: 'refresh', site, profile, result }));
    if (!asControl && res.signedIn && !res.unproven) {
      const why = controlUnproven(site, entry, start, rest.includes('--control') ? runControl : null);
      // cannotTell: this site's check can never tell, as opposed to a bad answer today.
      if (why) { res.unproven = why; if (why === CONTROL_WHY) res.cannotTell = true; }
    }
    ledger({ cmd: 'session', site, url: res.url, signedIn: res.signedIn, botCheck: res.botCheck, signinPage: res.signinPage, profile,
             ...(res.unproven ? { unproven: res.unproven } : {}), ...(res.cannotTell ? { cannotTell: true } : {}),
             ...(res.selfRefresh ? { selfRefresh: res.selfRefresh } : {}) });
    if (res.signedIn && res.unproven) console.error(`UNPROVEN: ${site} reads signed in, but ${res.unproven}. Do not treat this as signed in or as signed out: go on with the work and judge by the page the work is on.`);
    if (res.botCheck) console.error(`BOT CHECK: ${site} shows the robot a "verify you are human" page. A sign-in will not remove it and the robot never clicks one. This is not a SIGN-IN wall.`);
    console.log(JSON.stringify(res));
    return;
  }

  if (cmd === 'read') {
    const url = arg(rest, 'url');
    if (!url) die('--url is required');
    if (!hostAllowed(url)) die(retiredRefusal(url) || `${url} is not on the allowlist.`);
    const shot = arg(rest, 'shot');
    const readOnce = () => withPage(profile, false, async (page) => {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
      // Single-page apps (Spotify for Creators, Strava's dashboard) paint nothing at
      // domcontentloaded; --wait gives them time and --wait-for waits for a selector.
      const waitMs = Number(arg(rest, 'wait', '0')) || 0;
      if (waitMs) await page.waitForTimeout(Math.min(waitMs, 60000));
      const waitFor = arg(rest, 'wait-for');
      if (waitFor) await page.waitForSelector(waitFor, { timeout: 60000 }).catch(() => {});
      // Amazon's department menu alone is ~19k characters, so a fixed 20k cap
      // returned nothing but navigation and no order data at all (18 Sep 2026).
      // --max-text lets a caller ask for more when the page is that heavy.
      await settleBotCheck(page);
      const maxText = Math.min(Number(arg(rest, 'max-text', '20000')) || 20000, 400000);
      // Each allowlisted frame's text follows the page's, under its address, so a form in an iframe is read too.
      const frames = await frameTexts(page, maxText);
      const text = (await domText(page, maxText)) + frames.filter(f => f.read && f.text).map(f => `\n\n[frame ${f.url}]\n${f.text}`).join('');
      const png = await shoot(page, shot);
      // Where the page ENDED UP and whether it is asking for a password: the
      // two facts the session keep-alive needs to tell "signed in" from "the
      // login page came back" (4 Sep 2026).
      const passwordFields = await passwordFieldCount(page);
      // --links <text>: also return the page's links whose href contains <text>, with their words.
      const needle = arg(rest, 'links');
      const links = needle ? pickLinks(await page.$$eval('a[href]', as => as.map(a => ({ href: a.href, text: a.textContent || '' }))), needle) : undefined;
      const title = await page.title();
      return { title, url: page.url(), passwordFields, botCheck: isBotCheck(text, title), text, screenshot: png, links,
        frames: frames.map(({ url: at, name, read, why }) => Object.assign({ url: at, name, read }, why ? { why } : {})) };
    });
    // A read that lands on the sign-in page of a site the robot can sign itself back in to is taken again.
    const res = await withSelfRefresh(selfRefreshEntry(url), path.join(PROFILE_ROOT, profile || 'default'), readOnce, plainRefresh,
      (result) => ledger({ cmd: 'refresh', site: new URL(url).hostname.toLowerCase(), profile, result }));
    ledger({ cmd: 'read', url, profile, screenshot: res.screenshot, ...(res.botCheck ? { botCheck: true } : {}) });
    console.log(JSON.stringify(res));
    return;
  }

  // ── loom-search ────────────────────────────────────────────────────────────
  // "Search my Loom library" — Kevin's ask, 29 Aug 2026. Returns the videos
  // matching a phrase, each with the share URL, so the caller can then pull a
  // transcript with the existing public-endpoint fetcher and read what he
  // actually said. Two steps on purpose: the library needs his session, the
  // transcript does not.
  // ── loom-search ────────────────────────────────────────────────────────────
  // "Search my Loom library" — Kevin's ask, 29 Aug 2026, against 2,255 videos.
  //
  // IT READS THE SEARCH RESPONSE, NOT THE PAGE. Two earlier attempts failed in
  // ways worth recording, because both LOOKED like they worked:
  //
  //   1. `?search=` in the URL is IGNORED by Loom. It returned the same library
  //      for every query — proven by running two unrelated queries and getting
  //      byte-identical ids back. "Here are your matches" that is really "here
  //      are your newest videos" is worse than an error.
  //   2. Typing into the box DOES search, but the results render in a typeahead
  //      listbox that contains NO links and no video id anywhere in the DOM,
  //      while the library grid behind it never changes. Scraping the page
  //      therefore returns the grid, i.e. the same bug as (1).
  //
  // The typeahead calls loom.com/graphql, and that response carries exactly
  // what is needed: id, name, share URI, duration, date, and `matchedFields`
  // saying whether the hit was in the TITLE or the TRANSCRIPT. Loom indexes
  // transcripts, which is the thing that makes this worth having at all.
  if (cmd === 'loom-search') {
    const query = arg(rest, 'query');
    if (!query) die('--query is required');
    const limit = Number(arg(rest, 'limit', '20')) || 20;
    const shot = arg(rest, 'shot');
    const LIB = 'https://www.loom.com/looms/videos';
    if (!hostAllowed(LIB)) die('loom.com is not on the allowlist.');

    const res = await withPage(profile, false, async (page) => {
      const hits = [];
      page.on('response', async (r) => {
        if (!/\/graphql/.test(r.url()) || r.request().method() !== 'POST') return;
        try {
          const j = await r.json();
          const nodes = j?.data?.videos?.videoResults?.nodes;
          if (Array.isArray(nodes) && nodes.length) hits.push(nodes);
        } catch { /* not JSON, or a response we do not care about */ }
      });

      await page.goto(LIB, { waitUntil: 'domcontentloaded', timeout: 45000 });
      await page.waitForSelector('a[href*="/share/"]', { timeout: 20000 })
        .catch(() => {});

      // Signed out is decided by whether the LIBRARY rendered, not by hunting
      // for the words "log in": Loom's marketing pages carry /share/ links, so
      // a text test alone reads the login page as a full library.
      const signedOut = await page.evaluate(() =>
        /\/login/.test(location.pathname) ||
        !document.querySelector('a[href*="/share/"]'));
      if (signedOut) return { signedOut: true, videos: [], count: 0 };

      const box = page.locator('input[aria-label*="Search for people"]').first();
      await box.waitFor({ timeout: 15000 });
      await box.click();
      await box.fill(query);

      // Wait for the SEARCH RESPONSE, not for a length of time. A sleep a shade
      // too short falls back to whatever was on screen, which is the unfiltered
      // library — the exact failure this command already had twice.
      await page.waitForFunction(() => true, null, { timeout: 1 }).catch(() => {});
      const deadline = Date.now() + 20000;
      while (!hits.length && Date.now() < deadline) await page.waitForTimeout(250);

      const png = await shoot(page, shot);
      if (!hits.length) return { signedOut: false, noResponse: true, videos: [], count: 0, screenshot: png };

      const nodes = hits[hits.length - 1].slice(0, limit);
      const videos = nodes.map((n) => {
        const v = n.video || {};
        const matched = (n.matchedFields || []).map((f) => f.fieldName);
        const secs = Number(v.playable_duration) || 0;
        return {
          id: v.id,
          title: v.name || '',
          url: (v.sharePageUri || ('https://loom.com/share/' + v.id))
                 .replace('https://loom.com', 'https://www.loom.com'),
          recorded: (v.createdAt || '').slice(0, 10),
          duration: secs >= 60 ? `${Math.round(secs / 60)} min` : `${Math.round(secs)} sec`,
          // The useful part: a transcript hit means he SAID it, even though the
          // title never mentions it.
          matchedTranscript: matched.includes('transcriptText'),
          matchedTitle: matched.includes('name'),
        };
      }).filter((v) => v.id);
      return { signedOut: false, count: videos.length, videos, screenshot: png };
    });

    if (res.signedOut) {
      console.log(JSON.stringify({
        query, error: 'NOT SIGNED IN to Loom in the agent profile. '
          + 'This is a one-time human step, and no password ever reaches an agent:'
          + '\n  node scripts/agent-browser.js login --url https://www.loom.com/looms/videos'
          + '\nA browser opens, Kevin signs in, the profile keeps the session.',
        videos: [] }, null, 2));
      ledger({ cmd: 'loom-search', query, profile, error: 'not signed in' });
      return;
    }
    if (res.noResponse) {
      // NEVER report this as "no matches". An empty answer and a search that
      // never ran look identical to a caller and mean opposite things.
      console.log(JSON.stringify({
        query, error: 'Loom returned no search response within 20s. This is NOT '
          + '"no matches" — the search did not run. Retry; if it persists the '
          + 'typeahead has changed and loom-search needs re-pointing.',
        videos: [] }, null, 2));
      ledger({ cmd: 'loom-search', query, profile, error: 'no search response' });
      return;
    }
    ledger({ cmd: 'loom-search', query, profile, count: res.count,
             screenshot: res.screenshot });
    console.log(JSON.stringify(Object.assign({ query }, res), null, 2));
    return;
  }

  if (cmd === 'handover') {
    const task = arg(rest, 'task');
    if (!/^rec[A-Za-z0-9]{14}$/.test(task || '')) die(`--task must be an Airtable record id, got "${task}"`);
    let plan = assertHandoverPlan(readPlan(arg(rest, 'plan') || handoverPlanPath(task)));
    const dryRun = rest.includes('--dry-run');
    // Estate fix 3 (Nov 2026): a form that carries on reads the stored facts for its house and owner
    // first, so Kevin is never asked again what he has already said. Refused in the dry run only: a card
    // Kevin already approved must still open.
    if (dryRun && plan.carryOn && !plan.factsFor) {
      die('this plan carries on but does not say whose form it is. Add "factsFor": {"owner": "<name>", "properties": ["<address>"]} '
        + 'so the stored facts are read first, and run `node scripts/form-facts.js lines --owner <name> --property <address>` '
        + 'to see what is already on file.');
    }
    const stored = storedFactsFor(plan, { dryRun });
    // Forms round 2: every {{fact:...}} in the steps, read now, before any browser opens. `plan` from here on
    // is the plan with them put in; `literal` is the plan as written, for the dry run's hint.
    const literal = plan;
    const factTokens = resolvePlanFacts(literal, { dryRun });
    plan = factTokens.plan;
    // Forms round 2 (cut down by review R1): what Kevin answers in his own window is RECORDED for the agent to
    // file by hand, never read back as an answer. Recorded only when the plan says whose form it is and the facts
    // file knows the owner or a house.
    const whose = { owner: stored.resolved.owner || null, properties: stored.resolved.properties || [] };
    const canKeep = !!(plan.factsFor && (whose.owner || whose.properties.length));
    const captureLog = { pending: [], errors: [] };
    // A mapped declarations page (estate fix 3, Nov 2026): the maps and his exact covers, read once per
    // handover. Whose policy it is comes only from an owner the plan names AND the facts file holds, with
    // every house on the form on file under that same owner; otherwise nothing is robot-answered. A file
    // that cannot be read is said on the line, never a reason not to open.
    const declMaps = loadDeclarationMaps();
    const exact = loadExactCovers();
    const declarationsProblem = declMaps.problems.concat(exact.problems);
    const ownerElsewhere = stored.ownerDiffers.length > 0;
    const ownerKey = !ownerElsewhere && plan.factsFor && nonEmpty(plan.factsFor.owner) && nonEmpty(stored.resolved.owner) ? stored.resolved.owner : null;
    const declOpts = { declarationMaps: declMaps, covers: exact.covers, ownerKey,
      ownerWhy: ownerElsewhere ? 'a house on this form is on file under another owner' : '' };
    const declarationsOf = r => {
      const d = (r.done || []).filter(x => x.do === 'declarations').pop();
      return d ? { site: d.site, answered: d.answered, alreadyNo: d.alreadyNo || [], attempted: d.attempted || [], his: d.his } : null;
    };
    // The agent's proof, before the card reaches Kevin: the same guard, no window, his own
    // steps skipped, a screenshot for the card, and the browser closed at the end. Nothing is
    // his yet, so no approval is read; the guard still stops before any final click.
    if (dryRun) {
      const shot = arg(rest, 'shot');
      if (!shot) die('--shot is required: the screenshot goes on the card');
      const res = await withPage(profile, false, async (page) => {
        const r = await runHandover(page, plan, Object.assign({ quiet: true, skipKevin: true, storedFacts: stored.lines }, declOpts));
        // The address it reached: a plan's `site` is the agent's own words ("axa-via-topcashback"), and the
        // keep-warm reads a line's address to know which site was used (16 Oct 2026).
        return Object.assign(r, { screenshot: await shoot(page, shot).catch(() => null), url: page.url() });
      });
      // A plan that carries on reaches the price headless when no step is his: the agent's card then
      // carries the price, and his window only re-runs the quote for him to buy (9 Oct 2026).
      const facts = { stored: stored.used.length, expired: [...new Set(stored.expired.map(x => x.label))],
        missing: [...new Set(stored.missing.map(x => (stored.resolved.properties.length > 1 && x.address ? `${x.address} ${x.label}` : x.label)))] };
      // A house owned by someone other than the owner the form is in: said, never refused.
      if (stored.ownerDiffers.length) facts.ownerDiffers = stored.ownerDiffers.map(d => d.address);
      // The labels of the stored lines it read ("Label" or "Label [house]"), never a value, source or date: the
      // agent checks a stuck question against these before it goes on a card.
      facts.held = [...new Set(stored.used.map(u => String(u.line).slice(0, String(u.line).length - `: ${u.value}`.length)))];
      // Forms round 2: the tokens it read (key and scope, never a value), and each typed literal the file already
      // holds, by that fact's label, so the agent can swap it for a token.
      facts.tokens = factTokens.tokens.map(t => ({ step: t.step, key: t.key, scope: t.scope }));
      facts.typed = typedFacts(literal, stored.used);
      // His recorded answers for this owner or these houses that are on file, as a count, with what to do about them.
      if (canKeep) {
        let n = 0;
        try { n = require('./form-facts').capturedOnFile(require('./form-facts').loadStore(), whose); } catch (e) { die(`the facts file cannot be read: ${e.message}`); }
        facts.capturedOnFile = n;
        if (n) facts.capturedHint = CAPTURED_HINT;
      }
      const declarations = declarationsOf(res);
      const out = { mode: 'handover-dry-run', task, stuck: res.stuck, end: res.end || null, screenshot: res.screenshot, steps: res.done.length, facts, declarations,
        declarationsProblem: declarationsProblem.length ? declarationsProblem : null };
      if (res.stuck && Array.isArray(res.stuck.unknown) && plan.factsFor) {
        out.factsHelp = 'Before any question in stuck.unknown goes on a card, check facts.held: a question the facts file already answers is written into the plan '
          + 'as a step with the stored value (node scripts/form-facts.js lines shows it), never put to Kevin. Only a fact in facts.missing or facts.expired is asked, once.';
      }
      ledger({ cmd: 'handover-dry-run', task, profile, site: plan.site || null, url: res.url || null, steps: res.done, stuck: res.stuck, end: res.end || null, screenshot: res.screenshot, facts,
        declarations, declarationsProblem: out.declarationsProblem });
      console.log(JSON.stringify(out));
      if (res.stuck) process.exitCode = 3;
      return;
    }
    // Checked BEFORE the window opens: Kevin approved the prepared work, or nothing runs.
    const approval = assertApproved(task, { window: true });
    // His minor edit, typed when he approved, is shown in the window: the robot fills the prepared
    // answers, and the edit is his to make before he sends (Approved with minor edits).
    const edit = String(approval.outcome || '') === 'Approved with minor edits' ? String(approval.feedback || '').trim().slice(0, 300) : '';
    const dir = path.join(PROFILE_ROOT, profile || 'default');
    // The robot's own runs wait while the window is his (their launch would fight it).
    takeSigninHold(dir);
    process.on('exit', () => releaseSigninHold(dir));
    // A robot step that passed its last hold check a moment ago launches within a second
    // or two; let it show before this window looks for the profile (as `login` does).
    await new Promise(r => setTimeout(r, Number(process.env.AGENT_HANDOVER_PAUSE_MS) || 3000));
    const tick = () => takeSigninHold(dir);                          // the hold stays fresh while it is his
    const headed = !process.env.AGENT_HANDOVER_HEADLESS;          // tests only
    let res;
    try {
      res = await withPage(profile, headed, async (page, ctx) => {
        // Logged as it OPENS (once the browser is up) as well as when it closes: a window still open
        // (Kevin waiting overnight for an emailed code) must read as in use, never as unused, and a
        // launch that failed is no window at all (scripts/rent_new_tenant.py read_windows).
        // Read again now the browser is up: the wait for the profile can be minutes, and the card may have
        // been withdrawn or answered meanwhile.
        assertApproved(task, { window: true });
        const logged = ledger({ cmd: 'handover-open', task, profile, site: plan.site || null });
        // For a robot form card the log IS the guard against a second government form: no log, no window.
        if (!logged && approval.formCard) throw new Error('the robot log could not be written, so this form window does not open');
        await turnBanner(page, FILLING);
        const r = await runHandover(page, plan, Object.assign({ onTick: tick, kevinMs: Number(process.env.AGENT_HANDOVER_KEVIN_MS) || undefined, storedFacts: stored.lines,
          factsMissing: factTokens.missing, captureLog: canKeep ? captureLog : null }, declOpts));
        const png = await shoot(page, path.join(HANDOVER_DIR, 'shots', `${task}-${Date.now()}.png`)).catch(() => null);
        r.url = page.url();                                         // before his window closes the page
        await turnBanner(page, r.stuck
          ? stuckBanner(r.stuck, plan.why)
          : `Your turn: ${plan.why}.${edit ? ` Your edit: ${edit}.` : ''} Close this window when you have finished: the other robots wait while it is open.`);
        console.log(JSON.stringify({ phase: 'your-turn', task, stuck: r.stuck, screenshot: png, edit: edit || null }));
        await waitForWindowClose(ctx, Number(process.env.AGENT_HANDOVER_WAIT_MS) || 0, tick);
        return Object.assign(r, { screenshot: png });
      });
    } finally {
      releaseSigninHold(dir);
    }
    // His answers, written only now his window is closed: a slow or locked facts file never holds his window up.
    // A failure is said on the ledger line, never thrown.
    let keptCount = 0;
    const corrected = captureLog.pending.filter(c => c.was !== undefined).map(c => ({ question: c.question }));
    if (canKeep && captureLog.pending.length) {
      const today = require('./form-facts').todayLondon();
      try {
        const w = require('./form-facts').addCapturedMany(captureLog.pending.map(c => ({ site: c.site, path: c.path, owner: whose.owner, properties: whose.properties,
          task, date: today, question: c.question, kind: c.kind, index: c.index, answer: c.answer, options: c.options, was: c.was })));
        keptCount = w.stored.length;
        for (const x of w.refused) captureLog.errors.push(`not kept: "${x.question}" (${x.why})`);
      } catch (e) { captureLog.errors.push(`his answers could not be kept: ${String(e.message || e).slice(0, 200)}`); }
    }
    ledger(Object.assign({ cmd: 'handover', task, profile, site: plan.site || null, url: res.url || null, steps: res.done, stuck: res.stuck, end: res.end || null, screenshot: res.screenshot,
      declarations: declarationsOf(res) },
      stored.conflicts.length ? { factConflicts: stored.conflicts } : {}, stored.problems.length ? { factProblems: stored.problems } : {},
      declarationsProblem.length ? { declarationsProblem } : {},
      factTokens.missing.size ? { factTokensMissing: [...factTokens.missing.keys()].map(i => i + 1) } : {},
      factTokens.problems.length ? { factTokenProblems: factTokens.problems } : {},
      canKeep ? { captured: keptCount } : {}, corrected.length ? { corrected } : {},
      captureLog.errors.length ? { captureError: captureLog.errors.slice(0, 10) } : {}));
    console.log(JSON.stringify({ mode: 'handover', task, handedOver: !res.stuck, stuck: res.stuck, end: res.end || null, screenshot: res.screenshot, steps: res.done.length }));
    if (res.stuck) process.exitCode = 3;
    return;
  }

  if (cmd === 'sign') {
    const task = arg(rest, 'task');
    const shot = arg(rest, 'shot');
    if (!shot) die('--shot is required: the picture of the signing page is the record of what the robot saw');
    if (rest.includes('--dry-run')) {
      // Before the card: no approval needed, and nothing that signs is reachable from here.
      if (!/^rec[A-Za-z0-9]{14}$/.test(task || '')) die(`--task must be an Airtable record id, got "${task}"`);
      const name = normName(arg(rest, 'agreement'));
      if (!name) die('--agreement is required with --dry-run: the agreement name exactly as Adobe shows it');
      // Which of Kevin's doors: info@agilelets.co.uk (its Adobe account, the default) or kevinbrittain@gmail.com
      // (a link Adobe emailed him).
      const signer = String(arg(rest, 'signer', 'info@agilelets.co.uk')).toLowerCase();
      const door = SIGN_DOORS[signer];
      if (!door) die(`--signer must be one of ${Object.keys(SIGN_DOORS).join(', ')}: the robot has no door for ${signer}.`);
      const r = await withPage(door.profile, false, (page, ctx) => runSignFlow(page, ctx, { mode: 'dry', task, name, door, shot }));
      ledger({ cmd: 'sign-dry-run', task, agreement: name, agreementId: r.agreementId, unsigned: r.unsigned, asks: r.asks, signer });
      const block = [`SIGN AS KEVIN: ${name}`, `AGREEMENT ID: ${r.agreementId}`, `SIGNER: ${signer}`,
                     `DOCUMENT: ${r.unsigned}`].join('\n');
      console.log(JSON.stringify(Object.assign({ mode: 'sign-dry-run', signed: false }, r, {
        card: block,
        note: r.onlySignature
          ? 'Nothing was signed. Put the card block at the top of your output, then `---` and what the document is, '
            + 'who sent it and what signing commits Kevin to; submit with --type Correspondence --attach the unsigned copy.'
          : 'Nothing was signed. Adobe asks this account for more than a signature (or its count could not be read), '
            + 'so the robot will refuse it: this one stays Kevin\'s own step (KEVIN ONLY: signature).',
      }), null, 2));
      return;
    }
    if (rest.includes('--check')) {
      // After "SIGN NOT CONFIRMED": Adobe's own page decides, for every agreement on this task the robot
      // pressed Submit on and never proved (read from its own ledger, never the card, which may have moved on).
      if (!/^rec[A-Za-z0-9]{14}$/.test(task || '')) die(`--task must be an Airtable record id, got "${task}"`);
      const locks = signLocks(task);
      if (!locks.length) die(`no unproved Submit is on record for ${task}, so there is nothing to check.`);
      const results = [];
      for (const lock of locks) {
        const door = SIGN_DOORS[String(lock.signer || '').toLowerCase()] || SIGN_DOORS['info@agilelets.co.uk'];
        results.push(await withPage(door.profile, false, (page) => runSignCheck(page, task, lock, shot)));
      }
      const problems = [];
      for (const r of results) if (r.signed) problems.push(...signFollowUps(task, r));
      const said = (r) => (r.signed ? `SIGNED (proved now): ${r.agreement}.`
        : WAITING_RE.test(r.statusAfter) ? `NOT SIGNED: ${r.agreement}: the Submit never landed. The approval stands; run sign again.`
        : FINAL_STATUS_RE.test(r.statusAfter) ? `ENDED BY ADOBE, SUBMIT UNPROVED: ${r.agreement} ("${r.statusAfter}"). Say so on the card, quoting Adobe, and close it with complete --not-signed.`
        : `NOT PROVED: ${r.agreement} ("${r.statusAfter}"). Do not sign again and do not close it: tell Kevin on the card what Adobe shows.`);
      console.log(JSON.stringify({ mode: 'sign-check', results, problems, next: results.map(said).join(' ') }, null, 2));
      if (results.some((r) => !r.signed) || problems.length) process.exit(1);
      return;
    }
    const card = signBinding(task);
    // The copy Kevin could open on his card, fetched from the task itself and checked against the fingerprint
    // stamped when he was shown it: the words the robot signs must be its words.
    const approvedCopy = path.join(compareDir(), `${task}_approved.pdf`);
    process.on('exit', () => { try { fs.rmSync(approvedCopy, { force: true }); } catch { /* best effort on the way out */ } });
    try {
      const res = await fetch(card.documentUrl);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const bytes = Buffer.from(await res.arrayBuffer());
      verifyApprovedCopy(bytes, card.documentSha256);
      fs.writeFileSync(approvedCopy, bytes, { mode: 0o600 });
    } catch (e) {
      if (e.refusal) throw e;
      die(`could not fetch the copy Kevin approved from the task (${String(e.message || e).slice(0, 120)}).`);
    }
    const recheck = async () => {
      const again = signBinding(task);
      if (again.agreementId !== card.agreementId || normName(again.agreement) !== normName(card.agreement)
          || again.documentSha256 !== card.documentSha256) {
        die('the card changed while the robot worked (its agreement or the copy Kevin was shown is different now). Nothing was signed.');
      }
    };
    let r;
    try {
      r = await withPage(card.door.profile, false, (page, ctx) => runSign(page, ctx, task, card, approvedCopy, shot, recheck));
    } finally { fs.rmSync(approvedCopy, { force: true }); }
    const problems = signFollowUps(task, r);
    console.log(JSON.stringify(Object.assign({ mode: 'sign', signed: true }, r, {
      problems,
      next: problems.length
        ? 'SIGNED. Fix the follow-up named in problems (never sign again), then complete the task.'
        : `SIGNED. Complete the task: python3 scripts/agent-dispatch.py complete ${task}. The copy everyone `
          + 'signed is filed on it by the signature watch.',
    }), null, 2));
    if (problems.length) process.exit(1);
    return;
  }

  if (cmd === 'prepare' || cmd === 'commit') {
    const plan = readPlan(arg(rest, 'plan'));
    const shot = arg(rest, 'shot');
    if (!shot) die('--shot is required: the screenshot IS the thing Kevin approves');
    // Checked BEFORE the approval read and the browser launch: a plan that
    // cannot prove its submit landed is refused while it is still cheap.
    if (cmd === 'commit') assertConfirmable(plan);
    let approval = null;
    if (cmd === 'commit' && arg(rest, 'padel-slot', null)) {
      if (arg(rest, 'task', null)) die('commit takes --task or --padel-slot, never both');
      const padel = await padelApproval(arg(rest, 'padel-slot'), arg(rest, 'padel-paid-at', null), plan);
      if (!padel.ok) die(`the padel approval does not hold: ${padel.why}. Nothing was submitted.`);
      approval = padel;
    } else if (cmd === 'commit') approval = assertApproved(arg(rest, 'task'));

    const res = await withPage(profile, false, async (page) => {
      let r;
      if (approval && approval.padel) {
        await page.goto(`https://secure.splitwise.com/api/v3.0/get_group/${approval.padel.groupId}`, { waitUntil: 'domcontentloaded', timeout: 45000 });
        const why = padelMembersProblem(plan, await domText(page, 400000), approval.padel.playerIds);
        if (why) die(`the padel approval does not hold: ${why}. Nothing was submitted.`);
      }
      try {
        r = await runSteps(page, plan.steps, cmd === 'commit', plan.confirm);
      } catch (e) {
        // The failure screenshot IS the diagnosis: without it, an unconfirmed
        // submit says only "the proof never appeared" and nobody can see the
        // modal or error the page actually showed.
        const failShot = await shoot(page, shot).catch(() => null);
        if (failShot) e.message += ` Failure screenshot: ${failShot}`;
        throw e;
      }
      const png = await shoot(page, shot);
      return Object.assign(r, { screenshot: png, url: page.url(), title: await page.title() });
    });

    ledger({
      cmd, profile, site: plan.site || null, task: arg(rest, 'task', null), padelSlot: arg(rest, 'padel-slot', null),
      steps: res.done, screenshot: res.screenshot, url: res.url,
      approvedOutcome: approval ? approval.outcome : null,
    });
    console.log(JSON.stringify({
      mode: cmd,
      stoppedBeforeSubmit: res.stoppedBeforeSubmit,
      screenshot: res.screenshot,
      url: res.url,
      title: res.title,
      steps: res.done,
      note: cmd === 'prepare'
        ? 'Form filled, NOT submitted. Attach the screenshot to the approval with `agent-dispatch.py submit --attach`.'
        : 'Submitted after an approved verdict.',
    }, null, 2));
    return;
  }

  // The USAGE block, found by its heading: a fixed line range silently cut
  // the last command off the moment a new one was added above it.
  const lines = fs.readFileSync(__filename, 'utf8').split('\n');
  const from = lines.indexOf(' * USAGE');
  console.error(lines.slice(from, lines.indexOf(' *', from)).join('\n'));
  process.exit(2);
}

// Run only when invoked directly. Required as a module, it exports the guards
// so tests can drive them against many field shapes rather than hoping a live
// page happens to contain one — the guard is the thing that must not regress,
// and a guard proved by a single lucky page is proved by nothing.
if (require.main === module) {
  main().catch(e => {
    if (e && e.refusal) { console.error(hideSignToken(e.message)); process.exit(e.exitCode || 1); }
    console.error('BROWSER ERROR: ' + hideSignToken(e && e.stack || e)); process.exit(1);
  });
}

module.exports = { sendsToReplaceKey, frameTexts, runFrameStep, namedAnswer, hostAllowed, pickLinks, runSteps, assertNotCredential, secretValueReason, assertApproved, padelApproval, padelMembersProblem, SECRET_NAME_RE, loadSites, sessionVerdict, signedInProof, PROOF_TEXT_WINDOW,
                   recordLoginSite, signinTargets, signinOwner, signinDomain, readSitesFile, retiredSite, retiredRefusal, retiredSites, withRetiredRules, retiredResolverRules,
                   assertUploadable, assertConfirmable, UPLOAD_DIR, UPLOAD_EXTENSIONS, DOWNLOAD_DIR, persistSessionCookies,
                   signinHoldActive, takeSigninHold, releaseSigninHold, waitForSigninHold, HOLD_MAX_MS, isBotCheck,
                   profileProcs, plainWindowOpen, pickOption, settleBotCheck, withPage, lastKeptCount: () => lastKept, onSigninPage,
                   assertHandoverPlan, fillTokens, runHandover, handoverPlanPath, HANDOVER_DIR, waitForWindowClose, FINAL_ACTION_RE,
                   plainRefresh, withSelfRefresh, selfRefreshEntry, isRefreshWindowLine, holdBy,
                   doorLanding, controlUnproven, runControl, spareAfterSignin, storedControl, controlSig, CONTROL_DAYS, keepSignins, kevinSignedInSince, isBotCheck, sessionCookieHours, SESSION_COOKIE_HOURS, stuckBanner, planNamed, HARD_ACTION_RE,
                   loadStandingFacts, declarationWords, DECLARATION_TOPIC_RE, factsOf,
                   loadDeclarationMaps, loadExactCovers, mappedDeclarations, clickMappedNo, NEVER_ROBOT_RE, storedFactsFor, snapshotForm, checkPlannerSteps, carryOn, valueInFacts, valueInLine, pickInLine, gasLineProblem,
                   movedOn, assertNotFinalAction, PLANNER_SCHEMA, isoFromUkDate, CARRY_PAST_RE, NEVER_PAST_RE, MOVE_ON_RE,
                   adobeSignRefusal, SIGN_WORDS_RE, isAdobeSigningPage, signBinding, runSignFlow, SIGN_DOORS,
                   agreementIdFromUrl, agreementPageUrl, AGREEMENT_ID_RE, SIGN_LIST_URL, signedStatus,
                   runSign, runSignCheck, verifyApprovedCopy, hideSignToken,
                   bareQuestion, resolvePlanFacts, typedFacts, readAnswers, captureStart, capturePoll, captureEnd, captureRefusal, waitForPageMove,
                   monacoAt, fillMonaco, firstDiffLine };
