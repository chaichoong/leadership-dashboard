#!/usr/bin/env python3
"""session-keepalive.py — keep the robot signed in, and say so when it is not.

WHY (Kevin, 4 Sep 2026: "can you build that so that's in place as well")
Most of the sites the robot works in keep a login alive for weeks IF the site
is visited; an unused session quietly expires, and the first the estate hears
of it is a robot writing SIGN-IN NEEDED in the middle of a job. Once a day this
visits every login site that can hold a session (the allowlist entries with a
loginUrl and no shortSession flag), which refreshes the cookie, and asks
agent-browser.js `session` whether the robot is signed in:

    signed in   — the session walk landed on a page of the site itself
    signed out  — a password box, One Login's pages, or still at the door
    unknown     — the walk could not run; NOT treated as signed out

The verdict is the browser lane's own (sessionVerdict, after the site's
sessionWalk clicks), the same one the pickup run and the submit gate read.
Until 15 Sep 2026 this file judged a `read` of the login URL by its path and
text, and any /login path read as signed out: Spotify for Creators, whose door
shows "Continue with Spotify" whether or not the cookie is live, raised a
sign-in task every morning with a cookie good to 2027.

A signed-out site becomes ONE task in Kevin's queue in the standard form
("SIGN-IN NEEDED: <site> (<url>)"), parked until the morning message, owned
by the Task Manager and marked KEEPALIVE CHECK so `signin-done` closes it the
moment he has signed in. Never a second task while one is open (the create
gate and signin-waiting both check). GOV.UK and HMRC are skipped on purpose:
their sessions cannot be held and need his code every time.

Only when work waits on it (7 Oct 2026). 46 of these cards in 31 days, and 81
of Kevin's 109 sign-ins handed no task to a robot: most mornings asked him to
sign in to a site nothing needed. A signed-out site now raises its card only
when `agent-dispatch.py signin-waiting` lists a task waiting on that host (a
SIGN-IN NEEDED line or a SIGN-IN wall) other than a card of this file's own.
Otherwise its state is recorded in status.json and nothing is raised: the job
that next needs the site asks for the sign-in then, and the pickup works it.

Or when a scheduled job uses it (18 Nov 2026). The hourly Content Engine
publisher is not a task and raises no wall, so the robot's YouTube Studio
sign-in read signed out every morning from 17 Oct and sat under nothingWaiting
for 33 days while the publisher could not open Studio. A job lists the sign-ins
it uses under `signins` on its own entry in scripts/job-schedule.json, the one
place (a job switched off needs nothing), and a signed-out site a job uses
raises the same card: one while it is open, and the "did not hold" and "Kevin
tried" rules below apply to it unchanged. A listed site this run cannot check
(not a login site on the robot's list, or a short-session one) is named under
jobNeedsUnchecked and fails the run, and so does a schedule it cannot read:
never a quiet board. The stated cost: a job never stops using its site, so a
card closed without a sign-in comes back the next morning while the site is
still signed out. Take the site off the job's list to stop that.

A job can list a sign-in held in a separate robot profile too, as
{"host": ..., "profile": ...} (18 Nov 2026: the podcast upload runs on the
`spotify` profile, which nothing ever checked). It is checked on that profile
from the profile's own sign-in page in the site's `profiles` list, under the
same hold rules on that profile. Signed out, it is asked for by a card the
Task Manager holds with a SIGN-IN wall on that profile (agent-dispatch.py
block): the wall gives the card the Sign in button that opens the profile, the
half-hourly sweep walks the profile's door, and the wall clearing closes the
card. Any wall already on that profile is the ask, so nothing more is raised.

No task for a site that did not stay signed in after his last two sign-ins,
or his last four for a site that has held one before (2 Oct 2026,
signin_hold.py): EDF had 15 of these cards, Amazon 7 and BW Legal's portal,
which has no account yet, one every morning. The site is still visited, so the
first sign-in that holds puts it back on the daily list, and a job that needs
it asks for the sign-in when it needs it.

Kept warm (16 Oct 2026, Kevin: he gives the robot access once, and the estate
keeps it). A daily visit cannot hold a site that signs the robot out after an
hour without use: Xero did that to four of his sign-ins in a week. A site whose
entry carries `idleMinutes` is visited by the 30-minute hand-back poll (`warm`)
while it is in use: a sign-in or a robot step on it in the last WARM_FOR_HOURS,
and no signed-out verdict since the last sign-in. A site nobody has used for a
day is left to lapse, so the robot never visits a portal round the clock.

Usage:  session-keepalive.py run [--dry-run]  |  warm [--dry-run]  |  selftest
State:  ~/knowledge-os/logs/session-keepalive/status.json (latest verdict per site)
"""
import glob
import json
import os
import re
import shutil
import subprocess
import sys
import urllib.parse
from datetime import datetime, timedelta, timezone

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import signin_hold  # noqa: E402

try:
    from zoneinfo import ZoneInfo
    LONDON = ZoneInfo("Europe/London")
except Exception:                                   # noqa: BLE001
    LONDON = None

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
STATE_DIR = os.path.expanduser("~/knowledge-os/logs/session-keepalive")
STATUS = os.path.join(STATE_DIR, "status.json")
SCHEDULE = os.path.join(REPO, "scripts", "job-schedule.json")     # each job's `signins` (18 Nov 2026)
TASK_MANAGER = "rec1hYELb4zS8pjjO"      # Team Members row of the Task Manager agent
F = {                                   # Tasks field ids (drift-tested in agent-dispatch.py's AF)
    "name": "fldgFjGBw6bTKJFCD", "status": "fldx4qCw17UfrKpaN", "dueDate": "fld7XP8w8kbxfETV4",
    "teamMember": "flduCtmQGpOA4eWaj", "sentForApprovalBy": "fld30Yw8SWYVp049g",
    "agentOutput": "fldzswp8fx6PqpLQ5", "taskType": "fldZ2moDV2041Sobc", "notes": "fldR7apBzSp3oxFxz",
    "deferredUntil": "fldJ9IHS1yxwYzYSN", "description": "fldRGhBQViKZKtkQ6",
}


def now_london():
    return datetime.now(LONDON) if LONDON else datetime.now()


def node_bin():
    node = (os.environ.get("AGENT_NODE_BIN") or shutil.which("node")
            or (sorted(glob.glob(os.path.expanduser("~/.nvm/versions/node/*/bin/node"))) or [None])[-1])
    if not node:
        raise RuntimeError("node not found: no AGENT_NODE_BIN, not on PATH, no nvm install")
    return node


def load_sites():
    r = subprocess.run([node_bin(), os.path.join(REPO, "scripts", "agent-browser.js"), "sites"],
                       capture_output=True, text=True, check=True)
    return json.loads(r.stdout)


# Sites read through an API instead of their console (approved build recmhJvRbtFWBqKHn, 23 Oct 2026).
# Google asks for the Admin console password again 1 to 3 hours after every sign-in, so no visit can hold
# it. Each morning the reader below runs first; while it passes, the console is NOT visited and no Admin
# sign-in is asked for a read. A failing or missing reader (before setup, or delegation withdrawn) falls
# back to the console visit exactly as before, so a broken API route is never a quiet board.
API_ROUTES = {
    "admin.google.com": [os.path.join(REPO, "scripts", "google-admin-read.py"), "check"],
}


def api_route(host, run=subprocess.run):
    """(ok, detail) from HOST's API reader, or (False, "") for a site with none. Never raises."""
    argv = API_ROUTES.get(host)
    if not argv:
        return False, ""
    try:
        r = run([sys.executable] + argv, capture_output=True, text=True, timeout=300)
    except Exception as e:                                  # noqa: BLE001
        return False, "api reader could not run: %s" % str(e)[:200]
    try:
        out = json.loads(r.stdout or "{}")
    except ValueError:
        out = {}
    ok = r.returncode == 0 and out.get("ok") is True
    return ok, str(out.get("why") or (r.stderr or "").strip() or "exit %d" % r.returncode)[:200]


