#!/usr/bin/env python3
"""claude-login-watch.py: keep the phone's agent chats signed in.

WHY (22 Dec 2026)
-----------------
Kevin's phone reaches his agent chats through the "doors": launchd jobs that run
`claude remote-control` on this Mac (com.kevinbrittain.agent-door-*, one per agent
chat, and com.kevinbrittain.remote-control-server, Mini HQ). They use the CLI's own
claude.ai sign-in. The robots' long-life key cannot stand in: Remote Control refuses
it as inference-only (tested 30 Sep 2026).

That sign-in has a fixed end date, stored with it in the keychain entry
"Claude Code-credentials" as claudeAiOauth.refreshTokenExpiresAt. It ran out at
03:23 UTC on 20 Dec 2026. At 06:31 every door's link died with "401 ... Remote
Control is only available with claude.ai subscriptions", yet every door process
kept running and printing "Ready", so launchd and the estate saw nothing wrong.
Kevin found out from his phone on 21 Dec. The same lapse hit on 18 Nov 2026 and
Mini HQ was down two days before anyone noticed.

No watch can move the date. Only Kevin's own sign-in renews it (`claude auth login`
and one click on Authorize; the 22 Dec sign-in runs 28 days). So this watch makes
the date known and the break loud:

  DUE      the end date is within WARN_DAYS: one reminder on Kevin's phone
           (mac-nudge.py, key claude-login) to renew it at the Mac.
  BROKEN   the sign-in is gone or past its end date, the CLI says it is signed
           out, or a door says "signed out" again after this watch restarted it:
           a fresh reminder (key claude-login-down, so it pings even while the
           DUE one is open), and the run exits 1.
THE DESKTOP APP'S OWN SIGN-IN IS A SECOND, SEPARATE SIGN-IN (27 Dec 2026)
------------------------------------------------------------------------
Everything above is the CLI's sign-in, which the phone doors use. The Claude
desktop app holds its own, and that is what every scheduled task runs on
(daily-ops, the build slots). It died at 09:05 on 26 Dec 2026 and nothing said
so: the app kept running, mac-guard read HEALTHY, and every scheduled task was
skipped for four days. Kevin found out himself.

The app writes the break into its own log, ~/Library/Logs/Claude/main.log (and
main1.log, the previous file after rotation):

  [CCDScheduledTasks] Skipping a dispatch: sign_in_required (active=0, limit=0)
  OAuthError (session_stale_relogin detail=GET /authorize reports this sign-in as too old)

and it writes proof of a task actually running as
"[CCDScheduledTasks] Confirmed task run for: <task>". So the rule is: a skip or
stale line NEWER than the last confirmed run means the app sign-in is down. A
later confirmed run clears it. That is its own reminder key
(claude-app-signin-down) because it is a different sign-in with a different
remedy: open the Claude app on the Mac mini and sign in there, not `claude auth
login` at the CLI.

  UNKNOWN  the sign-in cannot be read, or carries no end date: exit 1 and no
           reminder. An unreadable door log only turns the run red; the reminders
           follow the sign-in alone, so it never blocks the 7-day warning. The check is blind, which is a fault for the fixer, not a
           step for Kevin.
  HEALTHY  the reminder is ticked off.

So that Kevin's one click is the whole fix, it restarts door jobs in exactly two
cases, and nothing else ever:
  - a new sign-in (the end date moved on by more than RENEWED_MIN_DAYS): every
    door once, so each carries the new sign-in;
  - a door that logged "signed out" since it last started, once the sign-in is
    valid again: that door, once per sign-in. A bare 401 on one chat is not
    "signed out" (see DROPPED). A door not loaded in launchd is left alone.

It never prints a token, only whether one is present.

Usage:
  claude-login-watch.py            # check, remind, restart where needed
  claude-login-watch.py --dry-run  # report only: no reminder, no restart, no state write
Exit 0: healthy or due. Exit 1: broken, unknown, or a step failed.
"""
import datetime as dt
import glob
import json
import os
import plistlib
import pwd
import re
import shutil
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
WARN_DAYS = 7
# A refresh can rewrite the entry. Only a move this large is a new sign-in.
RENEWED_MIN_DAYS = 2
KEYCHAIN_SERVICE = "Claude Code-credentials"
NUDGE_DUE = "claude-login"        # renew before the date
NUDGE_DOWN = "claude-login-down"  # the doors are down now: a fresh ping, not the old reminder
# The desktop app's own sign-in, which every scheduled task runs on. Its own key, because
# its remedy is a different one: sign in inside the app, not `claude auth login`.
NUDGE_APP = "claude-app-signin-down"
APP_REMEDY = ("Open the Claude app on the Mac mini and sign in again; "
              "scheduled tasks are skipped until you do.")
