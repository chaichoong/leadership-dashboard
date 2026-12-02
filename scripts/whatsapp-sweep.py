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
        SELECT m.ZTEXT AS text, m.ZISFROMME AS from_me, m.ZMESSAGEDATE AS date, %s
               gm.ZCONTACTNAME AS member_name, gm.ZMEMBERJID AS member_jid,
               s.ZCONTACTJID AS chat_jid, s.ZPARTNERNAME AS chat_name
        FROM ZWAMESSAGE m
        JOIN ZWACHATSESSION s ON s.Z_PK = m.ZCHATSESSION
        LEFT JOIN ZWAGROUPMEMBER gm ON gm.Z_PK = m.ZGROUPMEMBER
        WHERE m.ZCHATSESSION = ? AND m.ZMESSAGEDATE <= ?
        ORDER BY m.ZMESSAGEDATE DESC LIMIT ?
        """ % ("m.ZMESSAGETYPE AS msg_type," if "ZMESSAGETYPE" in _columns(conn, "ZWAMESSAGE") else "NULL AS msg_type,"),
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
        # A PHOTO IS CONTEXT TOO (finding 20261119-agent-dispatch-1367): this query kept the lookup's old
        # `if not r["text"]: continue`, so the thread around a candidate lost every photo and video in it.
        # A textless row now says what kind it is; the lookup is the door to the file itself.
        if not row["text"]:
            row["kind"] = media_kind(r["msg_type"], None)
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
LOOKUP_MAX_DAYS = 365
# THE WINDOW BOUNDS A LOOKUP, NOT A NEWEST-N CAP (finding 20261119-agent-dispatch-1367). On 19 Nov 2026 a
# 90-day lookup was cut to 9 days of one busy chat by `--limit 40`, and the answer read as "nothing was said
# about it". A lookup now reads every message in its --days window, page by page, and stops only at a safety
# ceiling per chat. A chat that reaches the ceiling says so with the date it read back to, and `--before
# <that date>` reads the next stretch back, so nothing in the window is out of reach. `--limit` stays as an
# explicit cap an agent may ask for; nothing sets one by default.
LOOKUP_PAGE = 250
LOOKUP_MAX_MESSAGES = 1500
# A ceiling on the whole answer, not only per chat (review of PR 1067): 1,500 messages x 3 chats x 1,000
# characters is about 4.5 MB into a model's context and the session transcript. Past this the answer stops,
# newest first, and the chat says `truncated` with the exact --before value that reads on.
LOOKUP_MAX_ANSWER_CHARS = int(os.environ.get("WHATSAPP_LOOKUP_MAX_CHARS") or 200_000)
# ZWAMESSAGE.ZMESSAGETYPE numbers read off the live database on 2 Dec 2026 against the mime type
# ZWAMEDIAITEM holds for them (1 image/jpeg, 2 video/mp4, 3 audio, 8 application/pdf and other files). The
# mime type, when there is one, is WhatsApp's own word and is preferred; an unmapped number is said as it is.
MEDIA_KINDS = {1: "image", 2: "video", 3: "audio", 4: "contact card", 5: "location", 8: "document", 15: "sticker"}
MIME_RE = re.compile(r"^[a-z]+/[A-Za-z0-9.+-]+")
MEDIA_ROOT = os.path.join(os.path.dirname(DB_PATH), "Message")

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

# A QUEUED LOOKUP HAS A DOOR (finding 20261122-agent-dispatch-1417). On 22 Nov 2026 a hand-back run queued a
# lookup at 13:05, was told to "park the step until the next run", and recorded a TOOL wall. The 13:00 inbox
# slot's post-run read the lookup outside claude at 13:40, but a TOOL wall wakes only when a finding closes
# as fixed, nothing closes one for a lookup that was simply answered, and the answer was deleted unread 72
# hours later. The task stayed walled for ten days. Now the wall is named, and the post-run that files the
# answer clears exactly that wall (`lookup-wake`), so the task is back on the list with its answer waiting.
LOOKUP_WALL_SUBJECT = "whatsapp-lookup"
LOOKUP_WAIT_NOTE = (f"Record the wait as ONE wall: `python3 scripts/agent-dispatch.py block TASKID --kind TOOL "
                    f"--subject {LOOKUP_WALL_SUBJECT} --why \"WhatsApp lookup queued\"`. The slot's post-run step "
                    "reads the lookup outside claude and clears that wall itself when the answer is filed, so the "
                    "task comes back to you; run this same command again then. This is not 'nothing was said'.")


def lookup_key(task, who, days, limit, before=None):
    """The file name for one ask: a hash of the task and the EXACT who, days, limit and before (review of PR 983:
    a letters-only slug merged "Zoë" with "Zo" and turned every non-Latin name into "unnamed")."""
    ask = [task, who, int(days), int(limit or 0)] + ([before] if before else [])
    return hashlib.sha256(json.dumps(ask).encode("utf-8")).hexdigest()[:32] + ".json"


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


def lookup_refused(who, days, limit, task, ex, before=None):
    """The answer the post-run step read outside claude for THIS task and THIS ask, when it is fresh and no newer
    request waits; an error answer is asked again up to LOOKUP_MAX_ATTEMPTS times; else the lookup is queued."""
    if not TASK_RE.match(str(task or "")):
        print(json.dumps({"error": f"WhatsApp is closed to this run ({ex}). Run the same lookup again with --task <the "
                                   "task's record id>: it is then queued for that task alone and read outside claude "
                                   "after this run. Nothing was queued."}))
        return 3
    name = lookup_key(task, who, days, limit, before)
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
        print(json.dumps({"error": "still QUEUED: the post-run step has not read this lookup yet (attempt %s). %s"
                                   % (pending.get("attempts", 1), LOOKUP_WAIT_NOTE),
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
        json.dump({"task": task, "who": who, "days": days, "limit": limit, "before": before, "attempts": attempts + 1,
                   "asked": datetime.now(timezone.utc).isoformat(timespec="microseconds")}, fh)
    os.replace(req + ".tmp", req)
    print(json.dumps({"error": f"WhatsApp is closed to this run ({ex}). The lookup is QUEUED, not failed (attempt "
                               f"{attempts + 1} of {LOOKUP_MAX_ATTEMPTS}): the slot's post-run step reads it outside "
                               "claude, and this same command returns the answer on your next run. "
                               + LOOKUP_WAIT_NOTE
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


def _columns(conn, table):
    """The columns a table really holds, asked of the database: WhatsApp's layout has changed before, and a copy
    written for a test holds only what that test needs. An absent table reads as no columns."""
    return {str(r[1]).upper() for r in conn.execute("PRAGMA table_info(%s)" % table).fetchall()}


def lookup_select(conn):
    """(the SELECT for one page of a chat, whether the media table was read)."""
    msg_cols = _columns(conn, "ZWAMESSAGE")
    with_media = {"ZMESSAGE", "ZMEDIALOCALPATH"} <= _columns(conn, "ZWAMEDIAITEM")
    cols = "m.Z_PK AS pk, m.ZTEXT AS text, m.ZISFROMME AS from_me, m.ZMESSAGEDATE AS date, "
    cols += "m.ZMESSAGETYPE AS msg_type, " if "ZMESSAGETYPE" in msg_cols else "NULL AS msg_type, "
    join = ""
    if with_media:
        # One media row per message on the live database (0 messages with two, 2 Dec 2026); the sub-select keeps
        # it one row per message even if that ever changes, so a message is never listed twice.
        cols += "mi.ZMEDIALOCALPATH AS media_path, mi.ZVCARDSTRING AS media_mime, mi.ZTITLE AS media_title, "
        join = ("LEFT JOIN ZWAMEDIAITEM mi ON mi.Z_PK = "
                "(SELECT MIN(x.Z_PK) FROM ZWAMEDIAITEM x WHERE x.ZMESSAGE = m.Z_PK)")
    sql = ("SELECT " + cols + "gm.ZCONTACTNAME AS member_name, gm.ZMEMBERJID AS member_jid, "
           "s.ZCONTACTJID AS chat_jid, s.ZPARTNERNAME AS chat_name "
           "FROM ZWAMESSAGE m JOIN ZWACHATSESSION s ON s.Z_PK = m.ZCHATSESSION "
           "LEFT JOIN ZWAGROUPMEMBER gm ON gm.Z_PK = m.ZGROUPMEMBER " + join +
           " WHERE m.ZCHATSESSION = ? AND m.ZMESSAGEDATE >= ? "
           "AND (m.ZMESSAGEDATE < ? OR (m.ZMESSAGEDATE = ? AND m.Z_PK < ?)) "
           "ORDER BY m.ZMESSAGEDATE DESC, m.Z_PK DESC LIMIT ?")
    return sql, with_media


def lookup_chat_rows(conn, sql, chat_pk, since, until, cap):
    """Every message of one chat from `since` up to `until`, newest first, read a page at a time on a
    (date, row id) cursor so two messages in one second are neither lost nor read twice. Stops at `cap`.
    Returns (rows, more): `more` is True when a message older than the last one read is still in the window."""
    rows, cur_date, cur_pk = [], until, 1 << 62
    while len(rows) < cap:
        want = min(LOOKUP_PAGE, cap - len(rows))
        page = conn.execute(sql, (chat_pk, since, cur_date, cur_date, cur_pk, want)).fetchall()
        rows.extend(page)
        if len(page) < want:
            return rows, False
        cur_date, cur_pk = page[-1]["date"], page[-1]["pk"]
    more = conn.execute(sql, (chat_pk, since, cur_date, cur_date, cur_pk, 1)).fetchone() is not None
    return rows, more


def media_kind(msg_type, mime):
    mime = str(mime or "")
    if MIME_RE.match(mime):
        return MIME_RE.match(mime).group(0)
    if msg_type in MEDIA_KINDS:
        return MEDIA_KINDS[msg_type]
    if msg_type is None:
        return "no text (message type NOT CHECKED)"
    return "message type %s" % msg_type


def lookup_message(frm, r, with_media):
    """One message for the answer. A plain text message reads exactly as it always did. Anything else (a photo,
    a video, a voice note, a file, or a text row WhatsApp marks as another type) carries `type` (WhatsApp's own
    number), `kind` and, where the media table was read, where the file is held on this Mac."""
    text = r["text"] or ""
    msg = {"from": frm, "at": apple_ts_to_iso(r["date"]), "text": text[:1000]}
    msg_type = r["msg_type"]
    if text and msg_type in (None, TEXT_MESSAGE_TYPE):
        return msg
    if msg_type is None and not with_media:
        msg["kind"] = "no text (type NOT CHECKED: this database has no message type column)"
        return msg
    mime = r["media_mime"] if with_media else None
    msg["type"] = msg_type
    msg["kind"] = media_kind(msg_type, mime)
    if not with_media:
        msg["mediaPath"] = "NOT CHECKED: this database has no media table"
        return msg
    path, title = r["media_path"], r["media_title"]
    if path:
        full = os.path.join(MEDIA_ROOT, path)
        msg["mediaPath"] = full
        msg["mediaOnDisk"] = os.path.exists(full)
    elif mime or msg_type in MEDIA_KINDS:
        msg["mediaPath"] = None
        msg["mediaNote"] = "WhatsApp holds no local copy of this file (never downloaded on this Mac)"
    if title:
        msg["mediaTitle"] = str(title)[:300]
    return msg


def lookup_until(before):
    """The newest moment a lookup reads, Apple seconds: now; 00:00 UTC on a bare date (YYYY-MM-DD); or the exact
    moment of a full timestamp, INCLUDED, which is what a truncated answer prints. A date alone skipped the rest of
    the boundary day (the review of PR 1067 found 12 of 22 messages on it unreachable); a timestamp read inclusive
    repeats the boundary message(s) instead of losing any, and a millisecond of slack absorbs the round trip
    through the printed form."""
    if not before:
        return now_apple_ts() + 1
    text = str(before).strip()
    if re.fullmatch(r"\d{4}-\d{2}-\d{2}", text):
        t = datetime.strptime(text, "%Y-%m-%d").replace(tzinfo=timezone.utc)
        return t.timestamp() - APPLE_EPOCH_UNIX - 1e-6
    t = datetime.fromisoformat(text.replace("Z", "+00:00"))
    if t.tzinfo is None:
        raise ValueError("a timestamp needs its zone")
    return t.timestamp() - APPLE_EPOCH_UNIX + 1e-3


def lookup(who, days=60, limit=None, task=None, before=None):
    who = " ".join(str(who or "").split())
    digits = lookup_digits(who)
    by_number = len(digits) >= 7
    if not by_number and len(who) < 3:
        print(json.dumps({"error": "lookup needs a contact name (3+ letters) or a phone number"}))
        return 2
    days = max(1, min(int(days), LOOKUP_MAX_DAYS))
    limit = max(1, min(int(limit), LOOKUP_MAX_MESSAGES)) if limit not in (None, "", 0, "0") else None
    try:
        until = lookup_until(before)
    except ValueError:
        print(json.dumps({"error": f"--before must be a date (YYYY-MM-DD) or the full timestamp a truncated answer "
                                   f"printed (e.g. 2026-11-30T14:05:09.123000+00:00), not {before!r}"}))
        return 2
    try:
        conn = open_db()
        sessions = conn.execute("SELECT Z_PK AS pk, ZCONTACTJID AS jid, ZPARTNERNAME AS name FROM ZWACHATSESSION").fetchall()
    except (sqlite3.DatabaseError, PermissionError) as ex:
        if os.environ.get("WHATSAPP_LOOKUP_SERVING"):   # the post-run step itself: its refusal is the answer
            raise
        return lookup_refused(who, days, limit, task, ex, before)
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
    since = until - days * 86400
    sql, with_media = lookup_select(conn)
    cap = limit or LOOKUP_MAX_MESSAGES
    budget = LOOKUP_MAX_ANSWER_CHARS
    out = []
    for c in chats:
        rows, more = lookup_chat_rows(conn, sql, c["pk"], since, until, cap) if budget > 0 else ([], True)
        kept, why = [], "cap"
        for r in rows:                                   # newest first, so a cut keeps the most recent
            if r["from_me"]:
                frm = "kevin"
            else:
                jid, name = sender_identity(r)
                frm = name or jid
            m = lookup_message(frm, r, with_media)
            size = len(json.dumps(m)) + 4
            if size > budget:
                more, why = True, "size"
                break
            budget -= size
            kept.append((r, m))
        msgs = [m for _r, m in reversed(kept)]
        chat = {"chat": c["name"], "jid": c["jid"], "group": jid_is_group(c["jid"]), "messages": msgs,
                "media": sum(1 for m in msgs if "kind" in m)}
        if more:
            # NOT the whole window: say so with the exact moment reached and the exact value that reads further
            # back, so a partial read is never taken for "nothing was said".
            chat["truncated"] = True
            if kept:
                back_to = apple_ts_to_iso(kept[-1][0]["date"])
                chat["readBackTo"] = back_to
                chat["continueWith"] = "--before %s" % back_to
                chat["truncatedNote"] = (
                    f"the newest {len(kept)} messages only, back to {back_to}, not the whole {days} days"
                    + (f" (this answer reached its size limit of {LOOKUP_MAX_ANSWER_CHARS // 1000} KB)" if why == "size"
                       else "" if limit is None else " (--limit set this cap)")
                    + f". Read the older part with the same lookup plus --before {back_to} (that message is "
                    "repeated, none is skipped) and --days for what is left of the window")
            else:
                chat["readBackTo"] = None
                chat["truncatedNote"] = (f"NOT READ: this answer reached its size limit of "
                                         f"{LOOKUP_MAX_ANSWER_CHARS // 1000} KB before this chat; look it up on its own "
                                         "with its number")
        out.append(chat)
    answer = {"who": who, "days": days, "chatsSearched": len(sessions), "chats": out,
              "note": "read-only; nothing was sent, drafted or marked"}
    if before:
        answer["before"] = before
    if any("kind" in m for ch in out for m in ch["messages"]):
        answer["mediaPathNote"] = ("each mediaPath is listed for reference only: WhatsApp's folder is closed to an "
                                   "agent's run, so the agent cannot open or attach these files")
    if not with_media:
        answer["mediaNote"] = ("NOT CHECKED: this WhatsApp database has no media table, so a photo or video is "
                               "listed with its type and no file path")
    print(json.dumps(answer, indent=1))
    return 0


# The finding `block --kind TOOL` files on its own for a wall (agent-dispatch.py file_tool_finding) is titled
# "Agent blocked: <subject>" with this `where`. A finding a person or the fixer filed for a REAL code fault and
# passed with --finding carries its own title. Read off the live queue on 2 Dec 2026: finding
# 20261122-agent-dispatch-1417, the wall of 22 Nov, is exactly "Agent blocked: whatsapp-lookup" with this where.
AUTO_FINDING_TITLE = "Agent blocked: " + LOOKUP_WALL_SUBJECT
AUTO_FINDING_WHERE = "the robot's own setup (blocks agent work)"


def lookup_wall(b):
    """True only for the wall a queued lookup asks the agent to record: TOOL, subject EXACTLY the lookup subject.
    A wall that merely mentions WhatsApp (the sweep, a browser step on WhatsApp Web, a message template) is
    someone else's, and is never touched from here."""
    return bool(b) and b.get("kind") == "TOOL" and str(b.get("subject") or "").strip() == LOOKUP_WALL_SUBJECT