def keepalive_sites(sites):
    """Login sites that can hold a session: loginUrl present, not shortSession."""
    return {h: v for h, v in sites.items() if v.get("login") and v.get("loginUrl") and not v.get("shortSession")}


def session_state(result):
    """'signed-in' | 'unproven' | 'signed-out' | 'bot-check' | 'unknown' from an agent-browser `session` result.

    Pure, so the selftest can pin it. The verdict is the browser lane's
    (`signedIn`, decided in code by sessionVerdict after the site's walk);
    this file no longer judges a page. No verdict is unknown, never signed out.
    """
    if not result or result.get("error") or "signedIn" not in result:
        return "unknown"
    # A bot check is not a lapsed login: a sign-in card for it could never
    # close (Cloudflare, review 25 Sep 2026). Reported, never filed.
    if result.get("botCheck"):
        return "bot-check"
    # The robot's own refresh (Amazon) could not run, or its second read failed:
    # nobody learned whether the site would have let it back in. Unknown, never a card.
    refresh = str(result.get("selfRefresh") or "")
    if not result.get("signedIn") and (refresh.startswith("not run") or "second read failed" in refresh):
        return "unknown"
    # Signed in, but an empty browser reads the same (1 Dec 2026): nobody learned anything. Never
    # shown as signed in, and never a card either, because it is not a signed-out reading.
    if result.get("signedIn") and result.get("unproven"):
        return "unproven"
    return "signed-in" if result.get("signedIn") else "signed-out"


# ── A loss across many sites at once (1 Dec 2026) ────────────────────────────
# 14 sites lost their sign-in between the checks of 23 and 24 Nov 2026, every one of them on our own
# account, and the run ended green. Sites sign the robot out one at a time; three or more together, a
# quarter of those that were in, is something of ours.
MASS_LOSS_MIN = 3
MASS_LOSS_SHARE = 0.25
STORE_ERRORS = 5


def mass_loss(before, after):
    """The sign-ins proved live in the last report and signed out in this one, when there are too many
    for it to be the sites; else []. BEFORE and AFTER are status.json `sites` maps."""
    was = [k for k, r in (before or {}).items() if isinstance(r, dict) and r.get("state") == "signed-in"]
    lost = sorted(k for k in was if (after.get(k) or {}).get("state") == "signed-out")
    return lost if len(lost) >= MASS_LOSS_MIN and len(lost) >= MASS_LOSS_SHARE * len(was) else []


def store_faults(since, path=None):
    """The browser ledger's lines about the sign-in store (signin-store.js) after SINCE: a wipe mended
    or not mended, or a spare that could not be taken. A missing ledger is no lines."""
    since = signin_hold._at(since)
    out = []
    try:
        with open(path or signin_hold.LEDGER, encoding="utf-8", errors="replace") as fh:
            for line in fh:
                if '"store-' not in line:
                    continue
                try:
                    e = json.loads(line)
                except ValueError:
                    continue
                at = signin_hold._at(e.get("at"))
                if at and (not since or at > since) and e.get("cmd") in ("store-restored", "store-wiped", "store-error"):
                    out.append(e)
    except FileNotFoundError:
        return []
    return out


def file_finding(title, detail):
    """One finding for the fixer. Raises when the queue refuses it, so the run says so."""
    r = subprocess.run([sys.executable, os.path.join(REPO, "scripts", "findings.py"), "add", "--routine", "session-keepalive",
                        "--severity", "critical", "--touches-code", "--title", title, "--where", "scripts/signin-store.js",
                        "--detail", detail, "--fix", "Find what opened the robot's profile: the browser ledger and the jobs "
                        "that ran just before, then make it open the profile in Google Chrome or through agent-browser.js."],
                       capture_output=True, text=True)
    if r.returncode != 0:
        raise RuntimeError((r.stderr or r.stdout or "findings.py refused it").strip()[:200])


def read_site(host, entry, timeout=300, profile="", url="", control=False):
    """CONTROL lets the check compare itself with an empty browser (the daily run only: it takes a moment).
    `agent-browser.js session` on HOST: the main profile, or PROFILE from its own sign-in page URL."""
    cmd = [node_bin(), os.path.join(REPO, "scripts", "agent-browser.js"), "session", "--site", host]
    cmd += (["--control"] if control else []) + (["--profile", profile] if profile else []) + (["--url", url] if url else [])
    try:
        # 300: a site the robot signs itself back in to (Amazon) walks twice around a 20-second window.
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
    except subprocess.TimeoutExpired:
        return {"error": "timeout"}
    if r.returncode != 0:
        return {"error": (r.stderr or r.stdout or "read failed").strip()[:300]}
    try:
        return json.loads(r.stdout)
    except ValueError:
        return {"error": "unreadable output"}


def not_holding_note(host, entry, events=None, profile="default"):
    """Why no task is raised for a signed-out HOST, or '' when one should be.

    `events` is the browser ledger read AFTER this run's own check of the
    site, so that check counts toward the newest sign-in. ENTRY is the site's
    entry, or a profile's own entry for a separate PROFILE (its loginUrl)."""
    url_host = urllib.parse.urlsplit(entry.get("loginUrl") or "").hostname
    unheld = signin_hold.unheld_signins(signin_hold.load_events() if events is None else events, host, url_host,
                                        profile or "default")
    if not unheld:
        return ""
    days = [(d.astimezone(LONDON) if LONDON else d).strftime("%d %b").lstrip("0") for d in unheld]
    return "not raised: signed out again after the sign-ins of %s" % " and ".join([", ".join(days[:-1]), days[-1]])


def kevin_try_failed(host, entry, events=None, now=None, profile="default"):
    """True when his sign-in window on HOST in the last week was followed by a signed-out read
    within signin_hold.TRY_READ_HOURS (this run's own check included) and nothing read signed in
    since. The same rule as agent-dispatch.py kevin_tried_reason for a SIGN-IN wall."""
    url_host = urllib.parse.urlsplit(entry.get("loginUrl") or "").hostname
    since = ((now or datetime.now().astimezone()) - timedelta(days=7)).isoformat()
    return bool(signin_hold.kevin_signin_failed(signin_hold.load_events() if events is None else events,
                                                {host, url_host}, since, profile or "default"))


def waiting_groups():
    """Every site with a task waiting on a sign-in, as `agent-dispatch.py signin-waiting
    --no-walk` lists them: the same read the morning message, waiting.json and the Robot
    sign-in app use. Raises when the read fails or prints no list: never an empty one."""
    # --no-walk: this run has just walked the site itself; a second walk would
    # fight it for the one robot profile, and the listing is all it needs.
    r = subprocess.run([sys.executable, os.path.join(REPO, "scripts", "agent-dispatch.py"), "signin-waiting", "--no-walk"],
                       capture_output=True, text=True)
    if r.returncode != 0:
        raise RuntimeError("signin-waiting failed: " + (r.stderr or "")[:200])
    said = json.loads(r.stdout)
    groups = said.get("sites")
    if not isinstance(groups, list):
        raise RuntimeError("signin-waiting printed no list of sites")
    # Walls on a separate profile are listed apart, away from the app's main-profile windows (18 Nov 2026).
    return groups + [g for g in said.get("profileWalls") or [] if isinstance(g, dict)]


DECLINED = os.environ.get("KEEPALIVE_DECLINED_FILE") or os.path.join(STATE_DIR, "declined.jsonl")
DECLINED_DAYS = 7      # agent-dispatch.py KEEPALIVE_DECLINED_DAYS


