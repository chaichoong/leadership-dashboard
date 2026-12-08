#!/usr/bin/env python3
"""approval.py — R9 of the Content Engine's Runpreneur 360 lane: the approval card.

One card per finished episode, in the same queue as every other agent's work
(Tasks: Status Approval + Sent For Approval By = the Content Engine), so the
08:00 approvals digest counts it and Kevin decides on the AI Agents page.
Nothing is published by this script, ever.

  run --pending   every Full Episode record at "Copies in Progress" whose video,
                  thumbnail and copy are all in, and that has no card yet:
                  build the write-up -> create the task through the duplicate
                  gate -> submit it for approval -> record "Quality Control".
  sync            read Kevin's verdicts on open cards and write them onto the
                  episode record: Approved -> "Approved for Publishing";
                  Rejected / Changes requested -> his words into Feedback.
                  The publishing step reads "Approved for Publishing".
                  Then (7 Oct 2026) a card he sent back is queued for its
                  redo within the hour (render.queue_sent_back), and a card
                  he approved with edits has them recorded once a receipt
                  says they were made (revise_minor_edits).
  card --day N    print the write-up for one episode (nothing created).
  report          one line for the morning digest.

Why the gate is called with --force: the duplicate key strips numbers as
reference noise, so "Publish Episode 2225" and "Publish Episode 2226" share a
key and the second card would fold into the first. Here the number IS the
identity, so this script does its own exact-name check (with a control) and
tells the gate to create.

State: ~/knowledge-os/logs/content-engine/approvals.json (episode -> task,
record, verdict). The repo is public; nothing about Kevin's decisions lives in it.
"""
import argparse, datetime as dt, json, os, re, subprocess, sys, tempfile, urllib.parse

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import watch  # noqa: E402
import platform_copy as pc  # noqa: E402
from youtube_studio import RATING_CATEGORIES  # noqa: E402  (the card states exactly what the robot will answer on YouTube)

REPO = os.path.dirname(os.path.dirname(HERE))
GATE = os.path.join(REPO, "scripts", "create-agent-task.py")
DISPATCH = os.path.join(REPO, "scripts", "agent-dispatch.py")
TASKS_API = "https://api.airtable.com/v0/%s/tblqB8b22hKBL4PF1" % watch.BASE
# The state path is resolved at CALL time, never bound at import (finding 20261203-phase-3-1559).
# Bound at import, a test that points `watch.LEDGER` at a temp folder still wrote the LIVE
# ~/knowledge-os/logs/content-engine/approvals.json, because `STATE` had already been computed from
# the real ledger. On 3 Dec 2026 that put the fixture episode 2121 (task recFAKE0000002121) into the
# live state, where the hourly sync read it as a sent-back card on every run and recorded
# redo_not_queued against an Airtable card id that does not exist. Harmless only because that day
# carried a youtube_link, so content_report.py excluded it; a fixture day without one would have sat
# in the stuck list for ever. `STATE` stays as the real default so nothing that reads the constant
# breaks; load_state and save_state ask `_state_path()`, which follows watch.LEDGER wherever it points.
STATE = os.path.join(watch.CE_DIR, "approvals.json")


def _state_path():
    return os.path.join(os.path.dirname(watch.LEDGER), "approvals.json")

AGENT_TM = "recRcy1Edas6rGaaF"          # Team Members row "AI Social Media Manager" (register row recNaC0N5KiTGBPNy)
BUSINESS_PERSONAL = "reclAPC2vMx2Umuzb"  # every Runpreneur task on the board sits under Personal (read 3 Sep 2026)
TF = {"name": "fldgFjGBw6bTKJFCD", "desc": "fldRGhBQViKZKtkQ6", "status": "fldx4qCw17UfrKpaN", "team": "flduCtmQGpOA4eWaj",
      "priority": "fldS21RwmwOqt71LI", "due": "fld7XP8w8kbxfETV4", "business": "fldLu1Y4GzyWcDoxr", "notes": "fldR7apBzSp3oxFxz",
      "sentBy": "fld30Yw8SWYVp049g", "outcome": "fldrHBSr6qoUfaKuZ", "feedback": "fldtI7SJI4gEohHD1", "approvedAt": "fldr4Mvf2RzKvhZhi",
      "agentOutput": "fldzswp8fx6PqpLQ5"}   # Agent Output, as agent-dispatch's AF["agentOutput"]
STATUS_READY, STATUS_QC, STATUS_APPROVED = "Copies in Progress", "Quality Control", "Approved for Publishing"
APPROVED = ("Approved as-is", "Approved with minor edits")
SOCIALS = "Facebook, Instagram, LinkedIn, Threads, TikTok and YouTube Shorts"
CLOSING = "**Carrying this out will involve:**"
TASK_TYPE = "Drafting"


# ---------- pure (selftested) ----------

def task_name(day, headline=""):
    return "CONTENT: Publish Episode %d of Diary of a Runpreneur%s" % (day, (" - " + headline) if headline else "")


def headline_for(day, ledger):
    """The thumbnail's two lines, if the render kept them on the ledger; otherwise nothing."""
    for e in ledger.values():
        if e.get("episode") == day and e.get("thumb_lines"):
            l1, l2 = e["thumb_lines"][0], e["thumb_lines"][1]
            return (l1 + (" / " + l2 if l2 else "")).strip()
    return ""


def is_ready(full_fields):
    """A card needs the three things Kevin judges: the video, the thumbnail and the copy."""
    f = full_fields
    return (f.get("Record Status") == STATUS_READY and bool(f.get("Video Edited URL")) and bool(f.get("Thumbnail URL"))
            and bool((f.get("YouTube Copy") or "").strip()))


def copy_block(label, fields, sections):
    lines = []
    for heading, field in sections:
        text = (fields.get(field) or "").strip()
        if text:
            lines.append("%s\n%s" % (heading.title(), text))
    return ("%s\n\n%s" % (label, "\n\n".join(lines))) if lines else "%s\nNo copy written yet." % label


def pans_for(day, ledger):
    """The camera pans the render planned for this episode, for the card (Kevin, 9 Sep 2026: "confirm it in the
    approvals card so that I can look out for what you've done")."""
    import pointing
    for e in ledger.values():
        if e.get("episode") == day and e.get("role") == "episode":
            return pointing.card_lines(e.get("pans") or [], model_present=pointing.pose_available())
    return pointing.card_lines([], model_present=pointing.pose_available())


