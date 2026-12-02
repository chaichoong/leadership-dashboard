#!/usr/bin/env python3
"""Read Kevin's WhatsApp messages straight off disk, with no screen and no clicking.

WHY THIS EXISTS
---------------
The WhatsApp half of the inbound sweep used to drive the WhatsApp app through
computer-use: take a screenshot, read the window, click about. That cannot work
in a scheduled run, and it never did. computer-use needs `request_access`, which
raises a dialog for a human to approve, and grants are session-scoped. In a
scheduled run nobody is at the keyboard, so the call returns "can't be approved
during a scheduled run" and the WhatsApp half skips. Every single day.

It skipped so quietly that WhatsApp looked like a quiet channel rather than a
dead one. On 14 Aug 2026 the app held 70,783 messages and the sweep had produced
exactly 2 tasks, both on 13 Aug.

WhatsApp keeps its messages in a local SQLite file, the same way Messages does.
So this reads that file directly, mirroring scripts/imessage-sweep.py command for
command (scan / mark / sent / selftest) so the sweep skill calls both the same way.

WHAT IS DELIBERATELY EXCLUDED
-----------------------------
Kevin's unread count is dominated by broadcast noise: on 14 Aug 2026 there were
6,160 unread messages across 33 chats, and 5,719 of them were ONE New York Times
newsletter. Status posts added 383 more. Neither is a message anyone needs to
reply to, and letting them through would bury the handful that matter.

  @newsletter  channel broadcasts (NYT and the like)  -> skipped
  @status      status/story posts                     -> skipped
  @broadcast   broadcast lists                        -> skipped

Group chats are only a candidate when Kevin is named, matching the iMessage rule.

READ-ONLY, ALWAYS
-----------------
Opened with mode=ro. This process must never write to WhatsApp's own database:
a corrupt ChatStorage.sqlite would cost Kevin his message history, and no sweep
is worth that.
"""

import hashlib
import json
import os
import re
import sqlite3
import sys
import time
from datetime import datetime, timezone

DB_PATH = os.environ.get("WHATSAPP_DB_PATH") or os.path.expanduser(
    "~/Library/Group Containers/group.net.whatsapp.WhatsApp.shared/ChatStorage.sqlite"
)
STATE_DIR = os.path.expanduser("~/knowledge-os/logs/inbound-messages-sweep")
STATE_PATH = os.path.join(STATE_DIR, "state-whatsapp.json")

APPLE_EPOCH_UNIX = 978307200  # 2001-01-01 00:00:00 UTC
DEFAULT_WINDOW_HOURS = 24
MAX_WINDOW_HOURS = 7 * 24  # never sweep further back than a week, even after downtime
# Re-reading a little of what we already swept is cheap; the dedupe in the skill
# catches the repeat. Missing a message because the clock moved is not cheap.
OVERLAP_HOURS = 12
CONTEXT_MESSAGES = 10

# ZWAMESSAGE.ZMESSAGETYPE: 0 is a plain text message. Everything else is an
# image, voice note, sticker, system event and so on, none of which we can read
# as text or draft a reply to.
TEXT_MESSAGE_TYPE = 0

# JID suffixes. Group chats end @g.us and need a mention; the rest are broadcast
# surfaces with no reply expected.
GROUP_SUFFIX = "@g.us"
# Matched against the DOMAIN PART of the JID, not the whole string. A plain
# endswith("@status") misses "100000000000001@lid.status", which is a real JID
# form on this machine (a status post from a linked-identity contact) and leaked
# a status post into the candidates on the first live run.
BROADCAST_DOMAIN_MARKERS = ("status", "newsletter", "broadcast")

MENTION_PATTERN = re.compile(r"\bkevin\b", re.IGNORECASE)
OTP_TEXT = re.compile(
    r"\b(verification code|security code|one[- ]time|passcode|OTP)\b"
    r"|\b\d{4,8}\b.*\bcode\b|\bcode\b.*\b\d{4,8}\b",
    re.IGNORECASE,
)


def apple_ts_to_iso(ts):
    """WhatsApp stores Core Data timestamps: SECONDS since 2001-01-01.

    Note this differs from Messages, which uses NANOseconds. Mixing the two up
    silently puts the watermark in 1993 or in the far future, so the units are
    named in every function that touches them.
    """
    return datetime.fromtimestamp(float(ts) + APPLE_EPOCH_UNIX, tz=timezone.utc).isoformat()