def kevin_declined(host, profile, now=None, path=None):
    """His newest "I can't do this" on the keep-alive's card for HOST and PROFILE in the last
    DECLINED_DAYS ({at, why}), or None. agent-dispatch.py send_back_blocked writes the lines. A file
    that cannot be read raises: the caller says so and asks anyway, never a quiet skip."""
    floor = (now or datetime.now(timezone.utc)) - timedelta(days=DECLINED_DAYS)
    best = None
    try:
        with open(path or DECLINED, encoding="utf-8", errors="replace") as fh:
            lines = fh.readlines()
    except FileNotFoundError:
        return None
    for line in lines:
        try:
            rec = json.loads(line)
        except ValueError:
            continue
        at = signin_hold._at(rec.get("at")) if isinstance(rec, dict) else None
        if at and at >= floor and rec.get("host") == host and (rec.get("profile") or "") == (profile or "") \
                and (not best or at > best[0]):
            best = (at, rec)
    return {"at": best[0], "why": str(best[1].get("why") or "")} if best else None


# The name signin_task_fields gives this file's own cards. A card of ours is a
# sign-in to ask for, never a task waiting on the site (the selftest pins the two).
KEEPALIVE_NAME_RE = re.compile(r"^SIGN-IN: .+ session lapsed$")


def waiting_on(host, groups, profile=""):
    """(work, ours): the tasks waiting on HOST that are real work, and this file's own open cards.
    PROFILE picks a separate profile's group (signin-waiting lists a wall on one by itself, 18 Nov
    2026); the main profile's groups carry none."""
    tasks = [t for g in groups if g.get("host") == host and (g.get("profile") or "") == (profile or "")
             for t in (g.get("tasks") or [])]
    ours = [t for t in tasks if KEEPALIVE_NAME_RE.match(str(t.get("name") or ""))]
    return [t for t in tasks if t not in ours], ours


def _url_host(url):
    try:
        return (urllib.parse.urlsplit(url or "").hostname or "").lower()
    except ValueError:
        return ""


def card_host(host, entry, sites):
    """The host `agent-dispatch.py signin-waiting` files this site's card under, by its own rule
    (signin_site_for on the card's sign-in address, then signin_door_host): the longest entry on
    the list that the sign-in page's host is or sits under, folded onto that entry's own sign-in
    page when that is a login site. go.xero.com's card sits under login.xero.com, so its own open
    card is looked for there too (review, 18 Nov 2026), or a job's card for it would be raised
    again every morning. tests/signin-hold.test.js holds the two rules together on the real list."""
    url_host = _url_host(entry.get("loginUrl"))
    best = None
    for h in sites:
        if url_host and (url_host == h or url_host.endswith("." + h)) and (best is None or len(h) > len(best)):
            best = h
    if not best:
        return host
    door = _url_host((sites.get(best) or {}).get("loginUrl"))
    return door if door and door != best and (sites.get(door) or {}).get("login") else best


PROFILE_NAME_RE = re.compile(r"^[a-z0-9][a-z0-9-]*$")     # agent-browser.js PROFILE_NAME_RE, a plain folder name


def need_key(host, profile=""):
    """A sign-in's key in this file's reports: the host on the main profile, "host (profile)" on another."""
    return host if (profile or "default") == "default" else "%s (%s)" % (host, profile)


def split_need(key):
    """(host, profile) from need_key's form; the main profile's is ''."""
    m = re.match(r"^(\S+) \(([a-z0-9][a-z0-9-]*)\)$", key)
    return (m.group(1), m.group(2)) if m else (key, "")


def profile_entry(sites, host, profile):
    """A site's entry for one of its separate profiles ({profile, label, loginUrl}), or None."""
    entry = sites.get(host) or {}
    if not entry.get("login"):
        return None
    for p in entry.get("profiles") or []:
        if isinstance(p, dict) and p.get("profile") == profile:
            # A profile opens its own site only, as agent-browser.js signinTargets lists it.
            door = _url_host(p.get("loginUrl"))
            return p if door == host or door.endswith("." + host) else None
    return None


def job_signins(path=None):
    """({key: [job, ...]}, [problem, ...]): the robot sign-ins each scheduled job uses, from the
    `signins` list on its entry in scripts/job-schedule.json, keyed by need_key. An item is a host
    (the main profile) or {"host": ..., "profile": ...} for a separate profile (18 Nov 2026: the
    podcast upload runs on the robot's `spotify` profile). A job switched off (`enabled: false`)
    uses nothing. A malformed list is a problem for that job alone, named, while every other job's
    sign-ins are still read. Raises when the file cannot be read: never an empty map, because an
    empty map reads as "no job needs anything" and silences the ask (18 Nov 2026)."""
    with open(path or SCHEDULE, encoding="utf-8") as fh:
        schedule = json.load(fh)
    if not isinstance(schedule, dict):
        raise ValueError("job-schedule.json is not a map of jobs")
    needs, problems = {}, []
    for job, cfg in sorted(schedule.items()):
        if job.startswith("_") or not isinstance(cfg, dict) or cfg.get("enabled") is False:
            continue
        hosts = cfg.get("signins")
        if hosts is None:
            continue
        keys = []
        for h in hosts if isinstance(hosts, list) else [None]:
            if isinstance(h, str) and h.strip():
                keys.append(need_key(h.strip().lower()))
            elif isinstance(h, dict) and isinstance(h.get("host"), str) and h["host"].strip() \
                    and isinstance(h.get("profile"), str) and PROFILE_NAME_RE.match(h["profile"]):
                keys.append(need_key(h["host"].strip().lower(), h["profile"]))
            else:
                keys = None
                break
        if keys is None:
            problems.append("%s: signins must be a list of hosts, or {\"host\", \"profile\"} for a separate "
                            "profile" % job)
            continue
        for k in keys:
            needs.setdefault(k, []).append(job)
    return needs, problems


def job_names(jobs):
    """The plain names the estate's job list gives JOBS (js/automations-data.js, as built_inventory
    reads it), each falling back to its key: a card names the job in words Kevin knows."""
    try:
        import built_inventory
        named = built_inventory.automation_entries(built_inventory.automations_text())[0]
    except Exception:                                       # noqa: BLE001
        named = {}
    return [str((named.get(j) or {}).get("name") or j) for j in jobs]


def signin_task_fields(host, entry, when, work=(), jobs=()):
    label = entry.get("label") or host
    url = entry["loginUrl"]
    stamp = when.strftime("%d %b %Y %H:%M")
    # Park it for the NEXT 08:00 message: a run before 08:00 (the scheduled
    # 06:40) means today's message; a run after it means tomorrow's. Found on
    # the first live dry-run: "tomorrow" from a 06:40 run skipped a whole day.
    parked_for = when if when.hour < 8 else when + timedelta(days=1)
    tomorrow = parked_for.strftime("%Y-%m-%d")
    names = "; ".join(str(t.get("name") or t.get("id") or "")[:80] for t in work[:5])
    why, after = [], []
    if work or not jobs:
        why.append(f"{len(work)} task{'s' if len(work) != 1 else ''} wait{'s' if len(work) == 1 else ''} on it"
                   + (f": {names}" if names else ""))
        after.append("the waiting work is handed back to its robot")
    if jobs:
        # A job is not a task: the card says which one uses the site, so the ask is never unexplained.
        why.append(f"{'a scheduled job uses' if len(jobs) == 1 else 'scheduled jobs use'} it ({', '.join(job_names(jobs))})")
        after.append(f"{'its next run has' if len(jobs) == 1 else 'their next runs have'} the session")
    output = (f"SIGN-IN NEEDED: {label} ({url})\n\n"
              f"The robot's login to {label} has lapsed (daily session check, {stamp}), and "
              + ", and ".join(why) + ".\n\n"
              "**Carrying this out will involve:** Nothing until you sign in; the moment you do, "
              "the robot's session is back, " + ", ".join(after) + ", and this closes itself.")
    return {
        F["name"]: f"SIGN-IN: {label} session lapsed",
        F["description"]: f"Daily session keep-alive found {label} signed out on {stamp}.",
        F["status"]: "Approval",
        F["dueDate"]: when.strftime("%Y-%m-%d"),
        F["deferredUntil"]: tomorrow,
        F["teamMember"]: [TASK_MANAGER],
        F["sentForApprovalBy"]: [TASK_MANAGER],
        F["taskType"]: "Admin",
        F["agentOutput"]: output,
        F["notes"]: f"[{stamp} — session-keepalive] KEEPALIVE CHECK: {label} ({host}) signed out. "
                    "Parked until the morning message; closes on sign-in.",
    }