def build_card(day, full, lfmd=None, short=None, headline="", pans_lines=None, proof_lines=None):
    """The write-up. Kevin's rule: the ask in one line first, everything else after, and the
    closing 'Carrying this out will involve:' line so the queue can show what approval does."""
    f = full.get("fields", {}); lf = (lfmd or {}).get("fields", {}); sf = (short or {}).get("fields", {})
    title = ' "%s"' % headline if headline else ""
    ask = "Publish Episode %d of Diary of a Runpreneur%s: the full episode to YouTube, the Summary and the Learnings clip to %s." % (day, title, SOCIALS)
    watch_lines = ["- Full episode (16:9, captions): %s" % f.get("Video Edited URL")]
    if f.get("Reframed Video URL"): watch_lines.append("- Learnings from my diary (9:16): %s" % f["Reframed Video URL"])
    else: watch_lines.append("- Learnings from my diary: not found in this episode's transcript, so no clip")
    if f.get("Summary Video URL"): watch_lines.append("- Summary teaser (9:16): %s" % f["Summary Video URL"])
    else: watch_lines.append("- Summary teaser: no teaser clip was recorded for this day")
    watch_lines.append("- Thumbnail: %s" % f.get("Thumbnail URL"))
    where = ["- YouTube: the full episode with this thumbnail and the YouTube copy.",
             "- %s: the Summary and the Learnings clip, each with its own copy, scheduled through GoHighLevel on the Runpreneur account." % SOCIALS,
             "- Blog and podcast: the blog article and podcast copy below, once their publishers are connected."]
    copy = [copy_block("FULL EPISODE (YouTube, blog, podcast)", f, pc.TYPES["Long Form Video"]["sections"]),
            copy_block("LEARNINGS FROM MY DIARY (socials)", lf, pc.TYPES["Learnings From My Diary"]["sections"]),
            copy_block("SUMMARY (socials)", sf, pc.TYPES["Short Form Video"]["sections"])]
    review = []
    for rec in (full, lfmd, short):
        note = ((rec or {}).get("fields", {}).get("Notes") or "")
        hits = re.findall(r"review: (.+)", note, re.I)          # the writer notes "REVIEW:"; a lowercase-only search missed every one (24 Sep 2026)
        if hits: review.append(hits[-1].strip())
    checks = ("Rules check flagged: " + " | ".join(review)) if review else "Rules check: nothing flagged (UK English, no em dashes, no figures that are not in the transcript)."
    closing = closing_line(publish_mode())
    pans_block = "\n".join(pans_lines) if pans_lines else ""
    proof_block = "\n".join(proof_lines) if proof_lines else ""
    rating_block = ("YouTube content rating: approving this card also tells YouTube the episode contains none of: " + ", ".join(RATING_CATEGORIES).lower()
                    + ". That answer cannot be changed afterwards, so send the card back if any of these is in the episode.")     # the output gate's checks (qa.py, 10 Sep 2026): proof, not a promise
    # The output gate's own words when it found no Learnings line: what it searched, and where the talk ends (qa.py
    # no_learnings_check, review of PR 948). One line at the top, so the card goes to Kevin as normal and says so.
    # "NO LEARNINGS LINE FOUND" (nothing heard) and "NO LEARNINGS CLIP CUT" (heard, but no clip after the automatic retry)
    looked = next((p[len("- Learnings section: "):] for p in (proof_lines or []) if p.startswith("- Learnings section: NO LEARNINGS ")), "")
    no_lfmd = [] if f.get("Reframed Video URL") else [
        ("CHECK BEFORE YOU APPROVE: %s. If you said it, send the card back with the time it starts." % looked.rstrip(".")) if looked else
        "CHECK BEFORE YOU APPROVE: this episode has NO Learnings from my diary clip (no diary section was found in the transcript). If you said it, send the card back."]
    # 2 Dec 2026, fix 4: a Learnings clip cut at the time on his note because the captions heard no Learnings line
    # anywhere in the episode goes up with one line on top, so he watches its start before he approves (qa.lfmd_position).
    import qa
    mark = next((p for p in (proof_lines or []) if qa.NOTE_TIME_UNCONFIRMED in p), "")
    if f.get("Reframed Video URL") and mark:
        at = re.search(re.escape(qa.NOTE_TIME_UNCONFIRMED) + r" \((\d+:\d\d) of the full episode\)", mark)
        end = re.search(re.escape(qa.NOTE_END_UNCONFIRMED.split("%s")[0]) + r"(\d+:\d\d)", mark)
        no_lfmd = [("CHECK BEFORE YOU APPROVE: the Learnings from my diary clip starts at %s, the time on your note, because the captions "
                    "did not hear the Learnings line anywhere in this episode.%s Watch its first seconds; if it is the wrong place, "
                    "send the card back with the right time.")
                   % (at.group(1) if at else "the time you gave",
                      (" No sign-off was heard after it either, so its end at %s is not confirmed: watch its last seconds too." % end.group(1)) if end else "")]
    out = "\n\n".join([ask] + no_lfmd + ["Watch before you approve:\n" + "\n".join(watch_lines)] + ([pans_block] if pans_block else []) + ["Where it goes if you approve:\n" + "\n".join(where),
                       "The copy, as written (where it shows [ADD YOUTUBE LINK], the engine writes the YouTube link there once the video is up; "
                       "a post still carrying a placeholder is refused, never published):\n\n" + "\n\n".join(copy), checks] + ([proof_block] if proof_block else []) + [rating_block, closing])
    desc = ("Approve Episode %d for publishing. The Content Engine rendered the three videos, wrote the platform copy "
            "and made the thumbnail from the raw 360 clip. Nothing is published until you approve." % day)
    return task_name(day, headline), desc, out


def publish_mode():
    try:
        import publish; return publish.mode()
    except Exception: return "test"


# THE PLAIN SUMMARY (Kevin, 22 Sep 2026): every card opens with what the task
# is and what approving does, in words a 13-year-old understands. submit
# refuses a card without them. The engine writes no free text, so the lines
# are fixed, one pair per card, and follow the mode the closing line states.
def plain_args(task, approve):
    return ["--plain-task", task, "--plain-approve", approve]


def episode_plain(day, m):
    task = "Run episode %d is edited and ready: the full video, two short clips, their words and a thumbnail." % day
    if m == "live":
        return plain_args(task, "The full episode goes on YouTube tomorrow at 6am and the two clips are scheduled on social media the day after.")
    return plain_args(task, "Test mode: the episode goes on YouTube as a hidden video and the clips are saved as drafts for you to check. Nothing goes public.")


def closing_line(m):
    if m == "live":
        return ("%s uploading the full episode to YouTube with this thumbnail and copy tomorrow at 06:00, then the day after, "
                "scheduling the Summary and Learnings clips with their copy on %s through GoHighLevel." % (CLOSING, SOCIALS))
    return ("%s TEST MODE: uploading the full episode to YouTube as UNLISTED (only people with the link can see it) with this thumbnail and copy, "
            "then creating the Summary and Learnings posts for %s as DRAFTS in the GoHighLevel planner for you to open and check. "
            "Nothing reaches a public feed until the engine is switched to live." % (CLOSING, SOCIALS))


def verdict_patch(outcome, feedback, when):
    """What Kevin's verdict does to the episode record. Approved moves it on; anything else keeps his words."""
    stamp = (when or dt.date.today().isoformat())[:10]
    if outcome in APPROVED:
        return {"Record Status": STATUS_APPROVED, "Notes": "Approved by Kevin %s (%s)." % (stamp, outcome)}, "approved"
    words = (feedback or "").strip()
    if outcome == "Rejected":
        return {"Feedback": words or "Rejected without a reason", "Notes": "Rejected by Kevin %s: %s" % (stamp, words or "no reason given")}, "rejected"
    return {"Feedback": words or "Changes requested without a note", "Notes": "Changes requested by Kevin %s: %s" % (stamp, words or "no note")}, "changes"


# ---------- state ----------

def load_state():
    path = _state_path()
    if os.path.exists(path):
        with open(path) as fh: return json.load(fh)
    return {}


def save_state(state):
    path = _state_path()
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w") as fh: json.dump(state, fh, indent=1, sort_keys=True)
    os.replace(tmp, path)


# ---------- Airtable ----------

def bundle(day):
    return {ctype: pc.find_by_name(pc.record_name(day, ctype)) for ctype in pc.TYPES}


def pending(limit, state=None):
    """The oldest `limit` ready days that have no card yet. Every page is read and a day that already has a card is
    skipped BEFORE the limit: a card resent to Kevin stays "Copies in Progress" until he decides, and with the first two
    rows in table order it held the slots so no new day could get a card (review, 28 Sep 2026)."""
    f = ('AND({Content Type}="Long Form Video", {Responsible}="Content Engine (AI)", {Record Status}="%s", '
         '{Video Edited URL}!="", {Thumbnail URL}!="", {YouTube Copy}!="")' % STATUS_READY)
    state = load_state() if state is None else state
    days, offset = set(), None
    while True:
        r = watch._airtable("GET", watch.API + "?pageSize=100&filterByFormula=%s%s" % (urllib.parse.quote(f), "&offset=" + urllib.parse.quote(offset) if offset else ""))
        for rec in r.get("records", []):
            m = re.search(r"Episode (\d+)", rec["fields"].get("Content Name", ""))
            if m and not (state.get(m.group(1)) or {}).get("task"): days.add(int(m.group(1)))
        offset = r.get("offset")
        if not offset: break
    # a day the output gate blocked goes to the back, never out: it is re-checked when a slot is free, and two blocked
    # days can no longer take both slots from new ones every night (review, 28 Sep 2026)
    failures = load_failures()      # a day whose card failed to raise goes behind the new days too (review of the 4 Dec fix)
    return sorted(days, key=lambda d: (bool((state.get(str(d)) or {}).get("qa_blocked")) or str(d) in failures, d))[:limit]


