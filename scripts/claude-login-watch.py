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
           out, or a door's link died again after this watch restarted it: the
           same reminder, and the run exits 1.
  UNKNOWN  the sign-in cannot be read, or carries no end date: exit 1 and no
           reminder. The check is blind, which is a fault for the fixer, not a
           step for Kevin.
  HEALTHY  the reminder is ticked off.

So that Kevin's one click is the whole fix, it restarts door jobs in exactly two
cases, and nothing else ever:
  - a new sign-in (the end date moved on by more than RENEWED_MIN_DAYS): every
    door once, so each carries the new sign-in;
  - a door whose link died on a sign-in error since it last started, once the
    sign-in is valid again: that door, once per sign-in.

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
NUDGE_KEY = "claude-login"
TAIL_BYTES = 2 * 1024 * 1024
DOOR_LABEL = re.compile(r"^com\.kevinbrittain\.(agent-door-[a-z0-9-]+|remote-control-server)$")
# Each door's wrapper echoes this before every start (make-door.py, the Mini HQ plist).
START_LINE = re.compile(r"^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} starting ")
# Every way a door has said "no sign-in" (the 18 Nov, 5 Dec and 20 Dec 2026 logs).
SIGNIN_FAIL = re.compile(
    r"transport closed permanently \(code 401\)"
    r"|only available with claude\.ai subscriptions"
    r"|must be logged in"
    r"|requires a full-scope login",
    re.I,
)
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
        end = dt.datetime.fromtimestamp(end_ms / 1000, dt.timezone.utc)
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
    """The last sign-in failure after the door's last start: the line, '' for none, None if unreadable."""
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
    hits = [l for l in after if SIGNIN_FAIL.search(l)]
    return hits[-1][:160] if hits else ""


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


def restart(label):
    return run_tool("CLAUDE_LOGIN_WATCH_LAUNCHCTL", ["/bin/launchctl"],
                    ["kickstart", "-k", "gui/%d/%s" % (os.getuid(), label)])


def nudge(*args):
    return run_tool("CLAUDE_LOGIN_WATCH_NUDGE", [sys.executable, os.path.join(HERE, "mac-nudge.py")], list(args))


def renewed(old_iso, end):
    try:
        old = dt.datetime.fromisoformat(old_iso)
    except (TypeError, ValueError):
        return False
    return (end - old) > dt.timedelta(days=RENEWED_MIN_DAYS)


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
    still_down = []
    door_list = doors()
    if not door_list:
        say("  DOORS       none found in ~/Library/LaunchAgents")

    dead = 0
    new_signin = login == "valid" and bool(state.get("end")) and renewed(state["end"], end)
    for door in door_list:
        hit = failure_since_start(door["log"])
        name = door["label"].replace("com.kevinbrittain.", "")
        if hit is None:
            say("  DOOR        %s: log unreadable (%s)" % (name, door["log"] or "no log set"))
            red = True
            continue
        if hit:
            dead += 1
            say("  DOOR        %s: link died since its last start: %s" % (name, hit))
        if login != "valid":
            if hit:
                still_down.append(name)
            continue
        why = ""
        if new_signin:
            why = "new sign-in"
        elif hit and restarted.get(door["label"]) != end_key:
            why = "sign-in is back"
        elif hit:
            still_down.append(name)  # restarted once for this sign-in, and down again
        if not why:
            continue
        if dry:
            say("  RESTART     %s (%s): dry run, not restarted" % (name, why))
            continue
        ok, out = restart(door["label"])
        say("  RESTART     %s (%s): %s" % (name, why, "done" if ok else "FAILED " + out))
        if ok:
            restarted[door["label"]] = end_key
        else:
            red = True

    if door_list:
        say("  DOORS       %d read, %d with a dead link since their last start" % (len(door_list), dead))

    if login == "gone" or still_down:
        verdict = "BROKEN"
    elif login == "unknown":
        verdict = "UNKNOWN"
    elif end - now <= dt.timedelta(days=WARN_DAYS):
        verdict = "DUE"
    else:
        verdict = "HEALTHY"

    if verdict == "BROKEN":
        cause = words if login == "gone" else "these doors lost their link on a sign-in error: %s" % ", ".join(still_down)
        text = "Your phone's agent chats are down: %s. %s" % (cause, REMEDY)
    elif verdict == "DUE":
        text = "It runs out %s. When it does, your phone's agent chats stop. %s" % (shown(end), REMEDY)
    else:
        text = ""

    if dry:
        say("  NUDGE       dry run, no reminder %s" % ("raised" if text else "touched"))
    elif text:
        ok, out = nudge("raise", NUDGE_KEY, text)
        say("  NUDGE       %s" % (out or "raised"))
        red = red or not ok
    elif verdict == "HEALTHY":
        ok, out = nudge("clear", NUDGE_KEY)
        if out:
            say("  NUDGE       %s" % out)
        red = red or not ok

    if not dry and login == "valid":
        save_state({"end": end_key, "restarted": restarted, "checked": now.isoformat()})

    tail = {"HEALTHY": "signed in until %s" % (shown(end) if end else "?"),
            "DUE": "renew before %s" % (shown(end) if end else "?"),
            "BROKEN": "the phone doors are down until Kevin signs the Mac's Claude back in",
            "UNKNOWN": "cannot tell, the check is blind: %s" % words}[verdict]
    say("claude-login: %s, %s" % (verdict, tail))
    return 1 if red or verdict in ("BROKEN", "UNKNOWN") else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