def create_task(fields, dry_run):
    if dry_run:
        return {"dryRun": True}
    # --force: the duplicate gate's fuzzy pass folded six "SIGN-IN: <site>
    # session lapsed" tasks into one on the first live run (4 Sep 2026), so
    # five sites vanished from the morning list. One task per site is the
    # point; `waiting_on` is the dedupe, per host, before we get here.
    r = subprocess.run([sys.executable, os.path.join(REPO, "scripts", "create-agent-task.py"), "create",
                        "--force", "--fields-json", json.dumps(fields)], capture_output=True, text=True)
    out = r.stdout.strip()
    try:
        said = json.loads(out.splitlines()[-1]) if out else {}
    except ValueError:
        said = {}
    if r.returncode != 0:
        # Exit 4: the task EXISTS with fields missing (create-agent-task.py). Named as a card that was
        # created, so the run fails loudly rather than leaving a half-made card unremarked (review, 18 Nov 2026).
        if said.get("taskId"):
            raise RuntimeError("card %s was created but incomplete (exit %d): %s"
                               % (said["taskId"], r.returncode, (r.stderr or out)[:250]))
        raise RuntimeError("create-agent-task failed: " + (r.stderr or r.stdout)[:300])
    return {"created": True, "action": said.get("action"), "taskId": said.get("taskId"), "out": out[:200]}


def profile_card_fields(host, profile, label, when, jobs):
    """The keep-alive's card for a lapsed sign-in on a separate profile (18 Nov 2026). It is created
    as the Task Manager's task and walled at once (raise_profile_card): the wall is what puts it in
    Kevin's queue with a Sign in button for that profile, so it carries no SIGN-IN NEEDED line, which
    would send him to the main profile's window instead."""
    stamp = when.strftime("%d %b %Y %H:%M")
    output = (f"The robot's login to {label} has lapsed (daily session check, {stamp}), and "
              f"{'a scheduled job uses' if len(jobs) == 1 else 'scheduled jobs use'} it "
              f"({', '.join(job_names(jobs))}). It is held in the robot's separate {profile} browser profile.\n\n"
              "**Carrying this out will involve:** Nothing until you sign in from this card; the next check "
              "that finds the session live closes it by itself.")
    return {
        F["name"]: f"SIGN-IN: {label} session lapsed",
        F["description"]: f"Daily session keep-alive found {label} ({host}, profile {profile}) signed out on {stamp}.",
        F["status"]: "Today",
        F["dueDate"]: when.strftime("%Y-%m-%d"),
        F["teamMember"]: [TASK_MANAGER],
        F["taskType"]: "Admin",
        F["agentOutput"]: output,
        F["notes"]: f"[{stamp} — session-keepalive] KEEPALIVE CHECK: {label} ({host}, profile {profile}) signed out. "
                    "A SIGN-IN wall on that profile puts it in Kevin's queue; the wall clearing closes it.",
    }


def raise_profile_card(host, profile, fields, why, dry_run):
    """Create the card and record a SIGN-IN wall on PROFILE with `agent-dispatch.py block`. The wall
    gives the card its Sign in button (robotsignin://profile/<profile>), has the half-hourly sweep
    walk that profile's own door, and closes the card when the session is live (wake_blocked). A card
    the gate did not create is never walled: the id would be another task's."""
    if dry_run:
        return {"dryRun": True, "wall": need_key(host, profile)}
    made = create_task(fields, False)             # raises "card <id> was created but incomplete" on exit 4
    tid = made.get("taskId")
    if made.get("action") != "created" or not tid:
        raise RuntimeError("the task gate did not create the card (%s): %s" % (made.get("action"), made.get("out")))
    try:
        block_wall(tid, host, profile, why)
    except Exception as e:                                  # noqa: BLE001
        raise RuntimeError("card %s was created but its sign-in wall was refused: %s" % (tid, str(e)[:300]))
    return {"created": True, "taskId": tid, "wall": need_key(host, profile)}


def block_wall(task_id, host, profile, why):
    """`agent-dispatch.py block TASK --kind SIGN-IN --subject HOST --profile PROFILE`; raises on a refusal."""
    r = subprocess.run([sys.executable, os.path.join(REPO, "scripts", "agent-dispatch.py"), "block", task_id,
                        "--kind", "SIGN-IN", "--subject", host, "--profile", profile, "--why", why],
                       capture_output=True, text=True)
    if r.returncode != 0:
        raise RuntimeError((r.stderr or r.stdout or "block failed").strip())