def existing_task(name):
    """Exact-name existence check, any status, WITH a control: a broken read returns zero rows and reads as
    'no task', which is how duplicates get minted. The control is the Runpreneur tasks already on the board."""
    ctl = watch._airtable("GET", TASKS_API + "?maxRecords=1&fields%5B%5D=Task+Name&filterByFormula=" + urllib.parse.quote('FIND("Runpreneur",{Task Name})'))
    if not ctl.get("records"):
        raise SystemExit("approval: task read CONTROL failed (no task on the board mentions Runpreneur); creating nothing")
    q = '{Task Name}="%s"' % name.replace('"', '\\"')
    r = watch._airtable("GET", TASKS_API + "?maxRecords=1&fields%5B%5D=Task+Name&filterByFormula=" + urllib.parse.quote(q))
    recs = r.get("records", [])
    return recs[0]["id"] if recs else None


def open_task_named(name, what="task"):
    """The OPEN task (Status not Completed, not Cancelled) under exactly this name, or None. Read WITH a control, as
    existing_task is: a broken read returns zero rows and would read as 'none open', which mints a second. A reply with
    no records list is an error, never an empty board (review of PR 1076). Raises SystemExit on either."""
    ctl = watch._airtable("GET", TASKS_API + "?maxRecords=1&fields%5B%5D=Task+Name&filterByFormula=" + urllib.parse.quote('FIND("Runpreneur",{Task Name})'))
    if not ctl.get("records"):
        raise SystemExit("%s: task read CONTROL failed (no task on the board mentions Runpreneur); raising nothing" % what)
    q = 'AND({Task Name}="%s", {Status}!="Completed", {Status}!="Cancelled")' % name.replace('"', '\\"')
    r = watch._airtable("GET", TASKS_API + "?maxRecords=1&fields%5B%5D=Task+Name&filterByFormula=" + urllib.parse.quote(q))
    if not isinstance(r.get("records"), list): raise SystemExit("%s: the open-task read gave no records list; raising nothing" % what)
    return r["records"][0]["id"] if r["records"] else None


def append_note(rec, line):
    old = (rec.get("fields", {}).get("Notes") or "").strip()
    return ((old + "\n" + line).strip())[:2000]


def output_gate(day, ledger, state, recs=None):
    """qa.py's verdict on the files. A hard failure blocks the card, is written to the state for the morning
    report, and the reasons go on the record's Notes so nobody wonders why the card never came.
    With `recs`, copy holding a session's close-out text blocks the card too (24 Sep 2026, 2066-2071)."""
    import qa
    ok, failures, passed = qa.gate(day, ledger)
    leak = pc.session_leak(recs) if recs else []
    if leak:
        ok = False
        failures = list(failures) + [("copy holds session text", "%s %s (%s); remove it: platform_copy.py clean --day %d" % (c, f, m, day)) for c, f, m in leak]
    # A record holding ANOTHER episode's files is never put in front of Kevin: his Approve would publish the wrong
    # episode under this one's name (16 Nov 2026: 2137 and 2144 hold 2136's and 2143's). Refused, and said exactly.
    crossed = qa.crossed_records(day, recs, ledger) if recs else []      # the Learnings and Short records too (PR 953 review, F4)
    if crossed:
        ok = False
        failures = list(failures) + [("record holds another episode", "; ".join(crossed) + ". The record must be put right before any card")]
    full_f = ((recs or {}).get("Long Form Video") or {}).get("fields") or {}
    for ctype, link in (("Learnings From My Diary", "Reframed Video URL"), ("Short Form Video", "Summary Video URL")):
        # a clip with no copy would publish nothing for it (2069's teasers, 23 Sep 2026); the nightly copy step retries it
        if recs and full_f.get(link) and not ((((recs.get(ctype) or {}).get("fields")) or {}).get("TikTok Copy") or "").strip():
            ok = False; failures = list(failures) + [("copy missing", "%s has its clip but no copy yet; the nightly copy step writes it" % ctype)]
    if not ok:
        waiting = qa.is_wait(failures)
        if waiting and any(n == getattr(qa, "RESEARCH_CHECK", None) for n, _ in failures):
            # the one automatic Learnings re-search: the night's rebuild runs it, then this gate lets the card go up
            import render
            if render.queue_research(day): print("episode %d: no Learnings clip; one automatic re-search queued for tonight's Learnings rebuild" % day)
        entry = state.setdefault(str(day), {})
        was = entry.get("qa_blocked") or {}
        entry.pop("qa_blocked", None); entry.pop("qa_waiting", None)
        texts = ["%s: %s" % f for f in failures]
        rec = {"at": dt.datetime.now().isoformat(timespec="seconds"), "failures": texts}
        if not waiting:
            # KEEP THE CLOCK ON THE SAME FAILURE (finding 20261110-phase-3-1259). Each read rewrote `at`, so a day
            # blocked for weeks read exactly like one blocked last night, and pending() only sorts a blocked day to
            # the back — never out. Day 2144 sat at 'no long clip rendered for this day' from 29 Oct to 10 Nov 2026
            # with no card, no receipt and nothing naming it: 12 days of a verdict re-running the same render can
            # never change. `since` survives while the failure text is the same, so the age is real.
            # And while ANY check that blocked it before still blocks it (review of PR 953, F3): a new check added to the
            # gate (the crossed-record line) restarted 2137's clock on 12 Nov's block, so an old stall read as new.
            # Only a block whose every earlier check has cleared is a new block.
            name = lambda t: str(t).split(": ", 1)[0]
            same = (was.get("failures") or []) == texts or bool({name(t) for t in was.get("failures") or []} & {name(t) for t in texts})
            rec["since"] = (was.get("since") or was.get("at") or rec["at"]) if same else rec["at"]
            rec["reads"] = (int(was.get("reads") or 1) + 1) if same else 1
        entry["qa_waiting" if waiting else "qa_blocked"] = rec
        save_state(state)
        # A wait is not an alarm: the hourly publisher runs this step again and the card goes up within the hour
        # (15 Sep 2026: 2057 and 2058 rendered fine and waited a whole day for the next night's run).
        print("episode %d: card %s: %s" % (day, "waiting (files not readable yet, or tonight's Learnings re-search)" if waiting else "BLOCKED by the output gate",
                                           "; ".join("%s (%s)" % f for f in failures)))
        return None
    state.get(str(day), {}).pop("qa_blocked", None); state.get(str(day), {}).pop("qa_waiting", None)
    return qa.card_lines(passed)


def recheck_gate(day):
    """Read the output gate again for a day whose card is already approved, so a block recorded before its files were
    rebuilt does not outlive them. 1841 was blocked on 15 Sep 2026 because its clean Short was never uploaded; a
    rebuild fixes the files, but nothing read the gate again, so the report would call the day blocked for good.
    Returns True when the gate passes; a failure is recorded exactly as output_gate records it."""
    state = load_state()
    had, before = str(day) in state, dict(state.get(str(day)) or {})
    ok = output_gate(day, watch.load_ledger(), state, bundle(day)) is not None      # with the copy: a rebuild never clears a copy block
    if not ok and (state.get(str(day)) or {}).get("qa_waiting"):
        # files not readable yet is no verdict on the rebuilt files, and nothing retries a wait on an approved card:
        # the entry goes back exactly as it was, an old block included, never a wait nothing will clear (review, 21 Sep 2026)
        if had: state[str(day)] = before
        else: state.pop(str(day), None)
    save_state(state)
    return ok


# A CARD KEVIN HAS ALREADY ANSWERED IS TAKEN BACK, NEVER SUBMITTED AGAIN (4 Dec 2026). On 2 Dec 2026 between 21:00 and
# 21:10 a test run overwrote approvals.json with a fixture (finding 20261203-phase-3-1559, PR 1080 closed the leak but
# not the loss), so the engine forgot every card it had raised. Episode 2212's record was still at Copies in Progress
# because Kevin had sent its card back, so pending() offered it as a day with no card, existing_task() found his card
# by name, and the plain submit landed on a card holding "Changes requested" with no receipt. The submit gate refused
# it, the SystemExit ended `approval.py run`, and 2229, 2230 and 2231 never got a card for two nights. The card he
# answered is now recorded exactly as sync() would have recorded his verdict, and the redo lane takes it from there.
ADOPTED = "adopted"