def now_apple_ts():
    return datetime.now(tz=timezone.utc).timestamp() - APPLE_EPOCH_UNIX


def jid_is_group(jid):
    return bool(jid) and jid.endswith(GROUP_SUFFIX)


def jid_is_broadcast(jid):
    """True for status posts, channel newsletters and broadcast lists.

    Checks the domain part (everything after the first @) for a marker, so both
    "...@status" and "...@lid.status" are caught. Kevin's unread count is mostly
    these: 5,719 of 6,160 unread on 14 Aug 2026 were one newsletter.
    """
    if not jid or "@" not in jid:
        return False
    domain = jid.split("@", 1)[1].lower()
    return any(m in domain.split(".") for m in BROADCAST_DOMAIN_MARKERS)


def is_mentioned(text):
    return bool(text and MENTION_PATTERN.search(text))


def likely_automated(sender, text):
    if sender and re.search(r"no-?reply|donotreply", sender, re.IGNORECASE):
        return True
    if text and OTP_TEXT.search(text):
        return True
    return False


def read_state():
    try:
        with open(STATE_PATH) as f:
            return json.load(f)
    except (OSError, ValueError):
        return {}


def write_state(state):
    os.makedirs(STATE_DIR, exist_ok=True)
    tmp = STATE_PATH + ".tmp"
    with open(tmp, "w") as f:
        json.dump(state, f, indent=1)
    os.replace(tmp, STATE_PATH)


def open_db():
    if not os.path.exists(DB_PATH):
        raise RuntimeError(f"WhatsApp ChatStorage.sqlite not found at {DB_PATH}")
    conn = sqlite3.connect(f"file:{DB_PATH}?mode=ro", uri=True)
    conn.row_factory = sqlite3.Row
    return conn


def sender_identity(row):
    """Work out who actually sent a message.

    Three columns look like they answer this and two of them lie:

      ZPUSHNAME  is NOT a display name in this WhatsApp build. It holds an
                 opaque base64 token (e.g. "CPPq+NMGIABIAZABAPABAtgC..."). Using
                 it puts gibberish in the task's sender field.
      ZFROMJID   is a "@lid" linked-identity (e.g. "10000000000002@lid"), not a
                 phone number. You cannot reply to it and it does not match the
                 chat JID, so sent_check would never find the outgoing message.

    What is actually reliable:
      1:1   the CHAT's ZCONTACTJID / ZPARTNERNAME  ("447700900111@s.whatsapp.net", "Roy Lavin")
      group the GROUP MEMBER's ZMEMBERJID / ZCONTACTNAME

    Verified against the live database on 14 Aug 2026.
    """
    if jid_is_group(row["chat_jid"]):
        return (row["member_jid"] or row["chat_jid"] or "unknown",
                row["member_name"] or "")
    return (row["chat_jid"] or "unknown", row["chat_name"] or "")


def chat_context(conn, session_pk, upto_ts):
    rows = conn.execute(
        """
        SELECT m.ZTEXT AS text, m.ZISFROMME AS from_me, m.ZMESSAGEDATE AS date, m.ZMESSAGETYPE AS msg_type,
               gm.ZCONTACTNAME AS member_name, gm.ZMEMBERJID AS member_jid,
               s.ZCONTACTJID AS chat_jid, s.ZPARTNERNAME AS chat_name
        FROM ZWAMESSAGE m
        JOIN ZWACHATSESSION s ON s.Z_PK = m.ZCHATSESSION
        LEFT JOIN ZWAGROUPMEMBER gm ON gm.Z_PK = m.ZGROUPMEMBER
        WHERE m.ZCHATSESSION = ? AND m.ZMESSAGEDATE <= ?
        ORDER BY m.ZMESSAGEDATE DESC LIMIT ?
        """,
        (session_pk, upto_ts, CONTEXT_MESSAGES),
    ).fetchall()
    out = []
    for r in reversed(rows):
        if r["from_me"]:
            who = "kevin"
        else:
            jid, name = sender_identity(r)
            who = name or jid
        row = {"from": who, "at": apple_ts_to_iso(r["date"]), "text": (r["text"] or "")[:500]}
        # A PHOTO IS CONTEXT TOO (finding 20261119-agent-dispatch-1367, round 2 of this PR). This query was
        # copied from the old lookup and kept its `if not r["text"]: continue`, so the context around a
        # candidate lost every photo, voice note and video in it, which is exactly the fault the lookup was
        # fixed for. A textless row now says what kind it is instead of vanishing. No media path here: the
        # context is for reading the thread, and the lookup is the door to the file itself.
        if not row["text"]:
            row["kind"] = "no text (message type %s)" % (r["msg_type"] if "msg_type" in r.keys() else "unknown")
        out.append(row)
    return out