def cmd_run(dry_run=False):
    all_sites = load_sites()
    sites = keepalive_sites(all_sites)
    when = now_london()
    report = {"at": when.isoformat(), "sites": {}}
    try:
        with open(STATUS, encoding="utf-8") as fh:
            before = json.load(fh)
    except (FileNotFoundError, ValueError):
        before = {}
    groups = None                                   # read once, and only if a site is signed out
    # The sign-ins scheduled jobs use (18 Nov 2026), read once before any site. A schedule that
    # cannot be read, or a job whose list is malformed, is said and fails the run; the sites are
    # still checked, and every other job's sign-ins still count.
    try:
        (needs, needs_problems), needs_error = job_signins(), ""
    except Exception as e:                                  # noqa: BLE001
        needs, needs_problems, needs_error = {}, [], str(e)[:300]
    def checkable(key):
        host, prof = split_need(key)
        return profile_entry(all_sites, host, prof) is not None if prof else host in sites
    unchecked = {k: jobs for k, jobs in sorted(needs.items()) if not checkable(k)}
    report["jobNeeds"], report["jobNeedsUnchecked"] = needs, unchecked
    if needs_error:
        report["jobNeedsError"] = needs_error
    if needs_problems:
        report["jobNeedsProblems"] = needs_problems
    for host, entry in sites.items():
        api_ok, api_detail = api_route(host)
        if api_ok:
            # Read through the API this morning: no console visit, so no sign-in asked for (recmhJvRbtFWBqKHn).
            report["sites"][host] = {"label": entry.get("label"), "state": "api", "api": api_detail}
            continue
        # One site's failure must never stop the rest being checked, and an
        # unchecked site must read as unknown, never as fine.
        try:
            res = read_site(host, entry, control=True)
        except Exception as e:                              # noqa: BLE001
            res = {"error": str(e)[:300]}
        state = session_state(res)
        row = {"label": entry.get("label"), "state": state, "landedOn": str(res.get("url") or "")[:120]}
        if api_detail:
            row["apiFailed"] = api_detail             # the API route did not pass, so the console was visited
        if state == "unproven":
            row["unproven"] = str(res.get("unproven") or "")[:160]
        jobs = needs.get(host, [])
        if jobs:
            row["neededBy"] = jobs
        if state == "signed-out":
            # A rule that cannot be worked out never silences the ask: the site goes on to the waiting check.
            try:
                note = not_holding_note(host, entry)
            except Exception as e:                          # noqa: BLE001
                note, row["notHoldingError"] = "", str(e)[:200]
            try:
                if note:
                    row["notHolding"], row["task"] = True, note
                else:
                    if groups is None:
                        groups = waiting_groups()
                    work, ours = waiting_on(host, groups)
                    door = card_host(host, entry, all_sites)
                    if door != host:
                        # signin-waiting files this site's card under its sign-in page's host: its
                        # own open card is looked for there too (work stays this host's alone).
                        ours = ours + waiting_on(door, groups)[1]
                    row["waiting"] = [t.get("id") for t in work]
                    if not work and not jobs:
                        # Recorded, never asked for: no task and no scheduled job needs this site (7 Oct 2026).
                        row["nothingWaiting"], row["task"] = True, "not raised: no task is waiting on this site"
                    elif ours:
                        # The card's own open copy is the dedupe, for a job as for a task: one card per lapse.
                        row["task"] = "already waiting"
                    else:
                        # His own window closed and this check still found it signed out: asking him
                        # again cannot help, and the blocker sweep sends the waiting task another
                        # route (8 Oct 2026). A rule that cannot be worked out never silences the ask.
                        try:
                            tried = kevin_try_failed(host, entry)
                        except Exception as e:                  # noqa: BLE001
                            tried, row["kevinTriedError"] = False, str(e)[:200]
                        if tried:
                            row["kevinTried"], row["task"] = True, "not raised: his own sign-in did not get the robot in"
                        else:
                            fields = signin_task_fields(host, entry, when, work, jobs)
                            row["task"] = create_task(fields, dry_run)
                            # A card raised this run counts for the rest of it, where tomorrow's waiting
                            # read will file it: a site sharing its sign-in page finds it as its own.
                            groups.append({"host": door, "tasks": [{"id": "", "name": fields[F["name"]]}]})
            except Exception as e:                          # noqa: BLE001
                # The waiting read failed: NOT CHECKED, and said so in the summary, never a quiet board.
                row["task"] = {"error": str(e)[:200]}
        elif state == "unknown":
            row["error"] = res.get("error", "")
        report["sites"][host] = row
    # A sign-in a job uses on a separate profile (18 Nov 2026: the podcast upload's `spotify` profile).
    # Checked on that profile from its own sign-in page, the same hold rules on that profile, and asked
    # for with a SIGN-IN wall on it, never the main profile's card: the main window would not reach it.
    for key, jobs in sorted(needs.items()):
        host, prof = split_need(key)
        if not prof or key in unchecked:
            continue
        pent = profile_entry(all_sites, host, prof)
        label = pent.get("label") or "%s (%s)" % (all_sites[host].get("label") or host, prof)
        try:
            res = read_site(host, all_sites[host], profile=prof, url=pent.get("loginUrl") or "", control=True)
        except Exception as e:                              # noqa: BLE001
            res = {"error": str(e)[:300]}
        state = session_state(res)
        row = {"label": label, "profile": prof, "state": state, "landedOn": str(res.get("url") or "")[:120],
               "neededBy": jobs}
        if state == "unproven":
            row["unproven"] = str(res.get("unproven") or "")[:160]
        if state == "signed-out":
            try:
                note = not_holding_note(host, pent, profile=prof)
            except Exception as e:                          # noqa: BLE001
                note, row["notHoldingError"] = "", str(e)[:200]
            try:
                if note:
                    row["notHolding"], row["task"] = True, note
                else:
                    if groups is None:
                        groups = waiting_groups()
                    work, ours = waiting_on(host, groups, prof)
                    row["waiting"] = [t.get("id") for t in work]
                    try:
                        declined = kevin_declined(host, prof)
                    except Exception as e:                  # noqa: BLE001
                        declined, row["kevinDeclinedError"] = None, str(e)[:200]
                    if ours or work:
                        # A wall on this profile is already a card in Kevin's queue with this profile's button.
                        row["task"] = "already waiting"
                    elif declined:
                        # His "I can't do this" on the last card: not asked again for DECLINED_DAYS.
                        row["kevinDeclined"] = True
                        row["task"] = "not raised: Kevin said on %s he cannot sign in: %s" % (
                            (declined["at"].astimezone(LONDON) if LONDON else declined["at"]).strftime("%d %b").lstrip("0"),
                            declined["why"][:160])
                    else:
                        try:
                            tried = kevin_try_failed(host, pent, profile=prof)
                        except Exception as e:              # noqa: BLE001
                            tried, row["kevinTriedError"] = False, str(e)[:200]
                        if tried:
                            row["kevinTried"], row["task"] = True, "not raised: his own sign-in did not get the robot in"
                        else:
                            fields = profile_card_fields(host, prof, label, when, jobs)
                            why = ("the 06:40 keep-alive found the robot's %s session signed out on its %s profile, "
                                   "and %s uses it" % (label, prof, ", ".join(job_names(jobs))))
                            row["task"] = raise_profile_card(host, prof, fields, why, dry_run)
                            groups.append({"host": host, "profile": prof, "tasks": [
                                {"id": row["task"].get("taskId") or "", "name": fields[F["name"]]}]})
            except Exception as e:                          # noqa: BLE001
                row["task"] = {"error": str(e)[:200]}
        elif state == "unknown":
            row["error"] = res.get("error", "")
        report["sites"][key] = row
    # Whether anything uses each sign-in, recorded for every site whatever its state, so the panel asks only
    # for what is needed and never reads "nobody looked" as "nobody needs it" (review, 1 Dec 2026). A site
    # whose card is filed under its sign-in page's host is needed when that host is. Not recorded at all
    # when the waiting read or the job list could not be read.
    if not needs_error and not needs_problems:
        try:
            if groups is None:
                groups = waiting_groups()
            for key, row in report["sites"].items():
                h, prof = split_need(key)
                doors = {h} if prof else {h, card_host(h, all_sites.get(h) or {}, all_sites)}
                row["needed"] = any(need_key(d, prof) in needs or waiting_on(d, groups, prof)[0] for d in doors)
        except Exception as e:                              # noqa: BLE001
            for row in report["sites"].values():
                row.pop("needed", None)
            report["neededError"] = str(e)[:200]
    lost = mass_loss(before.get("sites"), report["sites"])
    # Read up to a mark of its own, so one event is told once. No mark yet, or an
    # unreadable report: the last day, never nothing.
    upto = datetime.now(timezone.utc)
    since = before.get("storeSeenTo") or (upto - timedelta(days=1)).isoformat()
    events = store_faults(since)
    report["storeSeenTo"] = upto.isoformat()
    # A wipe, mended or not, is always told. A spare that could not be taken is told when it keeps happening:
    # one clash with another program over the file mends itself at the next step.
    faults = [e for e in events if e.get("cmd") != "store-error"]
    errors = [e for e in events if e.get("cmd") == "store-error"]
    faults += errors if len(errors) >= STORE_ERRORS else []
    report["massLoss"], report["storeFaults"] = lost, [
        {k: e.get(k) for k in ("at", "cmd", "profile", "why", "restored", "sites", "gone", "spareAt") if e.get(k) is not None}
        for e in faults[-20:]]
    # A dry run leaves the last real report where it is: the next real run is compared with that one,
    # or a loss a dry run had already seen would be compared with itself and never told.
    if not dry_run:
        os.makedirs(STATE_DIR, exist_ok=True)
        tmp = STATUS + ".tmp"
        with open(tmp, "w") as fh:
            json.dump(report, fh, indent=1)
        os.replace(tmp, STATUS)
    counts = {k: sum(1 for r in report["sites"].values() if r["state"] == k) for k in ("signed-in", "api", "unproven", "signed-out", "bot-check", "unknown")}
    print(json.dumps({"at": report["at"], "counts": counts,
                      "signedOut": [r["label"] for r in report["sites"].values() if r["state"] == "signed-out"],
                      "signInWhenNeeded": [r["label"] for r in report["sites"].values() if r.get("notHolding")],
                      "nothingWaiting": [r["label"] for r in report["sites"].values() if r.get("nothingWaiting")],
                      "neededByJob": [r["label"] for r in report["sites"].values()
                                      if r.get("neededBy") and r["state"] == "signed-out"],
                      "jobNeedsUnchecked": unchecked,
                      "jobNeedsProblems": needs_problems,
                      "notChecked": [r["label"] for r in report["sites"].values()
                                     if isinstance(r.get("task"), dict) and r["task"].get("error")],
                      "unknown": [r["label"] for r in report["sites"].values() if r["state"] == "unknown"]}, indent=1))
    code = 0
    stranded = [str(r["task"]["error"]) for r in report["sites"].values()
                if isinstance(r.get("task"), dict) and r["task"].get("error")
                and re.search(r"\bcard \S+ was created but\b", str(r["task"]["error"]))]
    if stranded:
        # A half-made card, or one with no wall, is in nobody's queue as a sign-in: said loudly, never quietly.
        print("ERROR: " + "; ".join(stranded), file=sys.stderr)
        code = 1
    if needs_error:
        print("ERROR: scripts/job-schedule.json could not be read, so no job's sign-ins were asked for: "
              + needs_error, file=sys.stderr)
        code = 1
    if needs_problems:
        print("ERROR: scripts/job-schedule.json has a job whose sign-ins could not be read, so none of that job's "
              "sign-ins were asked for: " + "; ".join(needs_problems), file=sys.stderr)
        code = 1
    if unchecked:
        print("ERROR: a scheduled job uses a sign-in this run does not check (not a login site with a sign-in "
              "page on the robot's list, or a short-session one): "
              + "; ".join("%s (%s)" % (h, ", ".join(j)) for h, j in unchecked.items()), file=sys.stderr)
        code = 1
    if lost:
        # Said loudly and filed once a day, never a green run over it (1 Dec 2026).
        print("ERROR: MASS SIGN-OUT: %d sign-ins went between two checks: %s" % (len(lost), ", ".join(lost)), file=sys.stderr)
        code = 1
    if faults:
        last = faults[-1]
        print("ERROR: the robot's sign-in store needed mending %d time(s) since the last check; the newest, %s on the %s "
              "profile at %s: %s" % (len(faults), last.get("cmd"), last.get("profile"), str(last.get("at"))[:16],
                                     last.get("why") or "%s sign-in values put back" % last.get("restored")), file=sys.stderr)
        code = 1
    if (lost or faults) and not dry_run:
        try:
            file_finding("Robot sign-ins lost together on %s" % when.strftime("%d %b %Y"),
                         ("Signed out between two checks: %s. " % ", ".join(lost) if lost else "")
                         + ("Store: " + "; ".join("%s %s %s" % (str(e.get("at"))[:16], e.get("cmd"), e.get("profile"))
                                                  for e in faults[-10:]) if faults else ""))
        except Exception as e:                              # noqa: BLE001
            print("ERROR: the loss could not be filed as a finding: %s" % e, file=sys.stderr)
    # An all-unknown run means the browser lane is broken, not that everything is fine.
    if report["sites"] and counts["unknown"] == len(report["sites"]):
        print("ERROR: every site read as unknown — the browser lane failed, nothing was checked", file=sys.stderr)
        code = 1
    return code