def episode_card(day, read=None):
    """The episode's OPEN card as {"id", "name", "outcome", "feedback"} (outcome "" while Kevin has not answered), or None.

    Matched on the episode number, never the headline: a redo can change the headline, and an exact-name match would
    then miss his card and mint a second one. Read WITH a control, as existing_task is, every page followed, and a
    reply with no records list is an error, never an empty board. Refused, never guessed (reviews of the 4 Dec fix):
    two open cards for one episode; and no open card but a COMPLETED one he approved, because that episode is
    published, its record being back at Copies in Progress contradicts it, and a resubmit would reopen his card and
    wipe the approval. A completed card he did not approve is history and is left to the old path."""
    read = read or watch._airtable
    ctl = read("GET", TASKS_API + "?maxRecords=1&fields%5B%5D=Task+Name&filterByFormula=" + urllib.parse.quote('FIND("Runpreneur",{Task Name})'))
    if not ctl.get("records"):
        raise SystemExit("approval: task read CONTROL failed (no task on the board mentions Runpreneur); adopting nothing")
    base = task_name(day)
    q = 'AND(OR({Task Name}="%s", LEFT({Task Name}, %d)="%s - "), {Status}!="Cancelled")' % (base, len(base) + 3, base)
    cards, offset = [], None
    while True:
        r = read("GET", TASKS_API + "?pageSize=100&returnFieldsByFieldId=true&filterByFormula=" + urllib.parse.quote(q)
                 + ("&offset=" + urllib.parse.quote(offset) if offset else ""))
        if not isinstance(r.get("records"), list):
            raise SystemExit("approval: the card read for episode %d gave no records list; adopting nothing" % day)
        cards += r["records"]; offset = r.get("offset")
        if not offset: break
    shaped = [{"id": c["id"], "name": c["fields"].get(TF["name"]) or base, "outcome": select_name(c["fields"].get(TF["outcome"])),
               "feedback": c["fields"].get(TF["feedback"]) or "", "status": select_name(c["fields"].get(TF["status"]))} for c in cards]
    live = [c for c in shaped if c["status"] != "Completed"]
    if len(live) > 1:
        raise SystemExit("episode %d has %d open cards (%s); a person decides which one stands before either is taken back"
                         % (day, len(live), ", ".join(c["id"] for c in live)))
    if not live:
        done = [c for c in shaped if c["outcome"] in APPROVED]
        if done:
            raise SystemExit("episode %d: card %s is completed and approved, but the episode record is back at %s; nothing is "
                             "resubmitted or published until a person checks it" % (day, done[0]["id"], STATUS_READY))
        return None
    card = live[0]; card.pop("status")
    return card


def select_name(v):
    """A single select as its name, whichever shape the API returned it in."""
    return (v.get("name") if isinstance(v, dict) else v) or ""


def adopt_card(day, card, full):
    """Record a card Kevin has already answered as this episode's card, with his verdict, and submit nothing. A sent-back
    card then goes through queue_sent_back and resubmit-ready like any other. An APPROVED card on a record that is back
    at Copies in Progress contradicts itself, and adopting it would hand the publisher an episode it may already have
    put out: it is refused, so a person looks first."""
    _, verdict = verdict_patch(card["outcome"], card["feedback"], None)
    if verdict == "approved":
        raise SystemExit("episode %d: card %s is already approved (%s) but the episode record is back at %s; nothing is "
                         "resubmitted or published until a person checks it" % (day, card["id"], card["outcome"], STATUS_READY))
    stamp = dt.datetime.now().isoformat(timespec="seconds")
    mark(day, task=card["id"], record=full["id"], name=card["name"], raised="adopted " + stamp, verdict=verdict,
         outcome=card["outcome"], feedback=card["feedback"], synced=stamp, qa_blocked=None, qa_waiting=None)
    print("episode %d: card %s already answered by Kevin (%s); taken back, not resubmitted" % (day, card["id"], card["outcome"]))
    return ADOPTED


def raise_card(day, dry_run=False):
    recs = bundle(day)
    full = recs["Long Form Video"]
    if not full: raise SystemExit("no Full record for episode %d" % day)
    card = None
    if not dry_run and not (load_state().get(str(day)) or {}).get("task"):
        card = episode_card(day)
        if card and card["outcome"]: return adopt_card(day, card, full)
    ledger = watch.load_ledger(); headline = headline_for(day, ledger)
    state = load_state()
    proof = output_gate(day, ledger, state, recs)
    if proof is None: return None
    name, desc, out = build_card(day, full, recs["Learnings From My Diary"], recs["Short Form Video"], headline, pans_for(day, ledger), proof)
    if str(day) in state and state[str(day)].get("task"):
        print("episode %d already has card %s" % (day, state[str(day)]["task"])); return None
    if dry_run:
        print(out); return None
    tid = card["id"] if card else existing_task(name)   # his open card by number, so a changed headline mints no second one
    if not tid:
        today = dt.date.today().isoformat()
        fields = {TF["name"]: name, TF["desc"]: desc, TF["status"]: "Today", TF["team"]: [AGENT_TM], TF["priority"]: "Medium",
                  TF["due"]: today, TF["business"]: [BUSINESS_PERSONAL],
                  TF["notes"]: "Raised by the Content Engine (360 lane) %s for episode record %s. Created with --force: the episode number is the identity and the duplicate key strips numbers." % (today, full["id"])}
        r = subprocess.run([sys.executable, GATE, "create", "--force", "--fields-json", json.dumps(fields)], capture_output=True, text=True)
        if r.returncode != 0: raise SystemExit("approval: task gate failed: " + (r.stderr or r.stdout)[-400:])
        tid = json.loads(r.stdout.strip().splitlines()[-1])["taskId"]
    with tempfile.NamedTemporaryFile("w", suffix=".md", delete=False) as fh:
        fh.write(out); path = fh.name
    try:
        r = subprocess.run([sys.executable, DISPATCH, "submit", tid, "--agent", AGENT_TM, "--type", TASK_TYPE, "--output-file", path]
                           + episode_plain(day, publish_mode()), capture_output=True, text=True)
    finally:
        os.remove(path)
    if r.returncode != 0: raise SystemExit("approval: submit failed for %s: %s" % (tid, (r.stderr or r.stdout)[-400:]))
    stamp = dt.datetime.now().isoformat(timespec="seconds")
    watch._airtable("PATCH", watch.API + "/" + full["id"], {"fields": {"Record Status": STATUS_QC, "Notes": append_note(full, "Approval card %s raised %s." % (tid, stamp[:10]))}})
    state[str(day)] = {"task": tid, "record": full["id"], "raised": stamp, "name": name}
    save_state(state)
    print("episode %d -> approval card %s (%s)" % (day, tid, name))
    return tid


def _failures_path():
    """Days whose card could not be raised. Kept OUT of approvals.json on purpose: every reader of that file takes a key
    there to mean the day has a card or a gate verdict (content_report's carded set, render's refresh guard), and a
    failed raise is neither (review of the 4 Dec fix). Resolved at call time, beside the ledger, like _state_path."""
    return os.path.join(os.path.dirname(watch.LEDGER), "card_failures.json")


def load_failures():
    path = _failures_path()
    if os.path.exists(path):
        with open(path) as fh: return json.load(fh)
    return {}


def note_failure(day, why=None):
    """Record why a day's card could not be raised, or with None clear it. Written atomically, like save_state; `since`
    survives while the day keeps failing, so a stall reads its real age."""
    failures = load_failures(); key = str(day)
    if why is None:
        if key not in failures: return
        failures.pop(key)
    else:
        now = dt.datetime.now().isoformat(timespec="seconds")
        failures[key] = {"at": now, "since": (failures.get(key) or {}).get("since") or now, "why": why}
    path = _failures_path()
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w") as fh: json.dump(failures, fh, indent=1, sort_keys=True)
    os.replace(tmp, path)