def scan():
    conn = open_db()
    db_total = conn.execute("SELECT COUNT(*) FROM ZWAMESSAGE").fetchone()[0]
    if db_total == 0:
        print(json.dumps({
            "error": "ChatStorage.sqlite opened but holds zero messages — read is broken, not quiet"
        }))
        return 2

    state = read_state()
    now_ts = now_apple_ts()
    default_since = now_ts - DEFAULT_WINDOW_HOURS * 3600
    floor_since = now_ts - MAX_WINDOW_HOURS * 3600
    overlap = OVERLAP_HOURS * 3600
    watermark = float(state.get("last_swept_ts", default_since + overlap))
    since_ts = max(watermark - overlap, floor_since)

    rows = conn.execute(
        """
        SELECT m.Z_PK AS mid, m.ZSTANZAID AS stanza, m.ZMESSAGEDATE AS date,
               m.ZTEXT AS text, m.ZMESSAGETYPE AS msg_type,
               gm.ZCONTACTNAME AS member_name, gm.ZMEMBERJID AS member_jid,
               s.Z_PK AS session_pk, s.ZCONTACTJID AS chat_jid,
               s.ZPARTNERNAME AS chat_name
        FROM ZWAMESSAGE m
        JOIN ZWACHATSESSION s ON s.Z_PK = m.ZCHATSESSION
        LEFT JOIN ZWAGROUPMEMBER gm ON gm.Z_PK = m.ZGROUPMEMBER
        WHERE m.ZISFROMME = 0 AND m.ZMESSAGEDATE > ?
        ORDER BY m.ZMESSAGEDATE ASC
        """,
        (since_ts,),
    ).fetchall()

    scanned = 0
    broadcast_skipped = 0
    group_skipped = 0
    non_text_skipped = 0
    empty_skipped = 0
    candidates = []
    max_date_ts = since_ts
    seen_chat_context = {}

    for r in rows:
        scanned += 1
        max_date_ts = max(max_date_ts, float(r["date"]))

        if jid_is_broadcast(r["chat_jid"]):
            broadcast_skipped += 1
            continue
        if r["msg_type"] != TEXT_MESSAGE_TYPE:
            non_text_skipped += 1
            continue
        text = (r["text"] or "").strip()
        if not text:
            empty_skipped += 1
            continue
        is_group = jid_is_group(r["chat_jid"])
        if is_group and not is_mentioned(text):
            group_skipped += 1
            continue

        session_pk = r["session_pk"]
        if session_pk not in seen_chat_context:
            seen_chat_context[session_pk] = chat_context(conn, session_pk, r["date"])
        sender_jid, sender_name = sender_identity(r)
        candidates.append({
            # Mirrors the iMessage script's "guid": the dedupe key the skill stores.
            "guid": r["stanza"] or f"zpk:{r['mid']}",
            "date_ts": float(r["date"]),
            "at": apple_ts_to_iso(r["date"]),
            "sender": sender_jid,
            "sender_name": sender_name,
            "chat": r["chat_name"] or r["chat_jid"],
            "chat_jid": r["chat_jid"],
            "is_group": bool(is_group),
            "text": text[:2000],
            "likely_automated": likely_automated(sender_jid, text),
            "context": seen_chat_context[session_pk],
        })

    conn.close()
    print(json.dumps({
        "db_total_messages": db_total,
        "window_start": apple_ts_to_iso(since_ts),
        "scanned_incoming": scanned,
        "broadcast_skipped": broadcast_skipped,
        "group_skipped_no_mention": group_skipped,
        "non_text_skipped": non_text_skipped,
        "empty_or_undecodable": empty_skipped,
        "candidates": candidates,
        "max_date_ts": max_date_ts,
    }, indent=1))
    return 0