# ── Kept warm (16 Oct 2026) ──────────────────────────────────────────────────
WARM_FOR_HOURS = 24          # a site unused this long is left to lapse: never a visit round the clock
WARM_POLL_MINUTES = 30       # the hand-back poll's clock (com.kevinbrittain.handback-poll, :00 and :30)
WARM_MARGIN_MINUTES = 10     # a late poll (the job queue held it) still lands inside the site's limit
WARM_VISIT_TIMEOUT = 240     # seconds: one visit's worst case; a busy profile is skipped before it starts
PROFILE_DIR = os.path.join(os.environ.get("AGENT_BROWSER_PROFILE_ROOT") or os.path.expanduser("~/.config/od/agent-browser"), "default")
HOLD_MAX_SECONDS = 20 * 60   # agent-browser.js HOLD_MAX_MS: an older sign-in hold is debris
# Robot steps that use a site. A `session` check is not use: the warm visit is one, and counting
# it would keep a site warm for ever.
USE_CMDS = ("login", "read", "prepare", "commit", "handover", "handover-open", "handover-dry-run")
# One platform domain hosts unrelated sign-ins, so a step on a sibling there is not use of this
# site: agent-browser.js SIGNIN_SHARED_DOMAINS, plus Acturis, which runs many brokers' portals.
SHARED_DOMAINS = {"google.com", "google.co.uk", "microsoft.com", "live.com", "office.com", "apple.com",
                  "amazon.com", "amazon.co.uk", "facebook.com", "meta.com", "acturis.com"}


def signin_domain(host):
    """The registrable domain, by agent-browser.js signinDomain's rule: go.xero.com -> xero.com."""
    parts = [p for p in str(host or "").lower().split(".") if p]
    if len(parts) >= 3 and len(parts[-1]) == 2 and parts[-2] in ("co", "gov", "org", "ac", "net", "ltd", "plc", "me", "sch", "nhs"):
        return ".".join(parts[-3:])
    return ".".join(parts[-2:])


def event_host(e):
    """The host a ledger line acted on: a sign-in window's host, a check's site, else the step's address.

    A step's `site` is the agent's own words on prepare, commit and handover lines ("axa-via-
    topcashback", "www.topcashback.co.uk" on a Swinton page), so their address comes first (review,
    16 Oct 2026). Free text that is no host at all is no site, never a crash."""
    cmd = e.get("cmd")
    keys = ("host", "forWall") if cmd == "login" else ("site", "url") if cmd in ("session", "refresh") else ("url", "site")
    for k in keys:
        v = str(e.get(k) or "").strip()
        if not v:
            continue
        try:
            h = (urllib.parse.urlsplit(v if "://" in v else "https://" + v).hostname or "").lower()
        except ValueError:
            continue
        if "." in h:
            return h
    return ""


def same_site(host, other):
    """True when a line on OTHER is this site: the host itself, or its registrable domain unless shared."""
    if not other:
        return False
    if other == host:
        return True
    dom = signin_domain(host)
    return dom not in SHARED_DOMAINS and signin_domain(other) == dom


def load_ledger(now, path=None):
    """The browser ledger's lines from the last WARM_FOR_HOURS (and two more), each with `_at`."""
    floor = now - timedelta(hours=WARM_FOR_HOURS + 2)
    out = []
    try:
        with open(path or signin_hold.LEDGER, encoding="utf-8", errors="replace") as fh:
            for line in fh:
                try:
                    rec = json.loads(line)
                except ValueError:
                    continue
                at = signin_hold._at(rec.get("at")) if isinstance(rec, dict) else None
                if at and at >= floor:
                    rec["_at"] = at
                    out.append(rec)
    except FileNotFoundError:
        print("NOTE: no browser ledger yet, so no site is in use", file=sys.stderr)
        return []
    return out


def profile_busy(profile_dir=PROFILE_DIR, now=None):
    """Why the robot profile cannot be visited now ('' when it is free): agent-browser.js's own
    tests, a Chrome holding the profile (waitForProfile) or a live sign-in hold (signinHoldActive).
    Checked before a visit, so a visit never waits on Kevin's window and is never killed part-way."""
    flag = "--user-data-dir=" + profile_dir
    ps = subprocess.run(["ps", "-axww", "-o", "command="], capture_output=True, text=True)
    if any(flag in line.split() for line in (ps.stdout or "").splitlines()):
        return "a robot browser has the profile open"
    try:
        with open(profile_dir + ".signin-hold", encoding="utf-8") as fh:
            hold = json.load(fh)
    except (OSError, ValueError):
        return ""
    at = (hold.get("at") or 0) / 1000 if isinstance(hold, dict) else 0
    if (now or datetime.now().timestamp()) - at > HOLD_MAX_SECONDS:
        return ""
    if hold.get("pid"):                             # a hold with no pid is live, as signinHoldActive reads it
        try:
            os.kill(int(hold["pid"]), 0)
        except (TypeError, ValueError, ProcessLookupError):
            return ""
        except PermissionError:
            pass
    return "a sign-in window holds the profile"