def run_pending(limit, dry_run=False, days=None, raise_one=None):
    """Raise up to `limit` cards for the ready days, oldest first. ONE DAY NEVER STOPS THE OTHERS (4 Dec 2026): a day
    whose card cannot be raised is said, recorded in card_failures.json (the report names it, and pending() puts it
    behind the new days so a day that fails every run never holds their slots), and the run goes on to the next day.
    A card taken back because Kevin already answered it uses no slot. Returns the failed days."""
    raise_one = raise_one or raise_card
    tried, failed = 0, []
    for day in (pending(10 ** 6) if days is None else days):
        if tried >= limit: break
        try:
            got = raise_one(day, dry_run=dry_run)
        except (Exception, SystemExit) as ex:                     # noqa: BLE001
            why = " ".join(str(ex).split())[-300:]
            print("ERROR: episode %d: no card raised this run, the next run tries again (%s)" % (day, why))
            if not dry_run: note_failure(day, why)
            failed.append(day); tried += 1; continue
        if not dry_run: note_failure(day, None)
        if got != ADOPTED: tried += 1
    if not tried and not failed: print("approval: nothing ready for a card")
    return failed


def refresh_card(day, receipt=None):
    """Rebuild the write-up from the records as they are now and re-submit it on the existing task, so a
    card in Kevin's queue shows corrected copy (4 Sep 2026: the distance figure and the X copy).
    After Kevin sent the card back, the submit gate demands a RECEIPT: one `- <his point> → <what changed>` line per
    point of his feedback (9 Sep 2026: 2054's refresh failed three times without one). Pass the file with --receipt;
    on success the card's old verdict is forgotten here, so the next sync reads his new answer instead of the old one."""
    state = load_state(); e = state.get(str(day))
    if not e or not e.get("task"): raise SystemExit("episode %d has no card to refresh" % day)
    if e.get("verdict") == "changes" and not receipt:
        raise SystemExit("episode %d: Kevin sent this card back (%s); the resubmission needs --receipt FILE with one '- <his point> → <what changed>' line per point of his feedback" % (day, e.get("feedback", "")[:120]))
    recs = bundle(day); full = recs["Long Form Video"]
    ledger = watch.load_ledger()
    proof = output_gate(day, ledger, state, recs)
    if proof is None: raise SystemExit("episode %d: the output gate blocked the refresh; fix the files first (qa.py check --day %d)" % (day, day))
    name, desc, out = build_card(day, full, recs["Learnings From My Diary"], recs["Short Form Video"], headline_for(day, ledger), pans_for(day, ledger), proof)
    with tempfile.NamedTemporaryFile("w", suffix=".md", delete=False) as fh:
        fh.write(out); path = fh.name
    cmd = [sys.executable, DISPATCH, "submit", e["task"], "--agent", AGENT_TM, "--type", TASK_TYPE, "--output-file", path] + episode_plain(day, publish_mode())
    if receipt: cmd += ["--receipt", receipt]
    try:
        r = subprocess.run(cmd, capture_output=True, text=True)
    finally:
        os.remove(path)
    if r.returncode != 0: raise SystemExit("approval: refresh failed for %s: %s" % (e["task"], (r.stderr or r.stdout)[-400:]))
    e["refreshed"] = dt.datetime.now().isoformat(timespec="seconds")
    if e.get("verdict") == "changes":
        for k in ("verdict", "outcome", "synced", "feedback"): e.pop(k, None)   # his next answer is a new one
        e["resent"] = e["refreshed"]
    save_state(state)
    print("episode %d: card %s refreshed%s" % (day, e["task"], " with receipt, verdict cleared" if receipt else ""))


def mark(day, **keys):
    """Re-read the state, set (or with None, drop) only these keys on one episode, save. A step that runs after the
    sync must not save a copy read before it and undo what another step wrote (publish.mark_card, 30 Sep 2026)."""
    state = load_state(); e = state.setdefault(str(day), {})
    for k, v in keys.items():
        if v is None: e.pop(k, None)
        else: e[k] = v
    save_state(state)


def live_verdict(task):
    """(Approval Outcome, Approval Feedback) as the card holds them in Airtable now."""
    t = watch._airtable("GET", TASKS_API + "/" + task + "?returnFieldsByFieldId=true")["fields"]
    outcome = t.get(TF["outcome"])
    return (outcome.get("name") if isinstance(outcome, dict) else outcome) or "", t.get(TF["feedback"]) or ""


EDITS_APPLIED = "EDITS APPLIED:"   # agent-dispatch's EDITS_APPLIED_MARK: `revise` writes it, `complete` refuses a with-edits card without it


def with_edits_block(original, lines, stamp):
    """The text Kevin approved with what was done for each of his edits, placed before its closing line (the line the
    queue reads must stay last)."""
    block = "Your edits, acted on (%s):\n%s" % (stamp, "\n".join("- %s → %s" % (p, c) for p, c in lines))
    i = (original or "").rfind(CLOSING)
    if i < 0: return (original or "").rstrip() + "\n\n" + block
    return original[:i].rstrip() + "\n\n" + block + "\n\n" + original[i:]


# AN APPROVAL THAT ASKS FOR NOTHING ON THIS EPISODE (finding 20261013-phase-3-849). Episode 2107's card sat open from
# 11 Oct 2026 because Kevin's note read "this is just about passable, so we'll let this one through. We just need to
# check this again in future." That is an approval with a comment about LATER episodes, and the receipt the gate waits
# for could never honestly be written, because he asked for no change to 2107. The episode was finished, approved, and
# could not go out. 2055 is the same shape ("no amendments for today, but this feedback needs to be taken into
# consideration moving forwards").
#
# It FAILS CLOSED, and the three tests are deliberately all required:
#   * he must SAY this one needs nothing (LET_THROUGH_RE) — "this is all good" and "I think this is good now" are not
#     on the list, because 2090 and 2194 both open that way and then ask for work on the episode itself;
#   * the note must look past this episode (FORWARD_RE);
#   * and ANY concrete ask of the reader refuses it (ASK_RE), whatever the other two say.
# "We need to get that timing right" and "Still need to work a little bit on the stabilisation" are NOT asks: they are
# what the forward-looking half of both real notes says, so "need to" can never be the thing that blocks this.
# Back-tested on every stored with-edits note (approval.py selftest): it fires on 2055 and 2107 and on nothing else.
LET_THROUGH_RE = re.compile(
    r"let (?:this|that|it) (?:one )?(?:go )?through|no amendments?\b|no changes? (?:to|for|on) (?:this|these|it)"
    r"|nothing (?:to change|needs changing) (?:on|for|to) (?:this|these|it)|leave (?:this|it) (?:one )?as is"
    r"|happy with this one|this one (?:is|'s) fine", re.I)
FORWARD_RE = re.compile(r"in (?:the )?future|next time|going forward|moving forwards?|from now on|future (?:episodes|ones)"
                        r"|for the next|next one", re.I)
ASK_RE = re.compile(r"\bcan you\b|\bcould you\b|\bwould you\b|\bplease\b|\bensure\b|\bmake sure\b|\bupload it\b"
                    r"|\bre-?render\b|\bre-?do\b|\bre-?cut\b|\bre-?post\b|\bre-?upload\b|\breplace\b|\bconfirm when\b"
                    r"|\bchange the\b|\bremove the\b|\badd the\b|\bfix the\b|\bcheck the raw\b|\bsend it\b"
                    r"|\bif that'?s done\b|\bwe need to look at\b|\bhave a look at\b|\bgo back and\b", re.I)
NO_CHANGE_DONE = "no change was asked of this episode; your note is recorded here for future episodes"
NO_CHANGE_RECEIPT = "no-change note"   # stands in for a receipt's mtime, so a refused no-change record is not retried


def nothing_asked_of_this_episode(feedback):
    """Does this with-edits note ask for nothing to be changed on THIS episode? Said, never guessed."""
    text = " ".join(str(feedback or "").split())
    if not text or ASK_RE.search(text):
        return False
    return bool(LET_THROUGH_RE.search(text) and FORWARD_RE.search(text))