def mark(upto_ts):
    state = read_state()
    prev = float(state.get("last_swept_ts", 0))
    state["last_swept_ts"] = max(prev, float(upto_ts))
    state["marked_at"] = datetime.now(tz=timezone.utc).isoformat()
    write_state(state)
    print(json.dumps({"ok": True, "last_swept_ts": state["last_swept_ts"]}))
    return 0


def sent_check(jid, contains, since_hours):
    """Has an outgoing WhatsApp message containing `contains` gone to `jid` recently?

    Same job as the iMessage version: the carry-out step verifies before it
    re-sends, so a crash between send and complete can never double-message
    somebody. Matched on ZTEXT, which WhatsApp populates directly (unlike
    Messages, where the text usually hides in attributedBody).
    """
    conn = open_db()
    since_ts = now_apple_ts() - since_hours * 3600
    needle = re.sub(r"\s+", " ", contains).strip().lower()[:200] if contains else None
    rows = conn.execute(
        """
        SELECT m.ZTEXT AS text, m.ZMESSAGEDATE AS date
        FROM ZWAMESSAGE m
        JOIN ZWACHATSESSION s ON s.Z_PK = m.ZCHATSESSION
        WHERE m.ZISFROMME = 1 AND m.ZMESSAGEDATE > ?
          AND s.ZCONTACTJID = ? AND m.ZMESSAGETYPE = ?
        ORDER BY m.ZMESSAGEDATE DESC
        """,
        (since_ts, jid, TEXT_MESSAGE_TYPE),
    ).fetchall()
    matches = []
    for r in rows:
        text = (r["text"] or "").strip()
        if needle is None:
            if text:
                matches.append(apple_ts_to_iso(r["date"]))
        elif text and needle in re.sub(r"\s+", " ", text).strip().lower():
            matches.append(apple_ts_to_iso(r["date"]))
    conn.close()
    print(json.dumps({"found": bool(matches), "count": len(matches),
                      "outgoing_checked": len(rows), "match_times": matches[:5]}))
    return 0


def selftest():
    failures = []

    def check(name, cond):
        if not cond:
            failures.append(name)

    check("group jid", jid_is_group("120363000000000001@g.us"))
    check("individual not group", not jid_is_group("447700900222@s.whatsapp.net"))
    check("newsletter is broadcast", jid_is_broadcast("120363000000000002@newsletter"))
    check("status is broadcast", jid_is_broadcast("447700900333@status"))
    # Real JID form seen live: a status post from a linked-identity contact.
    # endswith("@status") does NOT catch this, and it leaked one through.
    check("lid.status is broadcast", jid_is_broadcast("100000000000001@lid.status"))
    check("individual not broadcast", not jid_is_broadcast("447700900222@s.whatsapp.net"))
    check("group not broadcast", not jid_is_broadcast("120363000000000001@g.us"))
    check("plain lid not broadcast", not jid_is_broadcast("100000000000001@lid"))
    check("none jid safe", not jid_is_group(None) and not jid_is_broadcast(None))
    check("malformed jid safe", not jid_is_broadcast("nonsense-no-at-sign"))

    check("mention name", is_mentioned("are you free Kevin?"))
    check("mention case", is_mentioned("KEVIN call me"))
    check("mention at-tag", is_mentioned("@Kevin can you confirm?"))
    check("no mention", not is_mentioned("anyone fancy lunch?"))
    check("no substring mention", not is_mentioned("ask kevinson"))

    # Sender identity. These use the real column values seen on 14 Aug 2026: a
    # @lid ZFROMJID and an opaque base64 ZPUSHNAME, neither of which may leak
    # into the sender fields. If someone "simplifies" sender_identity back to
    # ZFROMJID/ZPUSHNAME, these fail.
    one_to_one = {"chat_jid": "447700900111@s.whatsapp.net", "chat_name": "Roy Lavin",
                  "member_jid": None, "member_name": None}
    jid, name = sender_identity(one_to_one)
    check("1:1 sender is phone jid", jid == "447700900111@s.whatsapp.net")
    check("1:1 sender name", name == "Roy Lavin")
    check("1:1 sender not lid", "@lid" not in jid)

    group = {"chat_jid": "120363000000000001@g.us", "chat_name": "Example group",
             "member_jid": "447900000002@s.whatsapp.net", "member_name": "Sam Testwood"}
    jid, name = sender_identity(group)
    check("group sender is member", jid == "447900000002@s.whatsapp.net")
    check("group sender name", name == "Sam Testwood")

    unknown = {"chat_jid": None, "chat_name": None, "member_jid": None, "member_name": None}
    check("missing jid degrades safely", sender_identity(unknown) == ("unknown", ""))

    check("otp automated", likely_automated("447900000001@s.whatsapp.net",
                                            "Your verification code is 482913"))
    check("normal not automated", not likely_automated("447900000001@s.whatsapp.net",
                                                       "Hi Kevin, are we still on for Friday?"))

    # Units: WhatsApp is SECONDS since 2001-01-01, not nanoseconds. Getting this
    # wrong puts the watermark decades out and silently sweeps nothing or everything.
    check("epoch seconds", apple_ts_to_iso(0).startswith("2001-01-01"))
    check("epoch not nanos", apple_ts_to_iso(776000000).startswith("2025-"))

    if failures:
        print("SELFTEST FAIL: " + ", ".join(failures))
        return 1
    print("selftest ok")
    return 0