TAIL_BYTES = 2 * 1024 * 1024
DOOR_LABEL = re.compile(r"^com\.kevinbrittain\.(agent-door-[a-z0-9-]+|remote-control-server)$")
# Each door's wrapper echoes this before every start (make-door.py, the Mini HQ plist).
START_LINE = re.compile(r"^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} starting ")
# A door's own words for "no sign-in" (the 18 Nov, 5 Dec and 20 Dec 2026 logs).
SIGNED_OUT = re.compile(
    r"only available with claude\.ai subscriptions"
    r"|must be logged in"
    r"|requires a full-scope login",
    re.I,
)
# NOT a sign-out on its own: a working door logs this when one chat drops after a
# long reconnect (21 Nov 2026, inbox-triage and property-room, sign-in valid, door
# Ready again at once). It is counted and shown, never acted on. On 20 Dec it was
# all most doors said, and the sign-in check itself caught that day.
DROPPED = re.compile(r"transport closed permanently \(code 401\)", re.I)
# ─── The desktop app's scheduled-task log (27 Dec 2026) ───────────────
# Its files, newest last, so the lines read in time order across a rotation.
APP_LOGS = ("main1.log", "main.log")
APP_LOG_DIR = os.path.join("Library", "Logs", "Claude")
# Every line the app stamps, as "YYYY-MM-DD HH:MM:SS ...".
APP_STAMP = re.compile(r"^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}) ")
# The app refusing to start a scheduled task because it has no sign-in, in its
# own words (main1.log, 26 to 29 Dec 2026).
APP_DOWN = re.compile(
    r"\[CCDScheduledTasks\] Skipping a dispatch: sign_in_required"
    r"|run\(s\) wait for a sign-in"
    r"|session_stale_relogin",
    re.I,
)
# Proof a scheduled task actually ran. The app's own "Spawning new session" is
# only an attempt; this line is the run. A later one clears the fault.
APP_OK = re.compile(r"\[CCDScheduledTasks\] Confirmed task run for", re.I)
ANSI = re.compile(r"\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-9;?]*[A-Za-z]")
REMEDY = ("At the Mac mini, tell Claude: renew the Mac's Claude sign-in. "
          "Then click Authorize when the browser asks.")


def say(text):
    print(text)


def state_path():
    return os.environ.get("CLAUDE_LOGIN_WATCH_STATE") or os.path.expanduser(
        "~/knowledge-os/logs/claude-login-watch-state.json")


def now_utc():
    # Tests set this, so no test depends on today's date.
    fixed = os.environ.get("CLAUDE_LOGIN_WATCH_NOW")
    if fixed:
        return dt.datetime.fromisoformat(fixed).astimezone(dt.timezone.utc)
    return dt.datetime.now(dt.timezone.utc)


def shown(when):
    """Kevin's clock, in words: 'Tue 19 Jan at 10:07'."""
    local = when.astimezone()
    return "%s %d %s at %s" % (local.strftime("%a"), local.day, local.strftime("%b"), local.strftime("%H:%M"))


def read_credential():
    """(the claudeAiOauth dict, '') or (None, why it could not be read). {} = none stored."""
    fixture = os.environ.get("CLAUDE_LOGIN_WATCH_CREDENTIAL")
    if fixture:
        try:
            with open(fixture) as fh:
                raw = fh.read()
        except OSError as exc:
            return None, "cannot read the sign-in (%s)" % exc.strerror
    else:
        account = pwd.getpwuid(os.getuid()).pw_name
        try:
            res = subprocess.run(
                ["/usr/bin/security", "find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", account, "-w"],
                capture_output=True, text=True, timeout=20, stdin=subprocess.DEVNULL)
        except (OSError, subprocess.TimeoutExpired) as exc:
            return None, "the keychain did not answer (%s)" % type(exc).__name__
        if res.returncode != 0:
            return None, "no keychain entry '%s' for %s (exit %d)" % (KEYCHAIN_SERVICE, account, res.returncode)
        raw = res.stdout
    try:
        data = json.loads(raw)
    except ValueError:
        return None, "the keychain entry is not JSON"
    oauth = data.get("claudeAiOauth") if isinstance(data, dict) else None
    return (oauth if isinstance(oauth, dict) else {}), ""