def revise_minor_edits(state=None, root=None, episodes=None, read=None, run=None, now=None):
    """An episode Kevin approved WITH EDITS publishes on his yes, but agent-dispatch refuses to complete its card until
    `revise` records the edit (2090, 6 Oct 2026: out on every section, card open since). Nothing in the engine acts on
    a minor edit by itself, so this never guesses that one was made. Whoever made it leaves the engine's acted-on
    marker, a receipt at content_engine_resubmit/<day>.md with one '- <his point> → <what was done>' line per point,
    and this runs `revise` with the text he approved plus those lines; the hourly card close then completes the card.
    The receipt goes to <day>.md.sent once recorded. Returns the days revised."""
    import render
    state = load_state() if state is None else state
    root = root or render.RESUBMIT_DIR
    read = read or (lambda task: watch._airtable("GET", TASKS_API + "/" + task + "?returnFieldsByFieldId=true")["fields"])
    run = run or render.dispatch_run
    if episodes is None:
        import publish
        episodes = publish.load_state()
    now, done = now or dt.datetime.now(), []
    for d, e in sorted(state.items(), key=lambda x: str(x[0])):
        if not (str(d).isdigit() and isinstance(e, dict) and e.get("task") and e.get("verdict") == "approved"
                and e.get("outcome") == "Approved with minor edits" and (e.get("feedback") or "").strip()): continue
        pub = episodes.get(str(d)) or {}
        if pub.get("card_closed"): continue
        path = os.path.join(root, "%s.md" % d)
        points = render.feedback_points(e["feedback"])
        if os.path.exists(path):
            lines = render.receipt_lines(open(path).read())
            if not lines or len(lines) < len(points):
                print("episode %s: the receipt at %s answers %d point(s) but Kevin made %d; one '- <his point> → <what was done>' line each"
                      % (d, path, len(lines), len(points))); continue
            if (e.get("revise_refused") or {}).get("receipt") == os.path.getmtime(path):
                print("episode %s: edits not recorded, the same receipt was refused before: %s" % (d, e["revise_refused"].get("why", "")[-160:])); continue
        elif nothing_asked_of_this_episode(e.get("feedback")):
            if (e.get("revise_refused") or {}).get("receipt") == NO_CHANGE_RECEIPT:
                print("episode %s: a no-change record was refused before, so nothing is retried: %s"
                      % (d, (e.get("revise_refused") or {}).get("why", "")[-160:])); continue
            # A receipt nobody can honestly write is not a gate, it is a stuck card. The note is recorded as what it
            # is, and the card closes (finding 20261013-phase-3-849).
            lines = [(p, NO_CHANGE_DONE) for p in points]
            print("episode %s: your note asks for no change to this episode, so it is recorded against future episodes "
                  "and the card closes" % d)
        else:
            if pub.get("card_close_refused"):
                print("episode %s: approved with your edits; its card stays open until a receipt of what was done is written to %s" % (d, path))
            continue
        sent = lambda: os.path.exists(path) and os.replace(path, path + ".sent")
        try:
            t = read(e["task"])
        except (Exception, SystemExit) as ex:
            print("episode %s: card %s not read this run (%s); its edits are recorded next run" % (d, e["task"], str(ex)[-160:])); continue
        outcome = t.get(TF["outcome"]); outcome = outcome.get("name") if isinstance(outcome, dict) else outcome
        if outcome != "Approved with minor edits":
            print("episode %s: card %s reads %r now, not approved with edits; nothing recorded" % (d, e["task"], outcome)); continue
        if EDITS_APPLIED in (t.get(TF["notes"]) or ""):
            sent(); print("episode %s: card %s already has its edits recorded" % (d, e["task"])); continue
        revised = with_edits_block(t.get(TF["agentOutput"]) or "", lines, now.strftime("%-d %b %Y"))
        # There is no receipt file on the no-change path, so filing one is a no-op there, never a crash.
        with tempfile.NamedTemporaryFile("w", suffix=".md", delete=False) as fh:
            fh.write(revised); tmp = fh.name
        try: code, out = run("revise", e["task"], "--output-file", tmp)
        finally: os.remove(tmp)
        if code:
            print("ERROR: episode %s: card %s edits NOT recorded: %s" % (d, e["task"], out[-300:]))
            mark(d, revise_refused={"receipt": os.path.getmtime(path) if os.path.exists(path) else NO_CHANGE_RECEIPT,
                                    "why": out[-300:]}); continue
        sent(); mark(d, revise_refused=None); done.append(int(d))
        print("episode %s: card %s has your edits recorded; it closes once the episode is out everywhere" % (d, e["task"]))
    return done


def after_verdicts():
    """What the sync does with the verdicts it has read (Kevin, 7 Oct 2026: fixes are carried out, not handed back): a
    card he sent back is queued for its redo (render.queue_sent_back), and a card he approved with edits has them
    recorded once a receipt says they were made. Neither may end the run: `approval.py sync || exit 1` stops the
    hourly and the nightly job, so a failure here is printed and the run goes on."""
    for name in ("queue_sent_back", "revise_minor_edits"):
        try:
            if name == "queue_sent_back":
                import render
                render.queue_sent_back()
            else:
                revise_minor_edits()
        except (Exception, SystemExit) as ex:                     # noqa: BLE001
            print("ERROR: approval sync: %s did not finish this run (%s)" % (name, str(ex)[-300:]))


def sync():
    state = load_state()
    open_cards = {d: e for d, e in state.items() if e.get("task") and not e.get("verdict")}
    if not open_cards: print("approval sync: no open cards")
    for day, e in open_cards.items():
        t = watch._airtable("GET", TASKS_API + "/" + e["task"] + "?returnFieldsByFieldId=true")["fields"]
        outcome = t.get(TF["outcome"])
        if isinstance(outcome, dict): outcome = outcome.get("name")
        if not outcome:
            print("episode %s: card %s still waiting" % (day, e["task"])); continue
        patch, verdict = verdict_patch(outcome, t.get(TF["feedback"]), t.get(TF["approvedAt"]))
        rec = watch._airtable("GET", watch.API + "/" + e["record"])
        patch["Notes"] = append_note(rec, patch["Notes"])
        watch._airtable("PATCH", watch.API + "/" + e["record"], {"fields": patch})
        e.update({"verdict": verdict, "outcome": outcome, "feedback": (t.get(TF["feedback"]) or ""), "synced": dt.datetime.now().isoformat(timespec="seconds")})
        print("episode %s: %s (%s)" % (day, verdict, outcome))
    if open_cards: save_state(state)
    after_verdicts()


QA_STUCK_NIGHTS = 3    # three reads of the same failure is enough: nothing a night does will change the fourth


def qa_stuck_nights(entry, now=None):
    """Nights this day has been blocked on the SAME failure, or None when the entry carries no clock.

    An entry written before `since` existed has only `at`, which every read used to rewrite, so it reads as 0 rather
    than inventing an age from a stamp that was never a start.
    """
    since = (entry or {}).get("since")
    if not since:
        return None
    try:
        start = dt.datetime.fromisoformat(str(since))
    except (TypeError, ValueError):
        return None
    return max(0, ((now or dt.datetime.now()) - start).days)


def _age_note(entry):
    n = qa_stuck_nights(entry)
    return "" if n is None else (", blocked %d night(s) on this" % n if n else ", blocked tonight")


def report():
    state = load_state()
    waiting = [d for d, e in state.items() if e.get("task") and not e.get("verdict")]
    approved = [d for d, e in state.items() if e.get("verdict") == "approved"]
    blocked = {d: e["qa_blocked"] for d, e in state.items() if isinstance(e, dict) and e.get("qa_blocked")}
    holding = {d: e["qa_waiting"] for d, e in state.items() if isinstance(e, dict) and e.get("qa_waiting")}
    unraised = {d: f for d, f in load_failures().items() if not (state.get(d) or {}).get("task")}
    if unraised:
        print("content cards NOT raised: %d episode%s, retried every run: %s" % (
            len(unraised), "" if len(unraised) == 1 else "s",
            "; ".join("%s (%s, since %s)" % (d, f.get("why", "")[:160], str(f.get("since") or f.get("at") or "")[:16]) for d, f in sorted(unraised.items()))))
    if holding:
        print("content output gate: %d episode%s waiting for the files to be readable or for tonight's Learnings re-search (not a fault; the next hourly run raises the card): %s" % (
            len(holding), "" if len(holding) == 1 else "s", ", ".join(sorted(holding))))
    print("content approvals: %d card%s waiting for Kevin%s; %d approved and waiting for the publishing step" % (
        len(waiting), "" if len(waiting) == 1 else "s", (" (episodes " + ", ".join(sorted(waiting)) + ")") if waiting else "", len(approved)))
    if blocked:
        print("content output gate: %d episode%s BLOCKED, no card until the files pass: %s" % (
            len(blocked), "" if len(blocked) == 1 else "s",
            "; ".join("%s (%s)%s" % (d, "; ".join(b["failures"])[:160], _age_note(b)) for d, b in sorted(blocked.items()))))
        # A TIMELESS SENTENCE IS A STALL NOBODY CAN SEE (finding 20261110-phase-3-1259, the same lesson as
        # 20261020-phase-3-1005). The line above read the same on every one of the 12 mornings day 2144 was blocked
        # on 'no long clip rendered for this day', and a verdict re-reading the same render can never change, so no
        # night will clear it. Nights on the SAME failure is what separates a stall from last night's block.
        stuck = {d: b for d, b in blocked.items() if (qa_stuck_nights(b) or 0) >= QA_STUCK_NIGHTS}
        if stuck:
            print("content output gate STUCK: %d episode%s blocked on the SAME failure for %d night(s) or more, so "
                  "another night changes nothing and this needs a person: %s" % (
                      len(stuck), "" if len(stuck) == 1 else "s", QA_STUCK_NIGHTS,
                      "; ".join("%s (%s, %d nights)" % (d, "; ".join(b["failures"])[:120], qa_stuck_nights(b))
                                for d, b in sorted(stuck.items()))))
    else:
        print("content output gate: nothing blocked")