def warm_due(sites, events, now):
    """([hosts to visit now], {host: why not}) for every login site whose entry carries `idleMinutes`.

    Visited when it was used (USE_CMDS) in the last WARM_FOR_HOURS, its newest verdict since the
    last sign-in is not "signed out" (there is nothing to hold), and it has sat unused long enough
    that the NEXT poll could land past its limit. Pure: `events` carry `_at` (load_ledger)."""
    due, why_not = [], {}
    for host, entry in sorted(sites.items()):
        try:
            limit = float(entry.get("idleMinutes") or 0)
        except (TypeError, ValueError):
            limit = 0
        if limit <= 0 or not entry.get("login") or entry.get("shortSession") \
                or not (entry.get("checkUrl") or entry.get("loginUrl")):
            continue
        # A line stamped after `now` (a clock set wrong) is never this site's newest use.
        mine = sorted((e for e in events if e["_at"] <= now and str(e.get("profile") or "default") == "default"
                       and same_site(host, event_host(e))), key=lambda e: e["_at"])
        used = [e["_at"] for e in mine if e.get("cmd") in USE_CMDS]
        if not used or now - used[-1] > timedelta(hours=WARM_FOR_HOURS):
            why_not[host] = "not used in the last %d hours" % WARM_FOR_HOURS
            continue
        signins = [e["_at"] for e in mine if e.get("cmd") == "login"]
        reads = [signin_hold._read(e) for e in mine
                 if e.get("cmd") == "session" and (not signins or e["_at"] > signins[-1])]
        reads = [r for r in reads if r]
        if reads and reads[-1] == "out":
            why_not[host] = "signed out since the last sign-in: nothing to hold"
            continue
        idle = (now - mine[-1]["_at"]).total_seconds() / 60
        if idle < limit - WARM_POLL_MINUTES - WARM_MARGIN_MINUTES:
            why_not[host] = "touched %d minutes ago" % idle
            continue
        due.append(host)
    return due, why_not


def cmd_warm(dry_run=False):
    """Visit every short-session site in use, so its session never sits idle past its limit.
    The `session` check is the visit: it loads the site and writes its verdict to the ledger."""
    now = datetime.now(timezone.utc)
    sites = load_sites()
    due, why_not = warm_due(sites, load_ledger(now), now)
    report = {"at": now.isoformat(), "visited": {}, "notVisited": why_not}
    failed = 0
    for host in due:
        if dry_run:
            report["visited"][host] = "dry run: not opened"
            continue
        busy = profile_busy()
        if busy:
            # A pause, not a fault: the next poll tries again.
            report["stopped"] = busy + "; the next poll tries again"
            break
        try:
            res = read_site(host, sites[host], timeout=WARM_VISIT_TIMEOUT)
        except Exception as e:                              # noqa: BLE001
            res = {"error": str(e)[:300]}
        state = session_state(res)
        report["visited"][host] = state if state != "unknown" else "unknown: " + str(res.get("error") or "no verdict")[:160]
        failed += state == "unknown"
    print(json.dumps(report, indent=1))
    if failed and failed == len(report["visited"]):
        # WARNING, not ERROR: the hand-back poll prints it, and an ERROR line would mark the whole
        # poll failed (run-job.sh) for a visit that only keeps a session warm (review, 16 Oct 2026).
        print("WARNING: no keep-warm visit reached a verdict, so nothing was held this round", file=sys.stderr)
        return 1
    return 0