def cli_signed_in():
    """What the CLI itself says: True, False, or None when it cannot be asked.

    The robots' key and any API key are taken out first: either would read as
    'signed in' while the doors, which unset them, have nothing."""
    fixture = os.environ.get("CLAUDE_LOGIN_WATCH_AUTH_STATUS")
    if fixture is not None:
        raw = fixture
    else:
        env = {k: v for k, v in os.environ.items()
               if k not in ("CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY")}
        claude = shutil.which("claude", path=os.path.expanduser("~/.local/bin") + ":" + env.get("PATH", ""))
        if not claude:
            return None
        try:
            res = subprocess.run([claude, "auth", "status"], capture_output=True, text=True,
                                 timeout=60, env=env, stdin=subprocess.DEVNULL)
        except (OSError, subprocess.TimeoutExpired):
            return None
        raw = res.stdout
    try:
        status = json.loads(raw)
    except ValueError:
        return None
    if not isinstance(status, dict) or "loggedIn" not in status:
        return None
    return bool(status.get("loggedIn")) and status.get("authMethod") == "claude.ai"


def judge_login(oauth, now, cli):
    """('valid' | 'gone' | 'unknown', end or None, words)."""
    end_ms = oauth.get("refreshTokenExpiresAt")
    end = None
    if isinstance(end_ms, (int, float)) and not isinstance(end_ms, bool) and end_ms > 0:
        try:
            end = dt.datetime.fromtimestamp(end_ms / 1000, dt.timezone.utc)
        except (OverflowError, OSError, ValueError):
            end = None  # a date no clock can hold is no date: UNKNOWN below
    if not oauth.get("refreshToken"):
        return "gone", end, "no claude.ai sign-in is stored on this Mac"
    if end is not None and end <= now:
        return "gone", end, "the sign-in ran out %s" % shown(end)
    if cli is False:
        return "gone", end, "the keychain holds a sign-in but the CLI says it is signed out"
    if end is None:
        return "unknown", None, "signed in, but the sign-in carries no end date, so no early warning is possible"
    if cli is None:
        return "unknown", end, "the keychain says signed in until %s, but the CLI could not be asked" % shown(end)
    return "valid", end, "signed in until %s" % shown(end)


def doors():
    """Every door job, from its launchd file: label and log."""
    found = []
    agents = os.path.join(os.path.expanduser("~"), "Library", "LaunchAgents")
    for path in sorted(glob.glob(os.path.join(agents, "com.kevinbrittain.*.plist"))):
        try:
            with open(path, "rb") as fh:
                data = plistlib.load(fh)
        except Exception:
            continue  # mac-nudge.py reports broken launchd files; this watch only reads doors
        label = data.get("Label", "") if isinstance(data, dict) else ""
        if DOOR_LABEL.match(label):
            found.append({"label": label, "log": data.get("StandardOutPath", "")})
    return found


def failure_since_start(log):
    """Since the door's last start: (last sign-out line or '', dropped-chat count); None if unreadable."""
    if not log:
        return None
    try:
        with open(log, "rb") as fh:
            fh.seek(0, 2)
            fh.seek(max(0, fh.tell() - TAIL_BYTES))
            raw = fh.read()
    except OSError:
        return None
    lines = [ANSI.sub("", l).strip() for l in raw.decode("utf-8", "replace").replace("\r", "\n").split("\n")]
    starts = [i for i, l in enumerate(lines) if START_LINE.match(l)]
    after = lines[starts[-1] + 1:] if starts else lines
    hits = [l for l in after if SIGNED_OUT.search(l)]
    return (hits[-1][:160] if hits else ""), sum(1 for l in after if DROPPED.search(l))