# ─── LOOKUP (Kevin, 25 Sep 2026) ─────────────────────────────────────
# WhatsApp was taken out of agent work on 24 Aug 2026 ("Kevin's own channel").
# On 25 Sep he allowed a READ-ONLY lookup: an agent working a task may read the
# recent messages of ONE named contact or number, never a sweep of his chats,
# and never a send or a draft. A name that matches more than LOOKUP_MAX_CHATS
# chats is refused, so a vague search cannot turn into reading everything.
LOOKUP_MAX_CHATS = 3
# A newest-N cap is not a window (finding 20261119-agent-dispatch-1367): on 19 Nov 2026 a 90-day lookup
# read 40 messages per chat, which was 9 days of one busy chat, and the answer read as "nothing was said
# about it". The window is what bounds a lookup, so the default is the cap and a chat that reaches it says
# so, with the date it read back to, rather than returning a quiet partial answer.
LOOKUP_MAX_MESSAGES = 1000
LOOKUP_DEFAULT_MESSAGES = 300
LOOKUP_MAX_DAYS = 365

# A LOOKUP THE AGENT CANNOT MAKE IS QUEUED, NOT LOST (finding 20261011-agent-dispatch-834).
# macOS Full Disk Access belongs to the job's own /usr/bin/python3, never to the claude binary,
# so this read made from inside an agent run fails "authorization denied". The refused lookup
# writes a request here; scripts/slot-postrun.sh reads it after the run, outside claude, and
# leaves the answer in results/, which this same command returns on the agent's next run.
LOOKUP_DIR = os.environ.get("WHATSAPP_LOOKUP_DIR") or os.path.expanduser("~/knowledge-os/logs/whatsapp-lookup")
LOOKUP_FRESH_HOURS = 72   # an answer older than this is read again, and the post-run deletes it
LOOKUP_MAX_ATTEMPTS = 3   # an error answer is asked again until this many reads outside claude have failed
LOOKUP_REREAD_MINUTES = 30   # an answer is given once; the same run may re-read it this long, then it is asked again
TASK_RE = re.compile(r"^rec[A-Za-z0-9]{14}$")


def lookup_key(task, who, days, limit):
    """The file name for one ask: a hash of the task and the EXACT who, days and limit (review of PR 983: a
    letters-only slug merged "Zoë" with "Zo" and turned every non-Latin name into "unnamed")."""
    return hashlib.sha256(json.dumps([task, who, int(days), int(limit)]).encode("utf-8")).hexdigest()[:32] + ".json"


def _read_json(path):
    try:
        with open(path) as fh:
            out = json.load(fh)
        return out if isinstance(out, dict) else None
    except (OSError, ValueError):
        return None


def _when(stamp):
    """A stored ISO time as an aware datetime, None when unreadable (python 3.9 does not read a trailing Z)."""
    try:
        t = datetime.fromisoformat(str(stamp).replace("Z", "+00:00"))
        return t if t.tzinfo else t.replace(tzinfo=timezone.utc)
    except ValueError:
        return None