def _selftest_gate_wait():
    """A wait is recorded as qa_waiting and never as qa_blocked (15 Sep 2026)."""
    import types, sys as _s, io, contextlib
    fake = types.ModuleType("qa")
    fake.WAIT_CHECK = "files readable"
    fake.is_wait = lambda f: bool(f) and all(n == fake.WAIT_CHECK for n, _ in f)
    fake.crossed_record = lambda day, fields, ledger: []      # the crossed-record guard has its own tests
    fake.crossed_records = lambda day, recs, ledger: []
    fake.card_lines = lambda passed, failures=(): ["ok"]
    real = _s.modules.get("qa")
    state = {}
    try:
        fake.gate = lambda day, ledger=None, files=None: (False, [(fake.WAIT_CHECK, "not readable from this Mac yet")], [])
        _s.modules["qa"] = fake
        saved = globals()["save_state"]; globals()["save_state"] = lambda st: None
        quiet = contextlib.redirect_stdout(io.StringIO())   # the gate's own lines must not land in the selftest's JSON
        with quiet: assert output_gate(2057, {}, state) is None
        assert "qa_waiting" in state["2057"] and "qa_blocked" not in state["2057"], state
        fake.gate = lambda day, ledger=None, files=None: (False, [("full episode file", "0 s")], [])
        with contextlib.redirect_stdout(io.StringIO()): assert output_gate(2058, {}, state) is None
        assert "qa_blocked" in state["2058"] and "qa_waiting" not in state["2058"], state
        fake.gate = lambda day, ledger=None, files=None: (True, [], [("full episode file", "465 s")])
        with contextlib.redirect_stdout(io.StringIO()): assert output_gate(2057, {}, state) == ["ok"] and not state["2057"].get("qa_waiting"), state
        # 21 Sep 2026: an approved day blocked before its rebuild is cleared once the rebuilt files pass
        disk = {"1841": {"verdict": "approved", "task": "t", "qa_blocked": {"at": "2026-09-15T08:44:00", "failures": ["clean Short: 0 s"]}}}
        real_load, real_ledger = globals()["load_state"], watch.load_ledger
        globals()["load_state"] = lambda: disk; watch.load_ledger = lambda: {}
        globals()["save_state"] = lambda st: disk.update(st)
        try:
            with contextlib.redirect_stdout(io.StringIO()): assert recheck_gate(1841)
            assert "qa_blocked" not in disk["1841"] and disk["1841"]["verdict"] == "approved", disk
            fake.gate = lambda day, ledger=None, files=None: (False, [("Learnings clip (clean, for Shorts)", "0 s")], [])
            with contextlib.redirect_stdout(io.StringIO()): assert not recheck_gate(1841)
            assert "qa_blocked" in disk["1841"], "a rebuild that still fails stays blocked, never cleared by the recheck"
            fake.gate = lambda day, ledger=None, files=None: (False, [(fake.WAIT_CHECK, "not readable from this Mac yet")], [])
            with contextlib.redirect_stdout(io.StringIO()): assert not recheck_gate(1841)
            assert "qa_blocked" in disk["1841"] and "qa_waiting" not in disk["1841"], "a wait never swaps a block for a wait nothing retries"
            disk["2059"] = {"verdict": "approved", "task": "t9"}
            with contextlib.redirect_stdout(io.StringIO()): assert not recheck_gate(2059)
            assert disk["2059"] == {"verdict": "approved", "task": "t9"}, "an unblocked card is left exactly as it was on a wait"
        finally:
            globals()["load_state"] = real_load; watch.load_ledger = real_ledger
    finally:
        globals()["save_state"] = saved
        if real is not None: _s.modules["qa"] = real
        else: _s.modules.pop("qa", None)


def _selftest_nothing_asked():
    """Finding 20261013-phase-3-849, back-tested on every with-edits note Kevin has actually left. 2055 and 2107 ask
    for nothing to be changed on their own episode; the other three ask for work on it and must keep the card open."""
    fires = {
        2055: "The timing of when the jingle goes in is not fitting in the gap that I leave when I record. You're doing "
              "it over the first sentence of the actual main body of the vlog. I'm okay to approve these ones, so no "
              "amendments for today, but this feedback needs to be taken into consideration moving forwards. We need to "
              "get that timing right, as it just looks unprofessional otherwise.",
        2107: "Still need to work a little bit on the stabilisation of the editing, but this is just about passable, so "
              "we'll let this one through. We just need to check this again in future.",
    }
    holds = {
        1841: "Happy to proceed, but the episodes 2195 and 2051 had multiple duplications published on YouTube and all "
              "the social media channels. I had to go through and manually delete them all, but we need to look at why "
              "this happened, as it cannot happen again.",
        2090: "This is all good, but I'm fairly sure there'll be a summary video. It might have been an episode where "
              "the weather was so cold the camera cut out before I could do the summary video. I may have done the "
              "summary video on the next day. Can you check the raw footage for the day this was recorded and the day "
              "after to see whether you can find the summary video? It's very seldom I'd forget to do that, so if you "
              "can just check that for me, that would be great.",
        2194: "I think this is good now. We just need to ensure that the YouTube link is put into the copy and there are "
              "no placeholders that are not correctly populated with the correct information. If that's done, you can "
              "upload it to this and confirm when it's done.",
    }
    for day, note in fires.items():
        assert nothing_asked_of_this_episode(note), "%d asks for nothing on its own episode" % day
    for day, note in holds.items():
        assert not nothing_asked_of_this_episode(note), "%d asks for work on its own episode" % day
    # One ask anywhere in the note refuses it, whatever else the note says.
    assert not nothing_asked_of_this_episode(fires[2107] + " Please re-render it.")
    # Both halves are required: a let-through with no forward-looking half is an ordinary approval note.
    assert not nothing_asked_of_this_episode("Let this one through.")
    assert not nothing_asked_of_this_episode("We need to check this again in future.")
    assert not nothing_asked_of_this_episode("") and not nothing_asked_of_this_episode(None)