def selftest():
    cases = [
        # The real `session` results of 15 Sep 2026: Spotify's door after its
        # walk (signed in), EDF's password form (signed out), a walk that
        # could not run, and a result with no verdict at all.
        ({"site": "creators.spotify.com", "signedIn": True, "url": "https://creators.spotify.com/home/show/6hL5", "passwordFields": 0,
          "walked": [{"label": "Continue with Spotify", "found": True}]}, "signed-in"),
        ({"site": "www.edfenergy.com", "signedIn": False, "url": "https://www.edfenergy.com/myaccount/login", "passwordFields": 1}, "signed-out"),
        ({"site": "dash.cloudflare.com", "signedIn": False, "botCheck": True, "url": "https://dash.cloudflare.com/", "passwordFields": 0}, "bot-check"),
        ({"site": "app.pingen.com", "signedIn": True, "url": "https://app.pingen.com/organisation/x/dashboard", "passwordFields": 0}, "signed-in"),
        ({"error": "timeout"}, "unknown"),
        ({"url": "https://app.pingen.com/login", "passwordFields": 0, "text": "Log in"}, "unknown"),
        ({}, "unknown"),
        # Amazon's own refresh could not run (2 Oct 2026): unknown, not a lapsed login.
        ({"site": "www.amazon.co.uk", "signedIn": False, "url": "https://www.amazon.co.uk/ap/signin", "selfRefresh": "not run: the profile is in use"}, "unknown"),
        ({"site": "www.amazon.co.uk", "signedIn": False, "url": "https://www.amazon.co.uk/ap/signin", "selfRefresh": "ran, still signed out"}, "signed-out"),
    ]
    bad = [(c, want, session_state(c)) for c, want in cases if session_state(c) != want]
    sites = {"a": {"login": True, "loginUrl": "https://a/", "shortSession": True},
             "b": {"login": True, "loginUrl": "https://b/"}, "c": {"login": True}, "d": {"login": False, "loginUrl": "x"}}
    if list(keepalive_sites(sites)) != ["b"]:
        bad.append(("keepalive_sites", ["b"], list(keepalive_sites(sites))))
    # The API route (recmhJvRbtFWBqKHn): only a pass with ok true skips the console; anything else visits it.
    class _R:
        def __init__(self, code, out, err=""):
            self.returncode, self.stdout, self.stderr = code, out, err
    def _boom(*a, **k):
        raise OSError("no python")
    for name, run, want in (
            ("api pass", lambda *a, **k: _R(0, '{"ok": true, "why": "3 users, 3 licences"}'), (True, "3 users, 3 licences")),
            ("api empty", lambda *a, **k: _R(1, '{"ok": false, "why": "no users came back"}'), (False, "no users came back")),
            ("api exit 0 without ok", lambda *a, **k: _R(0, "not json"), (False, "exit 0")),
            ("api cannot run", _boom, (False, "api reader could not run: no python"))):
        if api_route("admin.google.com", run) != want:
            bad.append((name, want, api_route("admin.google.com", run)))
    if api_route("www.edfenergy.com", lambda *a, **k: _R(0, '{"ok": true}')) != (False, ""):
        bad.append(("api route only for listed sites", (False, ""), "ran"))
    f = signin_task_fields("app.pingen.com", {"label": "Pingen (letters)", "loginUrl": "https://app.pingen.com/"},
                           datetime(2026, 9, 4, 6, 40))
    if not f[F["agentOutput"]].startswith("SIGN-IN NEEDED: Pingen (letters) (https://app.pingen.com/)"):
        bad.append(("task output line", "SIGN-IN NEEDED first", f[F["agentOutput"]][:60]))
    # The card names the work it unblocks, and this file knows its own cards by that name (7 Oct 2026).
    w = signin_task_fields("app.pingen.com", {"label": "Pingen (letters)", "loginUrl": "https://app.pingen.com/"},
                           datetime(2026, 9, 4, 6, 40), [{"id": "recA", "name": "Post the letter to the council"}])
    if "1 task waits on it: Post the letter to the council." not in w[F["agentOutput"]]:
        bad.append(("card names the waiting task", "1 task waits on it: ...", w[F["agentOutput"]][:200]))
    if not KEEPALIVE_NAME_RE.match(f[F["name"]]):
        bad.append(("own card known by its name", f[F["name"]], KEEPALIVE_NAME_RE.pattern))
    groups = [{"host": "app.pingen.com", "tasks": [{"id": "recA", "name": "Post the letter to the council"},
                                                   {"id": "recK", "name": f[F["name"]]}]},
              {"host": "www.edfenergy.com", "tasks": [{"id": "recE", "name": "Read the EDF bill"}]}]
    work, ours = waiting_on("app.pingen.com", groups)
    if [t["id"] for t in work] != ["recA"] or [t["id"] for t in ours] != ["recK"]:
        bad.append(("work and our own cards split", (["recA"], ["recK"]), ([t["id"] for t in work], [t["id"] for t in ours])))
    if waiting_on("www.amazon.co.uk", groups) != ([], []):
        bad.append(("nothing waiting on a site with no group", ([], []), waiting_on("www.amazon.co.uk", groups)))
    if f[F["deferredUntil"]] != "2026-09-04" or "KEEPALIVE CHECK:" not in f[F["notes"]]:
        bad.append(("task parking (06:40 run -> today's 08:00)", "2026-09-04 + KEEPALIVE CHECK", (f[F["deferredUntil"]], f[F["notes"]][:40])))
    late = signin_task_fields("app.pingen.com", {"label": "Pingen (letters)", "loginUrl": "https://app.pingen.com/"},
                              datetime(2026, 9, 4, 15, 50))
    if late[F["deferredUntil"]] != "2026-09-05":
        bad.append(("task parking (afternoon run -> tomorrow's 08:00)", "2026-09-05", late[F["deferredUntil"]]))
    # EDF's real ledger lines, 30 Sep to 2 Oct 2026: signed out the morning after each sign-in.
    edf = {"loginUrl": "https://www.edfenergy.com/myaccount/login"}
    lines = [{"at": "2026-09-30T08:24:12Z", "cmd": "login", "host": "www.edfenergy.com", "profile": "default"},
             {"at": "2026-10-01T05:40:30Z", "cmd": "session", "site": "www.edfenergy.com", "signedIn": False, "signinPage": True, "profile": "default"},
             {"at": "2026-10-01T08:48:10Z", "cmd": "login", "host": "www.edfenergy.com", "profile": "default"},
             {"at": "2026-10-02T05:40:30Z", "cmd": "session", "site": "www.edfenergy.com", "signedIn": False, "signinPage": True, "profile": "default"}]
    if not_holding_note("www.edfenergy.com", edf, lines) != "not raised: signed out again after the sign-ins of 30 Sep and 1 Oct":
        bad.append(("two sign-ins that did not hold", "no task, with the reason", not_holding_note("www.edfenergy.com", edf, lines)))
    if not_holding_note("www.edfenergy.com", edf, lines[2:]) != "":
        bad.append(("one sign-in that did not hold", "a task as before", not_holding_note("www.edfenergy.com", edf, lines[2:])))
    # A scheduled job's sign-ins (18 Nov 2026): read from its job-schedule.json entry, a job switched
    # off uses nothing, a malformed list raises rather than reading as "nothing needed".
    import tempfile
    with tempfile.TemporaryDirectory() as tmp:
        sched = os.path.join(tmp, "job-schedule.json")
        with open(sched, "w") as fh:
            json.dump({"_comment": "not a job", "publisher": {"cron": "15 7-20 * * *", "signins": [
                           "Studio.YouTube.com", "www.facebook.com", {"host": "Creators.Spotify.com", "profile": "spotify"}]},
                       "sharer": {"cron": "0 9 * * *", "signins": ["www.facebook.com"]},
                       "retired": {"cron": "0 9 * * *", "enabled": False, "signins": ["app.pingen.com"]},
                       "none": {"cron": "0 9 * * *", "signins": []},
                       "plain": {"cron": "0 9 * * *", "needs": ["network"]}}, fh)
        want = ({"studio.youtube.com": ["publisher"], "www.facebook.com": ["publisher", "sharer"],
                 "creators.spotify.com (spotify)": ["publisher"]}, [])
        if job_signins(sched) != want:
            bad.append(("job sign-ins from the schedule", want, job_signins(sched)))
        # One malformed list is that job's problem alone: the other job's sign-ins still count. A profile
        # that is not a plain folder name is malformed too.
        with open(sched, "w") as fh:
            json.dump({"publisher": {"signins": "studio.youtube.com"}, "sharer": {"signins": ["www.facebook.com"]},
                       "uploader": {"signins": [{"host": "creators.spotify.com", "profile": "../spotify"}]}}, fh)
        got = job_signins(sched)
        if got[0] != {"www.facebook.com": ["sharer"]} or [p.split(":")[0] for p in got[1]] != ["publisher", "uploader"]:
            bad.append(("a malformed signins list", "named, the rest read", got))
    if (split_need(need_key("creators.spotify.com", "spotify")), split_need(need_key("studio.youtube.com", "default"))) \
            != (("creators.spotify.com", "spotify"), ("studio.youtube.com", "")):
        bad.append(("need keys round trip", "host and profile back", need_key("creators.spotify.com", "spotify")))
    prof_sites = {"creators.spotify.com": {"login": True, "loginUrl": "https://creators.spotify.com/pod/login",
                                           "profiles": [{"profile": "spotify", "loginUrl": "https://creators.spotify.com/pod/login"},
                                                        {"profile": "elsewhere", "loginUrl": "https://example.com/login"}]}}
    if (profile_entry(prof_sites, "creators.spotify.com", "spotify") or {}).get("profile") != "spotify" \
            or profile_entry(prof_sites, "creators.spotify.com", "elsewhere") is not None \
            or profile_entry(prof_sites, "creators.spotify.com", "missing") is not None:
        bad.append(("a profile's entry, only on its own site", "spotify only", prof_sites))
    # The publisher's own declaration, read off the file as written (parking the job must not break this).
    with open(SCHEDULE, encoding="utf-8") as fh:
        declared = (json.load(fh).get("content-engine-publish") or {}).get("signins") or []
    if "studio.youtube.com" not in declared:
        bad.append(("the publisher's Studio sign-in is declared", "studio.youtube.com", declared))
    # A site whose sign-in page is another login site's host has its card filed under that host.
    door_sites = {"go.xero.com": {"login": True, "loginUrl": "https://login.xero.com/identity/user/login"},
                  "login.xero.com": {"login": True, "loginUrl": "https://login.xero.com/identity/user/login"}}
    if (card_host("go.xero.com", door_sites["go.xero.com"], door_sites), card_host("studio.youtube.com", {"loginUrl": "https://studio.youtube.com/"}, {})) \
            != ("login.xero.com", "studio.youtube.com"):
        bad.append(("card host", ("login.xero.com", "studio.youtube.com"), card_host("go.xero.com", door_sites["go.xero.com"], door_sites)))
    yt = {"label": "YouTube Studio", "loginUrl": "https://studio.youtube.com/"}
    plain = job_names(["content-engine-publish"])[0]
    if plain == "content-engine-publish":
        bad.append(("the job's plain name from the estate's job list", "a name", plain))
    j = signin_task_fields("studio.youtube.com", yt, datetime(2026, 10, 17, 6, 40), [], ["content-engine-publish"])
    if f"has lapsed (daily session check, 17 Oct 2026 06:40), and a scheduled job uses it ({plain})." \
            not in j[F["agentOutput"]] or "0 tasks" in j[F["agentOutput"]] or not KEEPALIVE_NAME_RE.match(j[F["name"]]):
        bad.append(("card names the job, not 0 tasks", "a scheduled job uses it (...)", j[F["agentOutput"]][:220]))
    both = signin_task_fields("studio.youtube.com", yt, datetime(2026, 10, 17, 6, 40), [{"id": "recA", "name": "Check the adverts"}],
                              ["content-engine-publish"])
    if f"1 task waits on it: Check the adverts, and a scheduled job uses it ({plain})." not in both[F["agentOutput"]]:
        bad.append(("card names the task and the job", "1 task waits on it: ..., and a scheduled job ...", both[F["agentOutput"]][:220]))
    if bad:
        for b in bad:
            print("FAIL", b, file=sys.stderr)
        return 1
    print(f"selftest OK ({len(cases) + 19} checks)")
    return 0


if __name__ == "__main__":
    a = sys.argv[1:]
    if not a or a[0] not in ("run", "warm", "selftest"):
        sys.exit("usage: session-keepalive.py run [--dry-run] | warm [--dry-run] | selftest")
    if a[0] == "selftest":
        sys.exit(selftest())
    sys.exit((cmd_warm if a[0] == "warm" else cmd_run)(dry_run="--dry-run" in a))