def lookup_refused(who, days, limit, task, ex):
    """The answer the post-run step read outside claude for THIS task and THIS ask, when it is fresh and no newer
    request waits; an error answer is asked again up to LOOKUP_MAX_ATTEMPTS times; else the lookup is queued."""
    if not TASK_RE.match(str(task or "")):
        print(json.dumps({"error": f"WhatsApp is closed to this run ({ex}). Run the same lookup again with --task <the "
                                   "task's record id>: it is then queued for that task alone and read outside claude "
                                   "after this run. Nothing was queued."}))
        return 3
    name = lookup_key(task, who, days, limit)
    req, res = os.path.join(LOOKUP_DIR, "requests", name), os.path.join(LOOKUP_DIR, "results", name)
    pending, out = _read_json(req), _read_json(res)
    try:
        fresh = out is not None and time.time() - os.path.getmtime(res) <= LOOKUP_FRESH_HOURS * 3600
    except OSError:
        fresh = False
    if fresh and out.get("task") != task:
        fresh = False
    if fresh and out.get("served"):
        # Given once already (re-review of PR 983): past the re-read window the same question is asked again, so a
        # stale answer is never handed back for the rest of its 72 hours.
        served = _when(out.get("served"))
        if served is None or (datetime.now(timezone.utc) - served).total_seconds() > LOOKUP_REREAD_MINUTES * 60:
            fresh, out = False, None
    answered, asked = _when(out.get("answered")) if out else None, _when(pending.get("asked")) if pending else None
    if pending and not (fresh and answered and (asked is None or answered >= asked)):
        print(json.dumps({"error": "still QUEUED: the post-run step has not read this lookup yet (attempt %s). Park the "
                                   "step until the next run; this is not 'nothing was said'." % pending.get("attempts", 1),
                          "queued": req}))
        return 3
    attempts = 0
    if fresh:
        attempts = int(out.get("attempts") or 1)
        if not out.get("error") or attempts >= LOOKUP_MAX_ATTEMPTS:
            if not out.get("served"):
                out["served"] = datetime.now(timezone.utc).isoformat(timespec="microseconds")
                with open(res + ".tmp", "w") as fh:
                    json.dump(out, fh, indent=1)
                os.replace(res + ".tmp", res)
            out["readOutsideClaude"] = out.get("answered")
            if out.get("error"):
                out["note"] = (f"the read outside claude failed {attempts} times; that error is the answer until it is "
                               "fixed, not 'nothing was said'")
            print(json.dumps(out, indent=1))
            return 1 if out.get("error") else 0
    os.makedirs(os.path.dirname(req), mode=0o700, exist_ok=True)
    with open(req + ".tmp", "w") as fh:
        json.dump({"task": task, "who": who, "days": days, "limit": limit, "attempts": attempts + 1,
                   "asked": datetime.now(timezone.utc).isoformat(timespec="microseconds")}, fh)
    os.replace(req + ".tmp", req)
    print(json.dumps({"error": f"WhatsApp is closed to this run ({ex}). The lookup is QUEUED, not failed (attempt "
                               f"{attempts + 1} of {LOOKUP_MAX_ATTEMPTS}): the slot's post-run step reads it outside "
                               "claude, and this same command returns the answer on your next run. Park the step "
                               "until then; this is not 'nothing was said'."
                               + (f" The last read failed: {out.get('error')}" if fresh and out.get("error") else ""),
                      "queued": req}))
    return 3


def lookup_digits(who):
    """A UK or international number as the digits a WhatsApp id starts with."""
    d = re.sub(r"\D", "", who or "")
    if d.startswith("00"):
        d = d[2:]
    elif d.startswith("0") and len(d) == 11:
        d = "44" + d[1:]
    return d


# A MESSAGE WITH NO TEXT IS STILL A MESSAGE (finding 20261119-agent-dispatch-1367). The lookup skipped every
# row with no ZTEXT, so on 19 Nov 2026 the photos and videos Kevin asked about were 8 of the 40 rows read and
# none of them reached the answer. A media row now comes back with its kind, its mime type and the local file
# path WhatsApp holds it at, which is what lets the post-run step copy a named photo into the task folder.
# ZWAMEDIAITEM is joined on its own ZMESSAGE key; a database without that table (an older copy, and the
# fixtures) still returns every row, and the answer says the file paths were NOT CHECKED rather than claiming
# there was no media.
LOOKUP_SQL = """
    SELECT m.ZTEXT AS text, m.ZISFROMME AS from_me, m.ZMESSAGEDATE AS date, %s
           gm.ZCONTACTNAME AS member_name, gm.ZMEMBERJID AS member_jid,
           s.ZCONTACTJID AS chat_jid, s.ZPARTNERNAME AS chat_name
    FROM ZWAMESSAGE m
    JOIN ZWACHATSESSION s ON s.Z_PK = m.ZCHATSESSION
    LEFT JOIN ZWAGROUPMEMBER gm ON gm.Z_PK = m.ZGROUPMEMBER
    %s
    WHERE m.ZCHATSESSION = ? AND m.ZMESSAGEDATE >= ?
    ORDER BY m.ZMESSAGEDATE DESC LIMIT ?
"""
LOOKUP_MEDIA_COLS = "mi.ZMEDIALOCALPATH AS media_path, mi.ZVCARDSTRING AS media_mime, mi.ZTITLE AS media_title,"
LOOKUP_MEDIA_JOIN = "LEFT JOIN ZWAMEDIAITEM mi ON mi.ZMESSAGE = m.Z_PK"