def selftest():
    _selftest_gate_wait()
    _selftest_nothing_asked()
    full = {"id": "recF", "fields": {"Record Status": STATUS_READY, "Video Edited URL": "https://drive/full", "Thumbnail URL": "https://drive/thumb",
                                     "Reframed Video URL": "https://drive/lfmd", "Summary Video URL": "https://drive/sum",
                                     "YouTube Copy": "yt words", "Blog Copy": "blog words", "Notes": "copy written; review: Threads copy 512 chars"}}
    lfmd = {"id": "recL", "fields": {"LinkedIn Copy": "li words", "Threads Copy": "th words"}}
    short = {"id": "recS", "fields": {"Facebook Reels Copy": "fb words"}}
    assert is_ready(full["fields"]) and not is_ready({**full["fields"], "Thumbnail URL": ""}) and not is_ready({**full["fields"], "Record Status": "New Upload"})
    # 28 Sep 2026: every page read, carded days skipped before the limit, oldest first
    pages = [{"records": [{"fields": {"Content Name": "Episode 2080 x"}}, {"fields": {"Content Name": "Episode 2072 x"}}], "offset": "o1"},
             {"records": [{"fields": {"Content Name": "Episode 2076 x"}}, {"fields": {"Content Name": "Episode 2073 x"}}]}]
    seen, real_air = [], watch._airtable
    watch._airtable = lambda method, url, *a, **k: (seen.append(url), pages[len(seen) - 1])[1]
    try: got = pending(2, state={"2072": {"task": "t"}})
    finally: watch._airtable = real_air
    assert got == [2073, 2076], got
    assert len(seen) == 2 and "offset=o1" in seen[1], seen
    seen = []
    watch._airtable = lambda method, url, *a, **k: (seen.append(url), pages[len(seen) - 1])[1]
    try: got = pending(2, state={"2072": {"task": "t"}, "2073": {"qa_blocked": {"failures": ["x"]}}})
    finally: watch._airtable = real_air
    assert got == [2076, 2080], "a blocked day goes behind the new ones: %r" % got
    name, desc, out = build_card(2225, full, lfmd, short, "RECORD IT ONCE / AI WORKS FOREVER")
    assert name == 'CONTENT: Publish Episode 2225 of Diary of a Runpreneur - RECORD IT ONCE / AI WORKS FOREVER', name
    first = out.split("\n")[0]
    assert first.startswith('Publish Episode 2225 of Diary of a Runpreneur "RECORD IT ONCE / AI WORKS FOREVER": the full episode to YouTube'), first
    assert out.rstrip().split("\n")[-1].startswith(CLOSING), "must end with the closing line the queue reads"
    assert "UNLISTED" in closing_line("test") and "DRAFTS" in closing_line("test") and "06:00" in closing_line("live") and closing_line("live").startswith(CLOSING)
    for s in ("https://drive/full", "https://drive/lfmd", "https://drive/sum", "https://drive/thumb", "yt words", "blog words", "li words", "th words", "fb words",
              "Youtube Full Post", "Rules check flagged: Threads copy 512 chars"):
        assert s in out, s
    assert ("Nothing reaches a public feed" in out) == (publish_mode() != "live"), "the closing line follows the engine's mode (live since 8 Sep 2026)"
    assert "Nothing is published until you approve" in desc
    import inspect; src = inspect.getsource(refresh_card)
    assert 'if e.get("verdict") == "changes" and not receipt:' in src and 'for k in ("verdict", "outcome", "synced", "feedback"): e.pop(k, None)' in src, "a sent-back card needs a receipt and forgets the old verdict once resubmitted (9 Sep 2026)"
    _, _, outp = build_card(2225, full, lfmd, short, "A / B", ["Camera pans (the engine saw you point and heard you talk about the surroundings):", "- 4:13, to the right of you for 4 s: \"over there at the sun setting\""])
    assert "Camera pans" in outp and outp.index("Camera pans") < outp.index("Where it goes if you approve"), "pans are listed before the destinations"
    _, _, out2 = build_card(2226, {"id": "x", "fields": {"Video Edited URL": "u", "Thumbnail URL": "t", "YouTube Copy": "y"}})
    assert "no teaser clip was recorded" in out2 and "no clip" in out2 and "No copy written yet." in out2 and "nothing flagged" in out2
    assert task_name(2226) == "CONTENT: Publish Episode 2226 of Diary of a Runpreneur"
    assert headline_for(2225, {"a.insv": {"episode": 2225, "thumb_lines": ["KIDS CAN'T FIND", "WORK TRY THIS", "claude"]}}) == "KIDS CAN'T FIND / WORK TRY THIS"
    assert headline_for(2225, {"a.insv": {"episode": 2224}}) == ""
    p, v = verdict_patch("Approved as-is", "", "2026-09-04T08:10:00.000Z"); assert p["Record Status"] == STATUS_APPROVED and v == "approved" and "2026-09-04" in p["Notes"]
    p, v = verdict_patch("Rejected", "Not this one", None); assert v == "rejected" and p["Feedback"] == "Not this one" and "Record Status" not in p
    p, v = verdict_patch("Changes requested", "Shorter title", None); assert v == "changes" and p["Feedback"] == "Shorter title"
    assert TASK_TYPE == "Drafting"
    _, _, outp2 = build_card(2225, full, lfmd, short, "A / B", None, ["Checks the engine ran:", "- jingle: 7.0 s"])
    assert "- jingle: 7.0 s" in outp2 and outp2.index("- jingle: 7.0 s") < outp2.index(CLOSING), "the proof block sits just before the closing line"
    assert "YouTube content rating: approving this card also tells YouTube" in outp2 and "controversial issues" in outp2 and outp2.index("YouTube content rating") < outp2.index(CLOSING), "the card says what approving declares to YouTube"
    import inspect as _iq; rc = _iq.getsource(raise_card); rf = _iq.getsource(refresh_card)
    assert "output_gate(day, ledger, state, recs)" in rc and rc.index("output_gate(") < rc.index("build_card(") and "output_gate(day, ledger, state, recs)" in rf, "no card, new or refreshed, without the output gate"
    assert "qa_blocked" in _iq.getsource(report)
    _selftest_session_text_gate()
    print(json.dumps({"checks": 19, "failed": []}))


def _selftest_session_text_gate():
    """24 Sep 2026: copy carrying a session's close-out block blocks the card, driven through output_gate itself."""
    import qa
    global save_state
    real_gate, real_save = qa.gate, save_state
    qa.gate = lambda day, ledger=None, files=None: (True, [], [("jingle", "7.0 s")])
    save_state = lambda st: None
    try:
        st = {}
        leaked = {"Long Form Video": {"fields": {"Podcast Copy": "Day 2066.\n\n---\n\nCLOSE-OUT\n\nSafe to close? Yes"}}}
        import contextlib, io
        with contextlib.redirect_stdout(io.StringIO()) as said: blocked = output_gate(2066, {}, st, leaked)
        assert blocked is None and "BLOCKED" in said.getvalue(), "leaked copy must block the card, and say so"
        assert "copy holds session text" in st["2066"]["qa_blocked"]["failures"][0] and "qa_waiting" not in st["2066"], st
        clean = {"Long Form Video": {"fields": {"Podcast Copy": "Day 2067. I ran at midnight."}}}
        st2 = {}
        assert output_gate(2067, {}, st2, clean) is not None and "2067" not in st2, "clean copy passes"
        no_copy = {"Long Form Video": {"fields": {"Summary Video URL": "https://drive/s", "Reframed Video URL": "https://drive/l"}},
                   "Short Form Video": {"fields": {"TikTok Copy": ""}}, "Learnings From My Diary": {"fields": {"TikTok Copy": "Day 2069."}}}
        st3 = {}
        with contextlib.redirect_stdout(io.StringIO()): assert output_gate(2069, {}, st3, no_copy) is None, "a teaser with no copy holds the card"
        assert st3["2069"]["qa_blocked"]["failures"] == ["copy missing: Short Form Video has its clip but no copy yet; the nightly copy step writes it"], st3
    finally:
        qa.gate, save_state = real_gate, real_save


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("mode"); ap.add_argument("--day", type=int, default=0); ap.add_argument("--pending", action="store_true"); ap.add_argument("--receipt", default=None, help="refresh: file of '- <his point> → <what changed>' lines after Kevin sent the card back")
    ap.add_argument("--limit", type=int, default=2); ap.add_argument("--dry-run", action="store_true")
    a = ap.parse_args()
    if a.mode == "selftest": selftest()
    elif a.mode == "card": raise_card(a.day, dry_run=True)
    elif a.mode == "run":
        if a.pending:
            if run_pending(a.limit, dry_run=a.dry_run): raise SystemExit(1)   # every other day was still tried first
        elif a.day: raise_card(a.day, dry_run=a.dry_run)
        else: print("approval: nothing ready for a card")
    elif a.mode == "sync": sync()
    elif a.mode == "refresh": refresh_card(a.day, a.receipt)
    elif a.mode == "report": report()
    else: raise SystemExit("usage: approval.py run --pending [--limit N] [--dry-run] | run --day N | card --day N | refresh --day N | sync | report | selftest")