def app_signin():
    """The DESKTOP app's sign-in, from its own log.

    ('down', the line) when the app last refused a scheduled task for want of a
    sign-in and nothing has run since; ('ok', the last confirmed run) when a run
    is the newest word; ('absent', why) when there is no log to read, which is
    every machine but the Mac mini and every test fixture — absent is not a
    fault, because this watch also runs where the app is not installed.
    """
    folder = os.environ.get("CLAUDE_LOGIN_WATCH_APP_LOGS") or os.path.join(
        os.path.expanduser("~"), APP_LOG_DIR)
    down = ok = None
    read_any = False
    for name in APP_LOGS:
        path = os.path.join(folder, name)
        try:
            with open(path, "rb") as fh:
                fh.seek(0, 2)
                fh.seek(max(0, fh.tell() - TAIL_BYTES))
                raw = fh.read()
        except OSError:
            continue
        read_any = True
        for line in raw.decode("utf-8", "replace").replace("\r", "\n").split("\n"):
            line = ANSI.sub("", line).strip()
            stamp = APP_STAMP.match(line)
            if not stamp:
                continue  # a continuation line carries no time, so it cannot be ordered
            when = stamp.group(1)
            if APP_OK.search(line):
                ok = when if ok is None or when > ok else ok
            elif APP_DOWN.search(line):
                down = (when, line[:200]) if down is None or when > down[0] else down
    if not read_any:
        return "absent", "no desktop app log in %s" % folder
    if down and (ok is None or down[0] > ok):
        return "down", "%s — %s" % (down[0], down[1])
    if ok:
        return "ok", "a scheduled task last ran %s" % ok
    return "absent", "the desktop app log says nothing about scheduled tasks"


def load_state():
    try:
        with open(state_path()) as fh:
            data = json.load(fh)
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def save_state(state):
    """Temp file and rename, so a reader never sees half a file."""
    path = state_path()
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w") as fh:
        json.dump(state, fh, indent=1)
    os.replace(tmp, path)


def run_tool(env_name, default_cmd, args):
    """Run the reminder or the launchctl step. Tests point env_name at a stub."""
    cmd = [os.environ[env_name]] if os.environ.get(env_name) else default_cmd
    try:
        res = subprocess.run(cmd + args, capture_output=True, text=True, timeout=120, stdin=subprocess.DEVNULL)
    except (OSError, subprocess.TimeoutExpired) as exc:
        return False, type(exc).__name__
    return res.returncode == 0, (res.stdout + res.stderr).strip()


def loaded(label):
    """A door file left in LaunchAgents but not loaded is not ours to start."""
    ok, _ = run_tool("CLAUDE_LOGIN_WATCH_LAUNCHCTL", ["/bin/launchctl"],
                     ["print", "gui/%d/%s" % (os.getuid(), label)])
    return ok


def restart(label):
    return run_tool("CLAUDE_LOGIN_WATCH_LAUNCHCTL", ["/bin/launchctl"],
                    ["kickstart", "-k", "gui/%d/%s" % (os.getuid(), label)])


def nudge(*args):
    return run_tool("CLAUDE_LOGIN_WATCH_NUDGE", [sys.executable, os.path.join(HERE, "mac-nudge.py")], list(args))


def parse(iso):
    try:
        return dt.datetime.fromisoformat(iso)
    except (TypeError, ValueError):
        return None


def renewed(old_iso, end):
    old = parse(old_iso)
    return old is not None and (end - old) > dt.timedelta(days=RENEWED_MIN_DAYS)


def same_signin(iso, end):
    """A refresh may nudge the stored date; only a move past RENEWED_MIN_DAYS is a new sign-in."""
    old = parse(iso)
    return old is not None and abs(end - old) <= dt.timedelta(days=RENEWED_MIN_DAYS)