def auto_finding_problem(b, details):
    """'' when the wall's finding is the one `block` filed by itself for the lookup wait; else why not."""
    fid = str(b.get("finding") or "")
    if not fid:
        return ""
    d = (details or {}).get(fid)
    if d is None:
        return "its finding %s is not in the findings queue, so it cannot be told from a real fault" % fid
    if d.get("duplicate_root"):
        d = details.get(d["duplicate_root"]) or d
    if d.get("title") != AUTO_FINDING_TITLE or d.get("where") != AUTO_FINDING_WHERE:
        return ("its finding %s (%r) is a filed fault, not the wait `block` records for a queued lookup; the fixer "
                "clears that wall" % (fid, str(d.get("title") or "")[:80]))
    return ""


def answered_request(task, result_name, results_dir=None):
    """The filed answer RESULT_NAME, only when it answers a request THIS task queued: a plain file name in the
    results folder, written by the post-run (it carries the request's own `asked` stamp and an `answered` one),
    naming this task, and not yet handed to the agent. Else (None, why)."""
    name = str(result_name or "")
    if not name or os.path.basename(name) != name or not name.endswith(".json"):
        return None, "no answer file named"
    out = _read_json(os.path.join(results_dir or os.path.join(LOOKUP_DIR, "results"), name))
    if out is None:
        return None, "no filed answer %s" % name
    if out.get("task") != task:
        return None, "the answer %s was asked for another task" % name
    if not out.get("asked") or not out.get("answered"):
        return None, "the answer %s carries no queued request (no asked/answered stamp)" % name
    if out.get("served"):
        return None, "the answer %s was already given to its agent" % name
    return out, ""