def has_table(conn, name):
    return bool(conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name=? LIMIT 1", (name,)).fetchone())


def table_columns(conn, name):
    return {str(r[1]).upper() for r in conn.execute("PRAGMA table_info(%s)" % name).fetchall()}


def lookup_rows(conn, chat_pk, since, limit):
    """(rows, with_media). The columns are built from what the database actually holds, asked of it rather
    than assumed: WhatsApp's layout has changed before, and a copy written for a test holds only the columns
    that test needs. A missing column would otherwise raise and lose the whole answer."""
    cols = table_columns(conn, "ZWAMESSAGE")
    with_media = has_table(conn, "ZWAMEDIAITEM")
    select = LOOKUP_MEDIA_COLS if with_media else ""
    if "ZMESSAGETYPE" in cols:
        select = "m.ZMESSAGETYPE AS msg_type, " + select
    rows = conn.execute(LOOKUP_SQL % (select, LOOKUP_MEDIA_JOIN if with_media else ""),
                        (chat_pk, since, limit)).fetchall()
    return rows, with_media


def lookup_message(frm, row, with_media):
    """One message for the lookup answer. A text message reads as it always did; a row with no text carries
    its kind and, when the media table was read, the file WhatsApp holds it at."""
    keys = row.keys()
    msg_type = row["msg_type"] if "msg_type" in keys else None
    mime = (row["media_mime"] or "") if with_media and "media_mime" in keys else ""
    text = row["text"] or ""
    msg = {"from": frm, "at": apple_ts_to_iso(row["date"]), "text": text[:1000]}
    # A plain text message reads exactly as it did before. With no ZMESSAGETYPE column there is nothing to
    # read the kind off, so a row that has text is text, which is what the older behaviour assumed.
    if text and msg_type in (None, TEXT_MESSAGE_TYPE):
        return msg
    # The mime type is WhatsApp's own word for what the file is, so it is preferred over the type number,
    # which is not documented anywhere this repo can cite.
    msg["kind"] = mime or ("text" if text else "no text (message type %s)" % msg_type)
    if not with_media:
        msg["mediaPath"] = "NOT CHECKED"
    else:
        path = row["media_path"] if "media_path" in keys else None
        title = row["media_title"] if "media_title" in keys else None
        if path:
            msg["mediaPath"] = path
        if title:
            msg["mediaTitle"] = title
    return msg


def lookup(who, days=60, limit=LOOKUP_DEFAULT_MESSAGES, task=None):
    who = " ".join(str(who or "").split())
    digits = lookup_digits(who)
    by_number = len(digits) >= 7
    if not by_number and len(who) < 3:
        print(json.dumps({"error": "lookup needs a contact name (3+ letters) or a phone number"}))
        return 2
    days = max(1, min(int(days), LOOKUP_MAX_DAYS))
    limit = max(1, min(int(limit), LOOKUP_MAX_MESSAGES))
    try:
        conn = open_db()
        sessions = conn.execute("SELECT Z_PK AS pk, ZCONTACTJID AS jid, ZPARTNERNAME AS name FROM ZWACHATSESSION").fetchall()
    except (sqlite3.DatabaseError, PermissionError) as ex:
        if os.environ.get("WHATSAPP_LOOKUP_SERVING"):   # the post-run step itself: its refusal is the answer
            raise
        return lookup_refused(who, days, limit, task, ex)
    chats = []
    if not sessions:
        # A blind read (macOS refusing the file, a moved database) returns no
        # chats at all, which must never read as "nobody by that name".
        print(json.dumps({"error": "WhatsApp's database opened but holds no chats: the read is broken, not empty"}))
        return 1
    for s in sessions:
        jid, name = s["jid"] or "", s["name"] or ""
        if not jid or jid_is_broadcast(jid):
            continue
        if by_number:
            hit = jid.split("@")[0].startswith(digits)
        else:
            hit = who.lower() in name.lower()
        if hit:
            chats.append(s)
    if len(chats) > LOOKUP_MAX_CHATS:
        print(json.dumps({"error": f"{len(chats)} chats match {who!r}; give the full name or the number "
                                   f"(at most {LOOKUP_MAX_CHATS} chats are read at once)",
                          "matches": [c["name"] for c in chats][:10]}))
        return 2
    since = now_apple_ts() - days * 86400
    out = []
    media_read = True
    for c in chats:
        rows, with_media = lookup_rows(conn, c["pk"], since, limit)
        media_read = media_read and with_media
        msgs = []
        for r in reversed(rows):
            if r["from_me"]:
                frm = "kevin"
            else:
                jid, name = sender_identity(r)
                frm = name or jid
            msgs.append(lookup_message(frm, r, with_media))
        chat = {"chat": c["name"], "jid": c["jid"], "group": jid_is_group(c["jid"]), "messages": msgs}
        # A chat that filled the cap was NOT read to the end of the window. Say so with the date it
        # reached, so a partial read is never read as "nothing was said" (finding 1367).
        if len(rows) >= limit:
            chat["truncated"] = True
            chat["readBackTo"] = apple_ts_to_iso(rows[-1]["date"])
            # --days always counts back from NOW, so "ask again with --days from that date back" could never
            # reach the older messages (round 2 of this PR, the second reviewer). A bigger --limit is the only
            # route, and a window wider than the ceiling can hold is said plainly rather than hinted at.
            chat["truncatedNote"] = (f"the newest {limit} messages only, back to {chat['readBackTo'][:10]}, not the "
                                     f"whole {days} days. --days counts back from today, so asking for a shorter "
                                     f"window cannot reach anything older: ask again with a higher --limit (at most "
                                     f"{LOOKUP_MAX_MESSAGES})"
                                     + ("" if limit < LOOKUP_MAX_MESSAGES else
                                        f". The ceiling of {LOOKUP_MAX_MESSAGES} is already in use, so this chat "
                                        f"cannot be read to the end of {days} days in one answer: say so rather "
                                        f"than reporting what came back as the whole of it"))
        out.append(chat)
    answer = {"who": who, "days": days, "chatsSearched": len(sessions), "chats": out,
              "note": "read-only; nothing was sent, drafted or marked"}
    if not media_read:
        answer["mediaNote"] = ("NOT CHECKED: this WhatsApp database has no ZWAMEDIAITEM table, so a photo or "
                               "video message is listed with its type and no file path")
    print(json.dumps(answer, indent=1))
    return 0


def main(argv):
    cmd = argv[1] if len(argv) > 1 else "scan"
    if cmd == "scan":
        return scan()

    def opt(flag, default=None):
        if flag in argv:
            idx = argv.index(flag)
            if idx + 1 < len(argv):
                return argv[idx + 1]
        return default

    if cmd == "mark":
        upto = opt("--upto")
        if upto is None:
            print("mark requires --upto <apple_epoch_seconds>", file=sys.stderr)
            return 2
        return mark(float(upto))
    if cmd == "sent":
        jid = opt("--jid")
        if not jid:
            print("sent requires --jid", file=sys.stderr)
            return 2
        return sent_check(jid, opt("--contains"), float(opt("--since-hours", "48")))
    if cmd == "selftest":
        return selftest()
    if cmd == "lookup":
        who = opt("--who")
        if not who:
            print("lookup requires --who <contact name or phone number>", file=sys.stderr)
            return 2
        return lookup(who, opt("--days", "60"), opt("--limit", str(LOOKUP_DEFAULT_MESSAGES)), opt("--task"))
    print(f"unknown command {cmd}", file=sys.stderr)
    return 2


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv))
    except (RuntimeError, sqlite3.DatabaseError) as e:   # DatabaseError: 'authorization denied' is not an OperationalError
        print(json.dumps({"error": str(e)}), file=sys.stderr)
        sys.exit(2)