def main(argv):
    dry = "--dry-run" in argv
    now = now_utc()
    oauth, problem = read_credential()
    cli = cli_signed_in()
    if oauth is None:
        login, end, words = "unknown", None, problem
    else:
        login, end, words = judge_login(oauth, now, cli)
    say("  LOGIN       %s" % words)

    state = load_state()
    restarted = state.get("restarted") if isinstance(state.get("restarted"), dict) else {}
    end_key = end.isoformat() if end else ""
    red = False
    still_down, unreadable, plan, failed = [], [], [], []
    signed_out = dropped = 0
    door_list = doors()
    if not door_list:
        say("  DOORS       none found in ~/Library/LaunchAgents")

    new_signin = login == "valid" and bool(state.get("end")) and renewed(state["end"], end)
    for door in door_list:
        seen = failure_since_start(door["log"])
        name = door["label"].replace("com.kevinbrittain.", "")
        if seen is None:
            say("  DOOR        %s: log unreadable (%s)" % (name, door["log"] or "no log set"))
            unreadable.append(name)
            continue
        line, drops = seen
        dropped += drops
        if line:
            signed_out += 1
            say("  DOOR        %s: signed out since its last start: %s" % (name, line))
        if login != "valid":
            if line:
                still_down.append(name)
            continue
        if not (new_signin or line):
            continue
        if not dry and not loaded(door["label"]):
            # Not ours to start, and not "down": it is out of both the plan and still_down.
            say("  RESTART     %s: not loaded in launchd, left alone" % name)
            continue
        if new_signin:
            plan.append((door, "new sign-in"))
        elif not same_signin(restarted.get(door["label"]), end):
            plan.append((door, "sign-in is back"))
        else:
            still_down.append(name)  # restarted once for this sign-in, and signed out again
    if door_list:
        say("  DOORS       %d read, %d signed out since their last start, %d dropped chat(s) (a 401 on one chat, not acted on)"
            % (len(door_list), signed_out, dropped))

    # Save first: a state file that cannot be written must never make every hour a "new sign-in".
    if plan and not dry:
        for door, _ in plan:
            restarted[door["label"]] = end_key
        try:
            save_state({"end": end_key, "restarted": restarted, "checked": now.isoformat()})
        except OSError as exc:
            say("  RESTART     none: the state file cannot be written (%s)" % exc.strerror)
            plan, red = [], True
    for door, why in plan:
        name = door["label"].replace("com.kevinbrittain.", "")
        if dry:
            say("  RESTART     %s (%s): dry run, not restarted" % (name, why))
            continue
        ok, out = restart(door["label"])
        say("  RESTART     %s (%s): %s" % (name, why, "done" if ok else "FAILED " + out))
        if not ok:
            failed.append(name)

    # The desktop app's own sign-in: a second, separate sign-in (27 Dec 2026).
    app, app_words = app_signin()
    say("  APP         %s" % app_words)

    # The CLI sign-in decides the doors' verdict; the app sign-in only ever makes
    # it BROKEN, so a healthy CLI can never hide a dead app (26 Dec 2026).
    doors_down = login == "gone" or bool(still_down)
    if doors_down or app == "down":
        verdict = "BROKEN"
    elif login == "unknown":
        verdict = "UNKNOWN"
    elif end - now <= dt.timedelta(days=WARN_DAYS):
        verdict = "DUE"
    else:
        verdict = "HEALTHY"

    steps = []
    if doors_down:
        cause = words if login == "gone" else "these doors are signed out: %s" % ", ".join(still_down)
        steps = [("clear", NUDGE_DUE), ("raise", NUDGE_DOWN, "Your phone's agent chats are down: %s. %s" % (cause, REMEDY))]
    elif verdict == "DUE":
        steps = [("clear", NUDGE_DOWN), ("raise", NUDGE_DUE, "It runs out %s. When it does, your phone's agent chats stop. %s" % (shown(end), REMEDY))]
    elif login == "valid":
        steps = [("clear", NUDGE_DUE), ("clear", NUDGE_DOWN)]
    # Its own key and its own remedy, raised or cleared whatever the doors say.
    if app == "down":
        steps.append(("raise", NUDGE_APP, "Your scheduled tasks are not running: %s. %s" % (app_words, APP_REMEDY)))
    elif app == "ok":
        steps.append(("clear", NUDGE_APP))
    if dry:
        say("  NUDGE       dry run, no reminder raised or cleared")
    else:
        for step in steps:
            ok, out = nudge(*step)
            if out:
                say("  NUDGE       %s: %s" % (step[1], out))
            red = red or not ok

    if not dry and login == "valid":
        try:
            save_state({"end": end_key, "restarted": restarted, "checked": now.isoformat()})
        except OSError as exc:
            say("  STATE       cannot be written (%s)" % exc.strerror)
            red = True

    tail = {"HEALTHY": "signed in until %s" % (shown(end) if end else "?"),
            "DUE": "renew before %s" % (shown(end) if end else "?"),
            "BROKEN": ("the phone doors are down until Kevin signs the Mac's Claude back in"
                       if doors_down else
                       "the phone doors are fine, but the desktop app is signed out and every scheduled task is skipped"),
            "UNKNOWN": "cannot tell, the check is blind: %s" % words}[verdict]
    # The reminders follow the sign-in alone; an unreadable door log only turns the run red.
    if app == "down" and doors_down:
        tail += "; the desktop app is signed out too, so every scheduled task is skipped"
    if unreadable:
        tail += "; door log unreadable: %s" % ", ".join(unreadable)
    if failed:
        tail += "; restart FAILED for %s" % ", ".join(failed)
    say("claude-login: %s, %s" % (verdict, tail))
    return 1 if red or failed or unreadable or verdict in ("BROKEN", "UNKNOWN") else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