def _load_dispatch():
    import importlib.util
    here = os.path.dirname(os.path.abspath(__file__))
    spec = importlib.util.spec_from_file_location("agent_dispatch_for_whatsapp", os.path.join(here, "agent-dispatch.py"))
    m = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(m)
    return m


def lookup_wake(task, result_name, ad=None, results_dir=None):
    """Called by the post-run step once it has filed the answer for TASK. Clears ONE wall: a TOOL wall whose
    subject is exactly the lookup subject, carrying only the finding `block` filed for it, on an AI-held task
    that queued the request this answer answers. Read-only on WhatsApp; the only write is the dispatcher's own
    wake. Exit 0 when settled (woken, or refused for good: printed why), 1 when it should be tried again."""
    def say(woke, why, rc):
        print(json.dumps({"woke": woke, "task": task, "why": why}))
        return rc
    if not TASK_RE.match(str(task or "")):
        return say(False, "no task id on the answer", 2)
    _ans, why = answered_request(task, result_name, results_dir)
    if why:
        return say(False, why, 0)
    ad = ad or _load_dispatch()
    t = ad.task_view(ad.get_task(task))
    team = list(t.get("teamMemberIds") or [])
    if t.get("hasAssignee") or not team or any(i not in ad.ALL_AGENTS for i in team):
        return say(False, "a person holds this task (Assignee, or a Team Member that is not an AI agent); "
                          "its walls are theirs", 0)
    b = ad.task_blocker(t["notes"])
    if not lookup_wall(b):
        return say(False, "no open WhatsApp lookup wall on the task" if not b else
                   "the open wall is not the lookup wall (%s %s); left alone" % (b.get("kind"), b.get("subject")), 0)
    try:
        details = ad.finding_details() if b.get("finding") else {}
    except Exception as ex:  # noqa: BLE001 — unreadable is NOT CHECKED, never a wake
        return say(False, "NOT CHECKED: the findings queue could not be read (%s)" % str(ex)[:120], 1)
    problem = auto_finding_problem(b, details)
    if problem:
        return say(False, problem, 0)
    # Read again just before the write, and stop on a blank Notes (CLAUDE.md, 28 Sep 2026: a blank read
    # followed by an append wiped three fields) or on a wall that moved since the first read.
    fresh = ad.task_view(ad.get_task(task))
    if not str(fresh.get("notes") or "").strip():
        return say(False, "the task's Notes read blank on the second read; nothing written", 1)
    again = ad.task_blocker(fresh["notes"])
    if not again or not ad.same_wall(again, b):
        return say(False, "the wall changed between the two reads; nothing written", 1)
    woke = ad.wake_blocked(task, b, "WhatsApp lookup answered outside claude (whatsapp-lookup/results/%s); run the "
                                    "same lookup command again to read it" % result_name, by="whatsapp-lookup")
    return say(bool(woke), "woken" if woke else "the dispatcher did not wake it (the wall moved)", 0 if woke else 1)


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
        return lookup(who, opt("--days", "60"), opt("--limit"), opt("--task"), opt("--before"))
    if cmd == "lookup-wake":
        return lookup_wake(opt("--task"), opt("--result", ""), results_dir=opt("--results-dir"))
    print(f"unknown command {cmd}", file=sys.stderr)
    return 2


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv))
    except (RuntimeError, sqlite3.DatabaseError) as e:   # DatabaseError: 'authorization denied' is not an OperationalError
        print(json.dumps({"error": str(e)}), file=sys.stderr)
        sys.exit(2)
