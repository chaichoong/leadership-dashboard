#!/usr/bin/env python3
"""Content Engine R2/R3/R5: turn ONE pulled raw clip into the three Runpreneur outputs.

For each clip the watch has pulled (ledger status "pulled"):
  1. transcribe with local whisper.cpp (R3); a clip with no real speech is B-roll: marked and
     skipped, never written up (Kevin's rule: never write copy from an empty transcript)
  2. work out WHICH episode it is: the date-based day (1 Jun 2020 = day 1) checked against the
     day Kevin says in his intro, with the catch-up rule (watch.resolve_episode)
  3. render the 16:9 and 9:16 masters with stab.py (gyro horizon lock, whole body), then
     captions and banners with overlays.py -> Full, LFMD, Summary (R2)
  4. copy the outputs to the edited Drive folder <hundreds>/<episode>/ and write the Drive links,
     the transcript and the status onto the episode record (R5)
  5. delete the local raw copy and mark the ledger "rendered"

Usage:
  render.py run [--limit N] [--keep]        # process pulled clips, oldest first
  render.py one CLIP.insv --day N [--out DIR] # render a clip by hand (no Airtable, no Drive)
  render.py selftest
"""
import argparse, datetime as dt, hashlib, json, math, os, re, shutil, subprocess, sys, tempfile, time, urllib.parse

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import watch  # noqa: E402
import overlays  # noqa: E402
import thumbnail  # noqa: E402

FFMPEG = os.path.expanduser("~/tools/bin/ffmpeg")
WHISPER = os.path.expanduser("~/tools/whisper.cpp/main")
WHISPER_MODEL = os.path.expanduser("~/tools/whisper.cpp/models/ggml-base.en.bin")
EDITED_ROOT = os.path.expanduser("~/Library/CloudStorage/GoogleDrive-kevin@runpreneur.org.uk/Shared drives/Marketing/Runpreneur/Runpreneur Edited Video")
MIN_TRANSCRIPT_CHARS = 50
TEASER_MAX_SECONDS = 150   # Kevin records a short teaser (the Summary) and a long episode (Full + LFMD) each day
RECIPE = {   # docs/content-engine-360.md, Kevin-approved 2 Sep 2026; one angle for the whole clip (3 Sep)
    "16:9": ["--proj", "sg", "--dfov", "250", "--tilt", "11", "--level", "--blend", "0.6", "--size", "1920x1080", "--no-raise-cut"],
    "9:16": ["--proj", "sg", "--dfov", "215", "--tilt", "9", "--level", "--blend", "0.6", "--size", "1080x1920", "--no-raise-cut"],
}
STATUS_DONE = "Optimisation and Design Done"
# The 8 second branded intro Ericamae inserted by hand (SOP: "Intro + Subtitle"). Same rule as her app:
# after Kevin's sign-off line, else before "welcome back", else at the very start.
INTRO_CLIP = os.path.join(EDITED_ROOT, "Vlog Intro", "runprenuer-intro_clip.mp4")
INTRO_LOCAL = os.path.join(os.path.dirname(watch.LEDGER), "intro_clip.mp4")   # one API copy; the mount lied twice (10 Sep 2026). PR #399 deleted this line and left four uses: every long render died with NameError on 13-14 Sep 2026
INTRO_SIGNOFF_RE = re.compile(r"keep on (?:watching|listening)|hope you find (?:it|this) useful|stay with me|let'?s go\b", re.I)
WELCOME_RES = [re.compile(r"welcome back to (?:consecutive )?day", re.I), re.compile(r"consecutive day", re.I)]   # in the app's order
INTRO_SEARCH_FRACTION = 0.35    # the sign-off lives in the cold open; a "let's go" at 80% is not it
INTRO_TRIM_START = 1.0          # Kevin, 4 Sep 2026: the jingle's first second (black, then an indoor shot in a dark top) is cut
CUT_THRESHOLDS_DB = (-35, -30, -25, -20)   # studio-quiet first; a windy road needs -20 before the pause shows
CUT_PAUSE_MIN = 0.5             # a pause between sentences, not a gap between words
CUT_LEAD = 0.15                 # seconds of the pause kept after the last word before the jingle
QUIET_PAD = 0.35                # how far either side of the sign-off/welcome boundary the gap is looked for
QUIET_RISE_DB = 6.0             # the gap runs while the level stays within this of its quietest frame


def flat_captions(segments):
    """The caption chunks as one string, with a mapper from character position back to clip time. Whisper's
    five-word chunks split the sign-off in half ("keep on listening, hope" / "you find it useful."), so the
    phrases are matched across the join and the time interpolated inside the chunk that carries the match."""
    text = ""; spans = []
    for a, b, t in segments:
        t = (t or "").strip()
        if not t: continue
        if text: text += " "
        spans.append((len(text), len(text) + len(t), a, b))
        text += t
    def when(pos):
        if not spans: return 0.0
        for c0, c1, a, b in spans:
            if pos <= c1:
                if pos <= c0: return a
                return a + (b - a) * ((pos - c0) / float(max(c1 - c0, 1)))
        return spans[-1][3]
    return text, when


def intro_window(segments, duration=None):
    """(start, end) of the gap Kevin leaves between his cold-open sign-off and "welcome back to day N".
    The sign-off taken is the LAST one before the welcome: on 2057 he says "keep on listening" and then
    "hope you find it useful", and the jingle belongs after the second (Kevin, 10 Sep 2026)."""
    if not segments: return None
    limit = (duration or segments[-1][1]) * INTRO_SEARCH_FRACTION
    segs = [s for s in segments if s[0] <= limit] or segments[:1]
    text, when = flat_captions(segs)
    if not text: return None
    we_pos = None
    for rx in WELCOME_RES:
        m = rx.search(text)
        if m: we_pos = m.start(); break
    so_pos = None
    for m in INTRO_SIGNOFF_RE.finditer(text):
        if we_pos is not None and m.end() > we_pos: break
        so_pos = m.end()
    if so_pos is None and we_pos is None: return None
    so = when(so_pos) if so_pos is not None else max(0.0, when(we_pos) - 1.0)
    we = when(we_pos) if we_pos is not None else so + 1.0
    if we <= so: we = so + 1.0
    return (round(so, 2), round(we, 2))


def loudness(video, start, length, frame=0.05):
    """[(t, dB)] for the audio in [start, start+length], one reading per `frame` seconds."""
    r = subprocess.run([FFMPEG, "-v", "error", "-ss", "%.3f" % start, "-t", "%.3f" % length, "-i", video, "-map", "0:a:0",
                        "-af", "astats=metadata=1:reset=1:length=%.3f,ametadata=print:key=lavfi.astats.Overall.RMS_level:file=-" % frame,
                        "-f", "null", "-"], capture_output=True, text=True)
    out = []
    for t, v in re.findall(r"pts_time:([\d.]+)[\s\S]{0,150}?RMS_level=(-?[\d.]+|-inf)", r.stdout):
        out.append((start + float(t), -120.0 if v == "-inf" else float(v)))
    return out


def quiet_point(video, w0, w1, pad=QUIET_PAD):
    """The quietest moment between the sign-off and the welcome, as (cut, resume). Road noise, wind and
    breathing mean the gap is rarely silent, so the quietest FRAME is found and then widened while the
    level stays within QUIET_RISE_DB of it: that pair of times is the gap Kevin leaves."""
    a0 = max(0.0, w0 - pad); length = max(0.3, (w1 + pad) - a0)
    rows = loudness(video, a0, length)
    if len(rows) < 4: return None
    lo = min(range(len(rows)), key=lambda i: rows[i][1])
    floor = rows[lo][1] + QUIET_RISE_DB
    i = lo
    while i > 0 and rows[i - 1][1] <= floor: i -= 1
    j = lo
    while j < len(rows) - 1 and rows[j + 1][1] <= floor: j += 1
    g0, g1 = rows[i][0], rows[j][0]
    cut = g0 + min(CUT_LEAD, max(0.0, (g1 - g0) / 2))
    return round(cut, 2), round(max(cut, g1), 2)


def pick_cut(sils, w0, w1):
    """A real silence inside the gap, when there is one: the longest that overlaps [w0, w1]."""
    hits = [(s, e) for s, e in sils if e >= w0 - 0.4 and s <= w1 + 0.4 and e - s >= CUT_PAUSE_MIN]
    if not hits: return None
    s, e = max(hits, key=lambda se: se[1] - se[0])
    return round(max(s, max(0.0, w0 - 0.4)) + CUT_LEAD, 2), round(max(s + CUT_LEAD, e - 0.2), 2)


def silences(video, start, length, db):
    """ffmpeg silencedetect over [start, start+length] at `db`, as [(abs_start, abs_end)]."""
    r = subprocess.run([FFMPEG, "-v", "info", "-ss", "%.3f" % start, "-t", "%.3f" % length, "-i", video, "-af",
                        "silencedetect=n=%ddB:d=%.2f" % (db, 0.2), "-f", "null", "-"], capture_output=True, text=True)
    starts = [float(x) for x in re.findall(r"silence_start: ([\d.]+)", r.stderr)]
    ends = [float(x) for x in re.findall(r"silence_end: ([\d.]+)", r.stderr)]
    return [(start + s, start + (ends[i] if i < len(ends) else start + length)) for i, s in enumerate(starts)]


def find_pause(video, segments, duration=None):
    """(cut, resume): where the jingle goes and where speech starts again. The window is the gap between
    Kevin's cold-open sign-off and his "welcome back"; inside it a real silence wins, otherwise the quietest
    quarter-second. (0, 0) when neither phrase is in the opening, so the jingle leads the episode."""
    win = intro_window(segments, duration)
    if not win: return 0.0, 0.0
    w0, w1 = win
    for db in CUT_THRESHOLDS_DB:
        got = pick_cut(silences(video, max(0.0, w0 - 1.0), (w1 - w0) + 2.0, db), w0, w1)
        if got: return got
    got = quiet_point(video, w0, w1)
    if got: return got
    return round(w0, 2), round(w1, 2)


CUT_OVERRIDE_MAX_S = 300.0      # the jingle goes in the cold open; a figure past 5 minutes is a typo, not a timestamp


def check_cut_override(at, duration, day):
    """Kevin's own jingle timestamp, checked before it is rendered at. Raises SystemExit naming what is wrong.

    Findings 20261018-ceo-memory-sweep-973 and 20261025-phase-3-1077. find_pause() is deterministic, so a day
    sent back for the jingle landing in the wrong place re-renders to exactly the same cut: 2100 came back three
    nights running (15, 16, 17 Oct 2026) and 2113 again on 25 Oct, each time with a figure in the note that
    nothing could act on. This is the door for that figure. It is held to bounds the way check_lfmd_window holds
    a hand-read Learnings window, so a typo can never put the jingle outside the episode."""
    try:
        want = float(at)
    except (TypeError, ValueError):
        raise SystemExit("episode %s: the jingle cut %r is not a number of seconds" % (day, at))
    if not math.isfinite(want):
        raise SystemExit("episode %s: the jingle cut %r is not a finite number of seconds" % (day, at))
    if want < 0:
        raise SystemExit("episode %s: a jingle cut of %.2f s is before the start of the episode" % (day, want))
    if want > CUT_OVERRIDE_MAX_S:
        raise SystemExit("episode %s: a jingle cut of %.2f s is past the %.0f s cold open, so it is a typo, not a "
                         "timestamp" % (day, want, CUT_OVERRIDE_MAX_S))
    if duration and want > duration - 2.0:
        raise SystemExit("episode %s: a jingle cut of %.2f s leaves under 2 s of a %.1f s episode after it"
                         % (day, want, duration))
    return round(want, 2)


def cut_with_override(at, resume, override, duration, day):
    """(cut, resume, how). Kevin's figure wins over the detector and keeps the gap length the detector measured,
    so the podcast still has the same pause taken out of it. 'how' goes on the ledger and on his card, because a
    cut nobody can tell the provenance of is the thing that let this bounce four times."""
    if override is None or override == "":
        return at, resume, "detector"
    want = check_cut_override(override, duration, day)
    gap = max(0.0, round(float(resume or 0.0) - float(at or 0.0), 2))
    return want, round(want + gap, 2), "operator"


def clip_caption_at(srt_text, at):
    """The caption carrying the sign-off must end where the jingle goes in, not run on past it: with the
    cut tightened the burned caption would otherwise still be on screen after the jingle."""
    if at <= 0.05: return srt_text
    out = []
    for blk in srt_text.strip().split("\n\n"):
        lines = blk.strip().split("\n")
        if len(lines) >= 3 and " --> " in lines[1]:
            a, b = lines[1].split(" --> ")
            sa, sb = watch_ts(a.strip()), watch_ts(b.strip())
            if sa < at < sb: lines[1] = "%s --> %s" % (a.strip(), srt_ts(at))
        out.append("\n".join(lines))
    return "\n\n".join(out) + "\n"


def podcast_filter(at, resume):
    """The podcast has no jingle: the pause between the sign-off and the welcome is simply removed."""
    if resume <= at + 0.05: return None
    return ("[0:a]atrim=0:%.3f,asetpts=PTS-STARTPTS[a];[0:a]atrim=%.3f,asetpts=PTS-STARTPTS[b];[a][b]concat=n=2:v=0:a=1[out]" % (at, resume))


def media_seconds(path):
    try:
        return float(subprocess.run([os.path.expanduser("~/tools/bin/ffprobe"), "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", path],
                                    capture_output=True, text=True, timeout=60).stdout.strip() or 0)
    except Exception:
        return 0.0


def intro_clip():
    """The jingle from a LOCAL copy fetched once through the Drive API. On 9 and 10 Sep 2026 the mounted copy
    handed ffmpeg an empty stream at night: episodes 2055 and 2056 shipped with no jingle while every step
    reported ok. The mount is only a fallback, and a copy that ffprobe cannot read is thrown away."""
    if os.path.exists(INTRO_LOCAL) and media_seconds(INTRO_LOCAL) > INTRO_TRIM_START + 1: return INTRO_LOCAL
    try:
        import drive_api
        fid = drive_api.folder_id(drive_api.EDITED_PATH + ["Vlog Intro"])
        hits = [f for f in drive_api.list_folder(fid) if f.get("name") == os.path.basename(INTRO_CLIP)]
        if hits:
            tmp = INTRO_LOCAL + ".part"
            if os.path.exists(tmp): os.remove(tmp)
            drive_api.download(hits[0]["id"], tmp, size=int(hits[0].get("size") or 0) or None)
            if media_seconds(tmp) > INTRO_TRIM_START + 1: os.replace(tmp, INTRO_LOCAL); return INTRO_LOCAL
            os.remove(tmp)
    except Exception as ex:
        print("intro: Drive API copy failed (%s); using the mounted clip" % str(ex)[:120], file=sys.stderr)
    if os.path.exists(INTRO_CLIP) and media_seconds(INTRO_CLIP) > INTRO_TRIM_START + 1: return INTRO_CLIP
    raise SystemExit("intro clip unreadable: neither %s nor %s plays" % (INTRO_LOCAL, INTRO_CLIP))


def insert_intro(full_path, at, out_path, intro=None):
    """Splice the intro into the finished (captioned) full episode at `at` seconds. Re-encodes once with the
    hardware encoder; the intro is scaled to the episode's frame and both audio tracks are made alike.
    The output must be longer than the input by the jingle, or the render fails here rather than shipping
    a jingle-less episode that reads ok (2055 and 2056, 10 Sep 2026)."""
    intro = intro or intro_clip()
    if not os.path.exists(intro): raise SystemExit("intro clip missing: " + intro)
    probe = subprocess.run([os.path.expanduser("~/tools/bin/ffprobe"), "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height,r_frame_rate",
                            "-of", "csv=p=0", full_path], capture_output=True, text=True).stdout.strip().split(",")
    w, h, fps = int(probe[0]), int(probe[1]), probe[2]
    au = "aformat=sample_rates=48000:channel_layouts=stereo,asetpts=PTS-STARTPTS"
    iv = "[1:v]trim=start=%.2f,scale=%d:%d:force_original_aspect_ratio=decrease,pad=%d:%d:(ow-iw)/2:(oh-ih)/2,fps=%s,format=yuv420p,setpts=PTS-STARTPTS[iv];[1:a]atrim=start=%.2f,%s[ia]" % (INTRO_TRIM_START, w, h, w, h, fps, INTRO_TRIM_START, au)
    if at <= 0.05:
        fc = iv + ";[0:v]setpts=PTS-STARTPTS[bv];[0:a]%s[ba];[iv][ia][bv][ba]concat=n=2:v=1:a=1[v][a]" % au
    else:
        fc = (iv + ";[0:v]trim=0:%.3f,setpts=PTS-STARTPTS[av];[0:a]atrim=0:%.3f,%s[aa];[0:v]trim=%.3f,setpts=PTS-STARTPTS[bv];[0:a]atrim=%.3f,%s[ba];"
              "[av][aa][iv][ia][bv][ba]concat=n=3:v=1:a=1[v][a]") % (at, at, au, at, at, au)
    r = subprocess.run([FFMPEG, "-v", "error", "-y", "-i", full_path, "-i", intro, "-filter_complex", fc, "-map", "[v]", "-map", "[a]",
                        "-c:v", "h264_videotoolbox", "-b:v", "10M", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "160k", "-movflags", "+faststart", out_path],
                       capture_output=True, text=True)
    if r.returncode != 0: raise SystemExit("intro insert failed: " + r.stderr[-300:])
    check_intro_length(full_path, out_path, intro)
    return out_path


def check_intro_length(src, out, intro):
    """The proof the jingle is in: out = src + (intro - trim), within a second. Missing frames from a flaky
    input do not fail ffmpeg; they fail here."""
    want = media_seconds(src) + max(0.0, media_seconds(intro) - INTRO_TRIM_START)
    got = media_seconds(out)
    if got < want - 1.0:
        raise SystemExit("intro insert produced %.1f s but %.1f s was expected (%.1f s of jingle missing): %s" % (got, want, want - got, out))


def podcast_audio(captioned_path, out_mp3, at=0.0, resume=0.0):
    """The podcast is the episode's sound WITHOUT the jingle (Kevin, 4 Sep 2026), the pause after the
    sign-off cut out so it runs straight into the episode."""
    fc = podcast_filter(at, resume)
    args = (["-filter_complex", fc, "-map", "[out]"] if fc else ["-vn"])
    r = subprocess.run([FFMPEG, "-v", "error", "-y", "-i", captioned_path] + args + ["-c:a", "libmp3lame", "-b:a", "128k", "-ar", "44100", out_mp3], capture_output=True, text=True)
    if r.returncode != 0: raise SystemExit("podcast audio failed: " + r.stderr[-300:])
    return out_mp3


# ---------- pure helpers ----------

def hundreds_folder(day):
    """Episode 2225 -> '2201-2300' (the edited folder's existing convention)."""
    lo = ((day - 1) // 100) * 100 + 1
    return "%d-%d" % (lo, lo + 99)


def output_names(day):
    """The _YT pair (Kevin, 9 Sep 2026, after 2054 showed two sets of captions on YouTube): the full episode and the
    Short WITHOUT burnt-in captions, each with its caption file, for the direct YouTube upload. The socials keep the
    burnt-in versions."""
    return {"full": "Episode_%d_Full_Episode.mp4" % day, "lfmd": "Ep%d_LFMD.mp4" % day, "summary": "Ep%d_Summary.mp4" % day, "podcast": "Ep%d_Podcast.mp3" % day,
            "full_yt": "Episode_%d_Full_Episode_YT.mp4" % day, "full_srt": "Episode_%d_Full_Episode_YT.srt" % day,
            "lfmd_yt": "Ep%d_LFMD_YT.mp4" % day, "lfmd_srt": "Ep%d_LFMD_YT.srt" % day}


INTRO_SECONDS_FALLBACK = 7.0    # the jingle clip is 8.0 s (ffprobe, 9 Sep 2026) minus INTRO_TRIM_START


def intro_seconds(intro=None):
    """How much the jingle pushes later captions back, read from the clip; the measured constant when the mount is off."""
    intro = intro or INTRO_CLIP
    try:
        out = subprocess.run([os.path.expanduser("~/tools/bin/ffprobe"), "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", intro],
                             capture_output=True, text=True, timeout=60).stdout.strip()
        d = float(out) - INTRO_TRIM_START
        return d if d > 0 else INTRO_SECONDS_FALLBACK
    except Exception:
        return INTRO_SECONDS_FALLBACK


def shift_after(srt_text, at, delta):
    """Caption cues at or after `at` seconds move later by `delta`: the YouTube caption file must line up with the
    episode once the jingle has been spliced in at `at`. Cues before the cut are untouched."""
    out = []
    for blk in srt_text.strip().split("\n\n"):
        lines = blk.split("\n")
        if len(lines) >= 2 and "-->" in lines[1]:
            a, _, b = lines[1].partition("-->")
            sa, sb = _srt_seconds(a.strip()), _srt_seconds(b.strip())
            if at > 0.05 and sa >= at - 0.05: sa, sb = sa + delta, sb + delta
            elif at <= 0.05: sa, sb = sa + delta, sb + delta
            lines[1] = "%s --> %s" % (srt_ts(sa), srt_ts(sb))
        out.append("\n".join(lines))
    return "\n\n".join(out) + "\n"


def _srt_seconds(ts):
    h, m, rest = ts.split(":"); sec, _, ms = rest.partition(",")
    return int(h) * 3600 + int(m) * 60 + int(sec) + (int(ms) if ms else 0) / 1000.0


def title_from_transcript(text):
    """Two short banner lines from the 'today's episode I talk about X' sentence, else a fallback."""
    m = re.search(r"talk(?:ing)?\s+(?:all\s+)?about\s+(.{12,160}?)(?:[.,;]|\s+so\b|\s+and\b|\s+which\b|$)", text, re.I)
    if not m: return "DIARY OF A|RUNPRENEUR"
    words = m.group(1).strip().split()
    words = [w for w in words if w.lower() not in ("how", "you", "can", "your", "the", "a", "an", "to", "of")][:7] or words[:6]
    mid = (len(words) + 1) // 2
    return " ".join(words[:mid]).upper() + "|" + " ".join(words[mid:]).upper()


# Whisper mishears the phrase: "learning through my diary" (2195), "the learnings from my diet" (2054, Kevin 9 Sep 2026:
# "you need to have a little bit of flexibility... pretty much every day I do the learnings from my diary").
# learn*/lesson* + a joining word + my/the + any word starting dia/die/dai (diary, diaries, diet, dairy).
# "Learnings from my diary" as whisper hears it: learnings/lessons/latest/learning ... from/in/for my diary (2056, 10 Sep 2026: "the latest in my diary")
# "diary" is the word the whole Learnings section hangs off, and whisper.cpp base.en keeps mis-hearing it. The
# mis-hearings are only ever accepted in the TIGHT context (learn... + from/for + a/my/the/our + the word), never in
# the loose first alternative, because "dive" and "diet" are ordinary words he uses: this very episode says "when you
# dive deeper into it". Measured 18 Sep 2026 over all 295 stored transcripts: adding "iv" gains exactly 10 matches
# and every one is a real Learnings line ("learnings from my dive", "learning from a diver"). Zero false positives.
LFMD_START_RE = re.compile(r"(?:\w+\s+)?(?P<prep>from|for|of|through|in|to)\s+(?P<det>my|the)\s+d(?:ia|ie|ai)\w*\b(?!\s+of\s+(?:a|an|the)\b(?!\s+day\b))"
                           r"|(?:learn\w*|lesson\w*)(?:\s+\w+){0,2}\s+(?:for|of)\s+(?:today|the day)"
                           # 2060 (17 Sep 2026): he said "the learning from my diary today", whisper wrote "the learning from a diet today"
                           # 2062 (18 Sep 2026): "the learning for my diary is there" -> "the learning for my dive is there". The section
                           # was skipped, and because the near-miss guard below did not cover it either, the card reached Kevin with no
                           # Learnings clip and no warning. The same mis-hearing had already cost 1964, 2032, 2033, 2042 and 2043.
                           # 2073 (27 Sep 2026): "the learnings of my dive today". "of" takes my/the/our only: "learned of a diver" is not it.
                           # The "of a" guard sits on the "of" route only: "the learnings from my diary of the day" is a real line.
                           r"|learn\w*\s+(?:(?:from|for)\s+(?:a|my|the|our)\s+d(?:ia|ie|ai|iv)\w*|of\s+(?:my|the|our)\s+d(?:ia|ie|ai|iv)\w*\b(?!\s+of\s+(?:a|an|the)\b(?!\s+day\b)))"
                           # 2081 (1 Oct 2026): "So the next thing for my dive for today is": no "learn" in front, so the tight
                           # route above missed it, and the clip was cut from "kind of my diary, so to speak" at 1:23 instead
                           # (Kevin: "you've clipped the wrong section"). "dive" also counts between from/for + my and "today".
                           # Only dive/diver/dives: "for my dividends today" is not it. Measured 2 Oct 2026 over the 306
                           # episode transcripts on the records: the clip start moves on one episode, 2081.
                           r"|(?:from|for)\s+my\s+dive[rs]?\s+(?:for\s+)?today"
                           # 2087 (6 Oct 2026): "the learnings from my diary today" came out as "learning from an hour
                           # today". "an hour" shares no letter with diary, so no d(ia|ie|ai|iv) route can reach it and
                           # the section was skipped; Kevin sent the card back naming 6 min 25 s, and the captions put it
                           # at 6:21. Only in the tightest context there is: learn.. + from/for + a determiner + hour/our
                           # + today, because "hour" is an ordinary word. Measured 7 Oct 2026 over the 49 stored episode
                           # transcripts: one match, episode 2087, and "hour(s)/our(s) today" appears nowhere else in the
                           # set at all. The clip start moves on one episode, 2087.
                           r"|learn\w*\s+(?:from|for)\s+(?:a|an|my|the|our)\s+(?:hour|our)s?\s+(?:today|the\s+day)"
                           # 1799 (16 Oct 2026, finding 20261016-phase-3-936): "the learnings from my diary today"
                           # came out as "learning from a day today". "day" shares only the d with diary, so no
                           # d(ia|ie|ai|iv) route reaches it, and the episode was blocked for the fixer lane with no
                           # section found at all. Same tightest context as the "hour" route above: learn.. + from/for
                           # + a determiner + day(s) + today/the day, because "day" is the commonest word in this show.
                           # Measured 16 Oct 2026 over the 152 stored Runpreneur transcripts: 8 matches, every one a
                           # real Learnings line, and all 8 are episodes where the finder finds NO window today, so no
                           # stored clip moves. Episodes 1799, 1970, 1993, 1996, 2005, 2022, 2025, 2034.
                           r"|learn\w*\s+(?:from|for)\s+(?:a|an|my|the|our)\s+days?\s+(?:today|the\s+day)", re.I)
# The show's own name is "day 2072 of the diary of a Runpreneur". Whisper garbles the tail ("of the diary cover on
# printer", 2072, 27 Sep 2026), so the "of a" guard above cannot be relied on. "of the diary" straight after a day
# number (2072, 2,072, 2072th, then any commas, full stops, ellipses or dashes) is what marks it. "of MY diary" or
# "FROM the diary" is never the show's name, so "the learnings from day 2073 of my diary" still counts (review, 27 Sep 2026).
SHOW_NAME_DAY_RE = re.compile(r"\d,?\d{3}(?:st|nd|rd|th)?[\s.,;:…–—-]*$")
# "this vlog is kind of my diary, so to speak" describes the show; it is not the Learnings line (2081, 1 Oct 2026: it
# was the only match, so it hid the missing section from the output gate). The one case in the stored transcripts.
# "kind" can end the caption before ("...for those kind" | "of my diary so to"), and a real line can carry the same
# filler ("the learnings kind of from my diary"), which still counts (review, 2 Oct 2026).
ASIDE_RE = re.compile(r"(?:kind|sort)\s+of\s", re.I)
ASIDE_LEAD_RE = re.compile(r"\b(?:kind|sort)\W*$", re.I)
LEARN_LEAD_RE = re.compile(r"\b(?:learn\w*|lesson\w*)\W+(?:\w+\W+){0,2}$", re.I)


def is_diary_line(m, text, before=""):
    """Whether this LFMD_START_RE match in text is the diary line: not the show's name, not an aside. before is the
    text in front of text, because the day number and "of the diary" can fall in different caption chunks."""
    show = (m.group("prep") or "").lower() == "of" and (m.group("det") or "").lower() == "the"
    if show and SHOW_NAME_DAY_RE.search(before + " " + text[:m.start("prep")]): return False
    lead = before + " " + text[:m.start()]
    aside = ASIDE_RE.match(m.group(0)) or (re.match(r"of\s", m.group(0), re.I) and ASIDE_LEAD_RE.search(lead))
    return not (aside and not LEARN_LEAD_RE.search(lead))


# THE LAST RESORT, used only when every route above finds nothing (25 Oct 2026, finding 20261011-phase-3-827).
#
# Six literal routes have been added one mis-hearing at a time and the misses keep coming: 11 of the 82 stored
# Runpreneur transcripts on this Mac produce no window at all, and the days behind them do not just lose their own
# clip — a day blocked for the fixer lane keeps its receipt parked, so it re-takes the night's single redo slot and
# starves the queue behind it (2121 on 24 Oct, 2122 on 25 Oct; findings 20261024-phase-3-1059, 20261025-phase-3-1076).
#
# What the 11 misses have in common is NOT the word "diary", which whisper destroys in a different way every time
# ("from my wife", "from a guy", "on my diet", "is for my diocese", "to my day", "experience"). It is the SHAPE of
# the line: a learnings word, a few words of wreckage, then today. So this route matches the shape and ignores the
# wreckage:  learn../lesson../latest  +  up to four words  +  today | the day | this day | day to day.
#
# Two things keep it safe:
#   * It is a FALLBACK. lfmd_matches returns it only when the strict routes yield nothing, so it can never move a
#     clip on a day that already has one. Measured 25 Oct 2026 over all 82 stored transcripts: the 71 days with a
#     window keep exactly the window they have, and 7 of the 11 with none gain one — 2096 ("learning from my wife
#     today"), 2097 ("learning from a guy today"), 2121 ("latest on my diet for this day"), 2129 ("learning
#     experience today"), 2130 ("learnings from a day to day"), 2131 ("learning is for my diocese today") and 2132
#     ("learning to my day today"). Every one is his real Learnings line, read against the transcript by hand, and
#     each day offers exactly ONE candidate, so there is nothing to choose wrongly between.
#   * It only looks in the back of the talk. He says the line at the end, and "what I learned today" said in passing
#     early on is not it. All seven real lines sit between 68% and 88% of the way through.
#
# Still missed, and NOT guessed at here: 2082, 2086, 2095 and 2122, where the line carries no learnings word at all
# ("So the latest word I say"). Those need the positional guess the finding also asks for, which is a separate change
# because it needs a way to mark a window as a guess for the output gate.
# A word may carry an apostrophe ("I've", "it's", curly or straight): until 16 Nov 2026 "the learning somewhere I've
# died for today" (2138) broke the route at "I've" and its card sat blocked on a near miss from 12 Nov.
LFMD_LOOSE_RE = re.compile(r"(?:learn\w*|lesson\w*|latest)\b(?:[\s,]+\w+(?:['\u2019]\w+)*){0,4}[\s,]+(?:today|the\s+day|this\s+day|day\s+to\s+day)\b", re.I)
LFMD_LOOSE_FROM = 0.55                    # how far into the talk the fallback starts looking


def lfmd_loose_matches(text):
    """The shape-only candidates in the back of the talk, in order. Never consulted while a real phrase is found."""
    return [m for m in LFMD_LOOSE_RE.finditer(text) if text and m.start() >= LFMD_LOOSE_FROM * len(text)]


def lfmd_matches(text, before=""):
    """Every 'Learnings from my diary' phrase in text, in order, and the shape-only fallback when there are none.
    One reader, so the cutter (lfmd_window) and the output gate (lfmd_said) can never disagree about whether the
    section is in the episode — two readers of one question is how a correct clip got refused before (2 Oct 2026)."""
    said = [m for m in LFMD_START_RE.finditer(text) if is_diary_line(m, text, before)]
    return iter(said or lfmd_loose_matches(text))


def lfmd_start(text, before=""):
    """The first such phrase, or None."""
    return next(lfmd_matches(text, before), None)


# Between two spoken words: any run of space and of whisper's own notes, which are never his words
# ([BLANK_AUDIO], [inaudible], (wind blowing), (laughing)).
GAP_RE = re.compile(r"(?:\s|\[[^\]]*\]|\([^)]*\))+")


def spoken(text):
    """Text with whisper's noise notes taken out and one space between words. The cutter (lfmd_window) and the output
    gate (qa.py) both read the talk this way, so a note sitting inside the diary line, or inside the show's name,
    cannot make one find a section the other does not (review, 2 Oct 2026)."""
    return GAP_RE.sub(" ", text).strip()


def lfmd_said(text):
    """Whether the diary line is in this text: the output gate's question, asked the way the cutter reads it."""
    return bool(lfmd_start(spoken(text)))
# A near miss: "learn..." followed within four words by something that sounds like diary. When no section is found but
# this is, the output gate refuses the card (qa.py), so a mis-heard Learnings line can never ship silently.
DIARY_NEAR_MISS_RE = re.compile(r"\blearn\w*\W+(?:\w+\W+){0,4}(?:d(?:ia|ie|ai|iv)\w*|dairy|dire)\b(?!\s+of\s+(?:a|an|the|our)\b(?!\s+day\b))", re.I)
# The \b(?!\s+of a) keeps the show's own name out: "day 2056 of the diary of a Runpreneur" turned 2056's teaser into
# an episode render on 10 Sep 2026 (Kevin's review, 13 Sep 2026). "of the day" is let through on all three guards:
# "the learnings of my diary of the day" is his line, and no guard caught it (review, 27 Sep 2026).
SIGNOFF_RE = re.compile(r"thank you as always|stay positive|see you (?:again )?tomorrow", re.I)


def srt_segments(srt_text):
    out = []
    for blk in srt_text.strip().split("\n\n"):
        lines = blk.strip().split("\n")
        if len(lines) < 3 or " --> " not in lines[1]: continue
        a, b = lines[1].split(" --> ")
        out.append((watch_ts(a.strip()), watch_ts(b.strip()), " ".join(lines[2:]).strip()))
    return out


def srt_ts(t):
    ms = int(round(t * 1000)); h, rem = divmod(ms, 3600000); m, rem = divmod(rem, 60000); sec, ms = divmod(rem, 1000)
    return "%02d:%02d:%02d,%03d" % (h, m, sec, ms)


def watch_ts(s):
    h, m, rest = s.split(":"); sec, ms = rest.split(",")
    return int(h) * 3600 + int(m) * 60 + int(sec) + int(ms) / 1000


# The spoken phrase the LAST lfmd_window() call matched the clip's start on. A one-entry box rather than a changed
# return value, because lfmd_window's (start, end) tuple is read in about fifty places and in its own selftests.
# Read it with lfmd_phrase() straight after the lfmd_window() call whose window you are storing.
_LFMD_PHRASE = {}


def lfmd_phrase():
    """The phrase the last lfmd_window() matched the start on, or None when it found no diary line."""
    return _LFMD_PHRASE.get("phrase")


def lfmd_window(segments, min_len=20.0, max_len=180.0):
    """(start, end) of the 'Learnings from my diary' section: from the sentence that names it (the
    LAST such mention, since he may trail it earlier) to the sign-off that follows, or None."""
    # The talk is read as ONE text, the way spoken() reads it, and each phrase is put back on the segment it starts in.
    # Reading a segment with only its neighbour missed "the learning from | a diet today" in one-segment days
    # (2060, 17 Sep 2026) and still missed any line whisper spread over three ("the latest in my | [BLANK_AUDIO] |
    # diary is"), which the output gate, reading the whole text, then refused with nothing to rebuild (2 Oct 2026).
    # The clip starts where it always did: at the LAST word of the phrase from which it still reads as the phrase
    # ("So the learnings | from my diary today" starts on "from"), so no stored episode's clip moves. A later word
    # only counts when the phrase from there is the diary line in its own right: "of my diary" straight after "kind"
    # is an aside, so "the learnings that I kind | of my diary" starts where the line does.
    raw, owner = "", []                         # owner[k]: the segment that character k of the talk came from
    for i, (_, _, t) in enumerate(segments):
        raw += t + " "; owner += [i] * (len(t) + 1)
    text, own, last = "", [], 0                 # the same talk with every gap down to one space, each character still owned
    for g in GAP_RE.finditer(raw):
        text += raw[last:g.start()] + " "; own += owner[last:g.start()] + [owner[g.start()]]; last = g.end()
    text += raw[last:]; own += owner[last:]
    starts, phrases = [], []
    def starts_at(p):
        m = LFMD_START_RE.match(text, p)
        return bool(m) and is_diary_line(m, text)
    for m in lfmd_matches(text):
        words = [m.start() + w.start() for w in re.finditer(r"\b\w", m.group(0))]
        starts.append(own[max(p for p in words if p == m.start() or starts_at(p))])
        phrases.append(" ".join(m.group(0).split()))
    if not starts:
        _LFMD_PHRASE.clear(); return None
    i = starts[-1]
    # The phrase the clip's start was matched ON, kept for the output gate. The gate used to judge the start by its
    # share of the episode (qa.LFMD_EARLIEST_START, 40%), which blocked a correct clip whenever Kevin reached his
    # diary early: 1808's clip starts at 4:30 of an 11:30 episode (39%) and sat behind the gate with no card, and
    # 2112 came back with "I think you might have a rule where you..." (finding 20261019-phase-3-983). A start the
    # finder matched on the spoken phrase needs no share rule: the phrase IS the evidence.
    _LFMD_PHRASE.clear(); _LFMD_PHRASE["phrase"] = phrases[-1]
    start = segments[i][0]
    end = segments[-1][1]
    for a, b, t in segments[i + 1:]:
        if SIGNOFF_RE.search(t):
            end = b; break
    if end - start < min_len: end = min(segments[-1][1], start + min_len)
    if end - start > max_len:   # cut on a sentence boundary, never mid-word
        ends = [b for _, b, _ in segments if start + min_len <= b <= start + max_len]
        end = ends[-1] if ends else start + max_len
    return (round(start, 2), round(end, 2))


def lfmd_closes_talk(segments, window, tail_words=12):
    """True when the Learnings window runs to his sign-off and no more than a few words follow it in the recording.
    The diary section then closes the TALK, however long the recording runs on, and the output gate measures the
    clip's start against the sign-off instead of the clip length (qa.lfmd_position). A sign-off phrase said in the
    middle of the talk has the rest of the talk after it, so it never counts."""
    if not window: return False
    for i, (_, b, t) in enumerate(segments):
        if round(b, 2) == window[1] and SIGNOFF_RE.search(t):
            return len(spoken(" ".join(x[2] for x in segments[i + 1:])).split()) <= tail_words
    return False


def clip_role(duration, has_lfmd):
    """'episode' (Full + LFMD) for the long recording, 'teaser' (Summary) for the short one."""
    if duration > TEASER_MAX_SECONDS or has_lfmd: return "episode"
    return "teaser"


def record_updates(day, links, transcript, reason, clip_name, role="episode"):
    fields = {"Notes": "360 lane rendered %s from %s (%s). %s" % (dt.date.today().isoformat(), clip_name, role, reason)}
    if role == "episode":
        fields["Transcription"] = transcript; fields["Record Status"] = STATUS_DONE
    if links.get("full"): fields["Video Edited URL"] = links["full"]; fields["Subtitled Video URL"] = links["full"]
    if links.get("lfmd"): fields["Reframed Video URL"] = links["lfmd"]
    elif role == "episode": fields["Reframed Video URL"] = None      # never leave an older clip's link on the card (2195, 4 Sep 2026)
    if links.get("summary"): fields["Summary Video URL"] = links["summary"]
    if links.get("thumb"): fields["Thumbnail URL"] = links["thumb"]
    return fields


def thumb_lines(text):
    """Two title lines for the thumbnail: Claude on the standard tier with the Content Machine's own prompt;
    if that fails, the banner title split at its bar, so a render never stops for a missing headline."""
    try:
        l1, l2 = thumbnail.titles_from_transcript(text)
        if l1: return l1, l2, "claude"
    except (SystemExit, subprocess.TimeoutExpired, ValueError) as ex:
        print("thumbnail titles: claude failed (%s), using the banner title" % str(ex)[:120], file=sys.stderr)
    parts = title_from_transcript(text).split("|")
    return parts[0].strip(), (parts[1].strip() if len(parts) > 1 else ""), "banner"


def make_thumbnail(master_916, duration, text, day, workdir, lines=None):
    """R6: the YouTube thumbnail in the team's layout, from a frame of the 9:16 master (Kevin whole-body, mid-run).
    `lines` is the headline the banner already used, so Claude writes it once per episode."""
    at = min(12.0, max(0.0, duration / 2))
    frame = os.path.join(workdir, "thumb_frame.png")
    subprocess.run([FFMPEG, "-v", "error", "-y", "-ss", "%.2f" % at, "-i", master_916, "-frames:v", "1", frame], check=True)
    l1, l2, how = lines or thumb_lines(text)
    out = thumbnail.compose(frame, os.path.join(workdir, "Episode_%d_Thumbnail.png" % day), l1, l2)
    return out, (l1, l2, how)


# ---------- steps ----------

def transcribe(clip, workdir):
    wav = os.path.join(workdir, "audio.wav")
    subprocess.run([FFMPEG, "-v", "error", "-y", "-i", clip, "-map", "0:a:0", "-ac", "1", "-ar", "16000", wav], check=True)
    base = os.path.join(workdir, "transcript")
    subprocess.run([WHISPER, "-m", WHISPER_MODEL, "-f", wav, "-otxt", "-osrt", "-of", base, "-np"],
                   check=True, capture_output=True)
    text = open(base + ".txt").read().strip()
    text = re.sub(r"\[[A-Z_ ]+\]", "", text).strip()          # [BLANK_AUDIO], [LAUGHTER]
    return overlays.fix_brand(text), base + ".srt"


def master_complete(dest, clip):
    """A master already in the work folder counts if it runs to the clip's length (a crash later in the
    run must not cost the two hours the masters took: 5 Sep 2026)."""
    if not os.path.exists(dest): return False
    pr = os.path.expanduser("~/tools/bin/ffprobe")
    try:
        d1 = float(subprocess.run([pr, "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", dest], capture_output=True, text=True).stdout or 0)
        d0 = float(subprocess.run([pr, "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", clip], capture_output=True, text=True).stdout or 0)
    except ValueError: return False
    return d0 > 0 and abs(d1 - d0) < 2.0


def find_pans_for(clip, srt):
    """Where Kevin points at his surroundings while talking about them (pointing.py). Never stops a render:
    any failure means no pan, said on stderr, and the card says none were planned."""
    try:
        import pointing, stab
        return pointing.find_pans(clip, open(srt).read(), preview=lambda t: stab.preview_frame(clip, t))
    except Exception as ex:
        print("pointing: skipped (%s)" % str(ex)[:120], file=sys.stderr); return []


def render_masters(clip, workdir, only=None, pans=""):
    out = {}
    for aspect, args in RECIPE.items():
        if only and aspect != only: continue
        dest = os.path.join(workdir, "master_%s.mp4" % aspect.replace(":", "x"))
        side = dest + ".pans"
        had = open(side).read() if os.path.exists(side) else ""
        if master_complete(dest, clip) and had == (pans or ""):
            print("render: reusing finished %s master" % aspect); out[aspect] = dest; continue
        extra = ["--pans", pans] if pans else []
        subprocess.run([sys.executable, os.path.join(HERE, "stab.py"), "render", clip, dest, "--map", "z-yx"] + args + extra,
                       check=True, stdout=subprocess.DEVNULL)
        open(side, "w").write(pans or "")
        out[aspect] = dest
    return out


def horizon_for(masters):
    """The stabiliser's settle report for the wide master (or the tall one), from its sidecar."""
    for aspect in ("16:9", "9:16"):
        side = (masters.get(aspect) or "") + ".horizon.json"
        if masters.get(aspect) and os.path.exists(side):
            try: return json.load(open(side))
            except Exception: return None
    return None


def source_fps(clip):
    """A media file's frame rate from ffprobe, or None. Used for the source clip AND for the delivered episode,
    because the only way to know the rate held is to measure the file that goes out."""
    try:
        r = subprocess.run([os.path.expanduser("~/tools/bin/ffprobe"), "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=r_frame_rate", "-of", "csv=p=0", clip],
                           capture_output=True, text=True, timeout=60).stdout.strip().split("\n")[0]
        a, _, b = r.partition("/"); return round(float(a) / float(b or 1), 3)
    except Exception:
        return None


def trim(src, start, end, dest):
    """Cut [start, end) of a master, re-encoded so the cut is frame-exact."""
    subprocess.run([FFMPEG, "-v", "error", "-y", "-ss", "%.3f" % start, "-to", "%.3f" % end, "-i", src,
                    "-c:v", "h264_videotoolbox", "-b:v", "10M", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "160k", dest], check=True)
    return dest


def shift_srt(srt_text, offset, end):
    """Captions for a trimmed piece: keep cues inside [offset, end), re-based to 0."""
    out = []; n = 1
    for a, b, t in srt_segments(srt_text):
        if b <= offset or a >= end: continue
        a2, b2 = max(0.0, a - offset), min(end, b) - offset
        h = lambda x: ("%02d:%02d:%06.3f" % (int(x // 3600), int(x % 3600 // 60), x % 60)).replace(".", ",")
        out.append("%d\n%s --> %s\n%s\n" % (n, h(a2), h(b2), t)); n += 1
    return "\n".join(out)


LAST_CUT = {}


# ---------- one episode recorded in parts (Kevin, 24 Sep 2026) ----------
# 2071: the sound died at 6:48 of an 8:20 recording, so the next morning he recorded part 2: "Sam, if you can stitch this
# together to my previous run, as the sound cut out halfway through", then the learnings again. The engine rendered part 2
# as a second full episode and its outputs replaced part 1's, so the card showed 1:52 of instructions to the editor.
# Kevin's rule: "Anything that relates to the same title relates to the same episode number." A later part is JOINED to
# the part before it; a second long recording that is not a part is never rendered over the first.
# "stitch/splice/merge ... together|onto|previous", or "join/add/attach/put THIS|IT ... together|onto|to my previous"; never
# "join me" or "add to that" in an ordinary opening
STITCH_RE = re.compile(r"\b(?:stitch|splice|merge)\w*\b(?:\W+\w+){0,8}?\W+(?:together|onto|on to|previous|earlier|last one|other (?:one|clip|video|bit))\b"
                       r"|\b(?:join|add|attach|put)\w*\s+(?:this|it|these)\b(?:\W+\w+){0,6}?\W+(?:together|onto|on to|to (?:my|the) (?:previous|last|earlier|other))\b", re.I)
TOKENS_ONLY_RE = re.compile(r"^\s*(?:\[[^\]]*\]\s*)*$")
LOOSE_DIARY_RE = re.compile(r"\b(?:from|for)\s+(?:a|my|the|our)\s+d(?:ia|ie|ai|iv)\w*", re.I)   # part 1's own learnings, as whisper hears it ("loads from a diary")
JOIN_SEARCH_S = 45.0          # the note to the editor comes at the start of the part
PART_KEEP_MIN_BYTES = 900_000_000   # a waiting clip this big (or named "Part N") may be the next part: part 1 keeps its masters for it


def teaser_for_day_before(role, spoken, date_day, ledger):
    """A teaser that names the day before, when that day has none yet, is that day's teaser: 2071's summary was recorded
    the next morning (1 Feb 2026, 09:23) and says "day 2,071"; by date it would have been a second teaser for 2072."""
    return role == "teaser" and spoken is not None and spoken == date_day - 1 and not any(
        v.get("episode") == spoken and v.get("role") == "teaser" and v.get("status") == "rendered" for v in ledger.values())


# ---------- one day, ONE summary (finding 20261015-phase-3-888) ----------
# Day 2106 held two short recordings. Both were role=teaser, both rendered, and both wrote Summary
# Video URL to the same episode record, so the later render (502 s) silently replaced the earlier
# (300 s) and Kevin's card carried a summary from a different run: "the summary video is for the
# wrong episode compared to the other links in this approval card" (10 Oct 2026). The earlier clip
# had been flagged "spoken day 2101 disagrees with the date (2106); date used, flagged" and the flag
# changed nothing. The episode role has refused a second long recording since 24 Sep 2026; this is
# the same refusal for the short one, with the flag as the tie-break so the answer does not depend
# on which clip finishes rendering last.
FLAGGED_DAY = "disagrees with the date"
# The reasons watch.resolve_episode and teaser_for_day_before give when the clip SAYS a day number that fits. "no spoken
# day, date used" is not among them: a clip that names no day has not agreed with anything (finding 20261020-...-1015).
SPOKEN_AGREES = ("spoken day matches the date", "catch-up for the missed previous day", "teaser for day ")
SECOND_LONG = "a second long recording for episode"   # the episode branch's refusal, as older ledgers hold it
CLOCK_SLACK_S = 2.0   # the camera stamps whole seconds and the ledger rounds duration to 0.1 s
PAIR_WINDOW_S = 600   # a teaser recorded more than ten minutes after a long recording ends is not paired to it


# ---------- a teaser is the summary of the long recording it FOLLOWS (finding 20261020-agent-dispatch-1016) ----------
# 7 Mar 2026 (day 2106) holds four clips: long 001 (14:18:15, 428.2 s), short 002 (14:25:28, 5 s after 001 ends), long
# 003 (14:26:34, 384.5 s) and short 004 (14:33:12, 14 s after 003 ends). Kevin's 10 Oct note: the episode is 001 with
# its own summary 002. The engine refused 003 as a second long recording but marked it "failed, needs a person", which
# held the card for a ruling he had already given, and on 18 Oct it let 004, which names no day, replace 002 because a
# missing spoken day counted as agreeing. The camera's start time and each clip's length say which recording a short
# clip belongs to, so the engine now reads them. Review of PR 979: a teaser is set aside only when it starts within
# PAIR_WINDOW_S of a set-aside recording OF ITS OWN EPISODE ending, names no day, and the day keeps another summary.
# Times are absolute (date plus camera time), so a recording that runs past midnight still pairs.

def camera_seconds(hms):
    """'142634' -> seconds since midnight; None for anything that is not a six-digit camera time."""
    s = str(hms or "")
    if len(s) != 6 or not s.isdigit(): return None
    h, m, sec = int(s[:2]), int(s[2:4]), int(s[4:])
    return h * 3600 + m * 60 + sec if h < 24 and m < 60 and sec < 60 else None


def clip_start(v):
    """A clip's start in absolute seconds (shooting date plus camera time), or None."""
    sec = camera_seconds(v.get("hms"))
    try: return None if sec is None else dt.date.fromisoformat(str(v.get("date"))).toordinal() * 86400 + sec
    except ValueError: return None


def is_long_recording(v):
    """A clip the night treats as a long recording: role episode, or (before its role is known) longer than a teaser."""
    if v.get("status") == "broll": return False
    if v.get("role"): return v.get("role") == "episode"
    return isinstance(v.get("duration"), (int, float)) and v["duration"] > TEASER_MAX_SECONDS


def is_set_aside(v):
    """True for a clip set aside as not this day's episode. A held second recording (failed, needs a person) is NOT:
    it may be a part 2 the engine missed, and then the teaser after it is the episode's real summary."""
    return v.get("status") == watch.SET_ASIDE


def long_recording_before(key, ledger):
    """(key, entry) of the long recording the clip `key` follows: the long recording that started last before it, on
    any date. Trusted only when that recording's start plus its duration ends at or before this clip's start and no
    more than PAIR_WINDOW_S before it, so a name whose time is not a real camera clock (the day-named Dec 2025 batches)
    and a teaser recorded hours later never pair. None when unknown."""
    t0 = clip_start(ledger.get(key) or {})
    if t0 is None: return None
    best = None
    for k2, v in ledger.items():
        if k2 == key or not is_long_recording(v): continue
        s = clip_start(v)
        if s is not None and s < t0 and (best is None or s > best[2]): best = (k2, v, s)
    if not best: return None
    k2, v, s = best
    dur = v.get("duration")
    if not isinstance(dur, (int, float)) or not (t0 - PAIR_WINDOW_S <= s + dur <= t0 + CLOCK_SLACK_S): return None
    return k2, v


def follows_episode(key, day, ledger):
    """True when the clip follows episode `day`'s rendered long recording, False when it follows a recording of that
    episode that was set aside, None when that cannot be told."""
    lead = long_recording_before(key, ledger)
    if not lead or lead[1].get("episode") != day: return None
    if is_set_aside(lead[1]): return False
    return True if lead[1].get("status") == "rendered" else None


def teaser_day_from_lead(key, role, spoken, day, reason, ledger):
    """A teaser that names no day belongs to the episode of the long recording it follows, which is not always the
    date's: across midnight, or after a catch-up recording. (day, reason), unchanged when it names a day or pairs
    with nothing."""
    if role != "teaser" or spoken is not None: return day, reason
    lead = long_recording_before(key, ledger)
    if not lead: return day, reason
    ep = lead[1].get("episode")
    if not ep or ep == day or not (lead[1].get("status") == "rendered" or is_set_aside(lead[1])): return day, reason
    return ep, "no spoken day; it follows %s, episode %d's long recording, so it is that episode's teaser" % (lead[0], ep)


def other_summary(key, day, ledger):
    """True when episode `day` has another clip in the SUMMARY role that is rendered or still waiting to render, and
    that is plainly the episode's: it named the day, or it follows the episode's own recording. A clip that has not
    yet shown itself to be a teaser never counts: unrendered B-roll (redo-day resets it to new) or a clip later
    refused would otherwise set 004 aside and leave the day with no summary (third review of PR 979)."""
    for k2, v in ledger.items():
        if k2 == key or v.get("role") != "teaser" or (v.get("episode") or v.get("day")) != day: continue
        if v.get("status") not in ("rendered", "new", "pulled", "pulling", "rendering"): continue
        if str(v.get("episode_reason") or "").startswith(SPOKEN_AGREES) or follows_episode(k2, day, ledger) is True:
            return True
    return False


def set_aside(e, why):
    """Mark a clip set aside: settled on purpose, never failed, never "it needs a person", never requeued."""
    e["status"] = watch.SET_ASIDE; e["set_aside"] = why
    for f in ("error", "requeued", "render_failed"): e.pop(f, None)


def second_long_recording(e, day, first, spoken):
    """A second long recording of episode `day` that is not a recognised part. One that names a day of its own opened
    as an episode, so it is set aside and the card is not held. One that names no day may be a part 2 the continuation
    check missed (review of PR 979), so it fails as before: "it needs a person", listed in the morning report, and
    resubmit_due holds the card for a ruling."""
    if spoken is not None and spoken != day:
        set_aside(e, "%s %d (%s is already its episode) and not a part of it: it names day %d, not %d, so it is set "
                     "aside and cannot replace that episode" % (SECOND_LONG, day, first, spoken, day))
        return
    e["status"] = "failed"; e["requeued"] = "not requeued: it needs a person"   # the page names it; a retry would do the same
    e["error"] = ("%s %d (%s is already its episode) and not a part of it: not rendered, so it cannot replace that "
                  "episode; it names %s, so it may be a part the engine did not recognise"
                  % (SECOND_LONG, day, first, "no day" if spoken is None else "this episode's own day"))
    e["render_failed"] = dt.datetime.now().isoformat(timespec="seconds")   # steps the day aside in the redo queue (982)


def summary_rival(key, day, reason, ledger):
    """What to do with a teaser for episode `day`.

    Returns ("set-aside", why) when it follows a long recording that was set aside (it is that recording's teaser, not
    the episode's), ("", "") to render it as the first summary of the day, ("replace", why) when it follows the day's
    episode and the summary on the record does not, or when that summary's spoken day disagreed with its date and this
    one's agrees, or ("refuse", why) when it must not be rendered at all. A clip that names no day never counts as
    agreeing. Pure: it reads the ledger and nothing else.
    """
    lead = long_recording_before(key, ledger)
    mine_agrees = str(reason or "").startswith(SPOKEN_AGREES)
    # Set aside only when it is plainly the refused recording's: it starts within the pairing window of a set-aside
    # recording OF THIS EPISODE ending, it names no day that fits, and the day keeps another summary (review, PR 979).
    if lead and follows_episode(key, day, ledger) is False and not mine_agrees and other_summary(key, day, ledger):
        return "set-aside", ("a short recording that starts %d s after %s, the second long recording of episode %d, "
                             "ends; that recording was set aside, so this is its teaser, not the episode's summary"
                             % (clip_start(ledger[key]) - clip_start(lead[1]) - lead[1]["duration"], lead[0], day))
    done = sorted(k2 for k2, v in ledger.items()
                  if k2 != key and v.get("episode") == day and v.get("role") == "teaser"
                  and v.get("status") == "rendered")
    if not done:
        return "", ""
    mine, theirs = follows_episode(key, day, ledger), {k2: follows_episode(k2, day, ledger) for k2 in done}
    if mine is False and any(t is True for t in theirs.values()):
        # It follows the set-aside recording and SAYS the right day (else it was set aside above): it never replaces a
        # summary that follows the episode's own recording, whatever their spoken days (re-review of PR 979). Set aside,
        # never refused: a refusal is "failed, needs a person" and would hold the card again (third review).
        return "set-aside", ("a short recording that follows %s, a second long recording of episode %d that was set "
                             "aside; %s follows the episode's own recording and stays its summary"
                             % (lead[0], day, ", ".join(k2 for k2, t in theirs.items() if t is True)))
    if mine is True and all(t is False for t in theirs.values()):
        return "replace", ("episode %d's summary came from %s, which follows a long recording that was set aside; this one "
                           "follows the episode's own recording (%s), so it is the day's summary"
                           % (day, ", ".join(done), lead[0]))
    mine_flagged = FLAGGED_DAY in str(reason or "")
    all_flagged = all(FLAGGED_DAY in str(ledger[k2].get("episode_reason") or "") for k2 in done)
    if not (mine_agrees and all_flagged):
        return "refuse", ("a second short recording for episode %d (%s is already its summary%s): not rendered, so it "
                          "cannot replace that summary" % (day, done[0], ", and this one's spoken day disagrees with "
                          "the date" if mine_flagged else "" if mine_agrees else ", and this one names no day"))
    return "replace", ("episode %d's summary came from %s, whose spoken day disagreed with its date; this one's agrees, "
                       "so it is the day's summary" % (day, ", ".join(done)))


def part_number(key):
    return watch.part_no(key) or None


def is_continuation(key, text):
    """True when this clip continues an earlier one: named "Part 2" or later, or it opens with a note to the editor."""
    n = part_number(key)
    return bool((n and n >= 2) or STITCH_RE.search((text or "")[:400]))


def speech(segs):
    return [s for s in segs if not TOKENS_ONLY_RE.match(s[2])]


def _at(seg, idx):
    a, b, t = seg
    return a + (b - a) * (idx / max(1, len(t)))


def part_one_end(segs1, next_has_learnings):
    """(seconds, why) where part 1 stops: before its own learnings when the next part re-records them, else where speech stops."""
    sp = speech(segs1)
    if not sp: return None, "no speech"
    if next_has_learnings:
        for i, seg in enumerate(sp):
            if seg[0] < sp[-1][1] * 0.5: continue
            m = LFMD_START_RE.search(seg[2]) or LOOSE_DIARY_RE.search(seg[2])
            if m:
                why = "before its own learnings, which the next part records again"
                t = seg[2]; k = max(t.rfind(". ", 0, m.start()), t.rfind("? ", 0, m.start()), t.rfind("! ", 0, m.start()))
                if k >= 0: return round(_at(seg, k + 2), 2), why
                if i > 0:        # the sentence began in the segment before: "...longer than necessary. So," | "ultimately, loads from a diary"
                    pt = sp[i - 1][2].rstrip(); k = max(pt.rfind(". "), pt.rfind("? "), pt.rfind("! "))
                    if k >= 0 and len(pt) - k < 25: return round(_at(sp[i - 1], k + 2), 2), why
                return round(seg[0], 2), why
    return round(sp[-1][1] + 0.3, 2), "where the speech stops"


def part_two_start(segs2, window2):
    """(seconds, why) where the later part starts: after the note to the editor. None when there is no note."""
    sp = speech(segs2)
    for i, seg in enumerate(sp):
        if seg[0] > JOIN_SEARCH_S: break
        if STITCH_RE.search(seg[2] + (" " + sp[i + 1][2] if i + 1 < len(sp) else "")):
            if window2 and seg[0] <= window2[0] <= seg[1] + 30: return round(window2[0], 2), "at the learnings, after the note to the editor"
            if i + 1 < len(sp): return round(sp[i + 1][0], 2), "after the note to the editor"
            return None, "the part is only the note"
    return 0.0, "no note to the editor; the whole part is used"


def join_srt(segs1, p1_end, segs2, p2_start):
    """One caption track: part 1 up to p1_end, then part 2 from p2_start, re-timed to follow on."""
    out = []
    for a, b, t in segs1:
        if a >= p1_end - 0.2: continue
        if b > p1_end:
            t = t[:int(len(t) * (p1_end - a) / max(0.01, b - a))].rsplit(" ", 1)[0].strip(); b = p1_end
        if t: out.append((a, b, t))
    shift = p1_end - p2_start
    for a, b, t in segs2:
        if b <= p2_start + 0.2: continue
        if a < p2_start:
            t = t[int(len(t) * (p2_start - a) / max(0.01, b - a)):].split(" ", 1)[-1].strip(); a = p2_start
        if t: out.append((a + shift, b + shift, t))
    return "\n".join("%d\n%s --> %s\n%s\n" % (i + 1, srt_ts(a), srt_ts(b), t) for i, (a, b, t) in enumerate(out))


def join_masters(base_dir, part_dir, p1_end, p2_start, workdir):
    """Each aspect's master: part 1 [0, p1_end) then part 2 [p2_start, end), frame-exact (both pieces re-encoded alike)."""
    out = {}
    for aspect in RECIPE:
        name = "master_%s.mp4" % aspect.replace(":", "x")
        src2 = os.path.join(part_dir, name)
        a = trim(os.path.join(base_dir, name), 0.0, p1_end, os.path.join(workdir, "join_a_" + name))
        b = trim(src2, p2_start, media_seconds(src2), os.path.join(workdir, "join_b_" + name))
        lst = os.path.join(workdir, "join_%s.txt" % aspect.replace(":", "x"))
        with open(lst, "w") as fh: fh.write("file '%s'\nfile '%s'\n" % (a.replace("'", "'\\''"), b.replace("'", "'\\''")))
        dest = os.path.join(workdir, "joined_" + name)
        subprocess.run([FFMPEG, "-v", "error", "-y", "-f", "concat", "-safe", "0", "-i", lst, "-c", "copy", dest], check=True)
        assert_has_video(dest, "joined %s master" % aspect)
        out[aspect] = dest
    return out


def release_kept(ledger, remove=None):
    """Part 1's masters are kept only while a clip of its day still waits; afterwards they go. Returns the released keys."""
    remove = remove or (lambda p: shutil.rmtree(p, ignore_errors=True))
    busy = {v.get("day") for v in ledger.values() if v.get("status") in ("new", "pulled", "pulling", "rendering")
            or (v.get("status") == "failed" and not v.get("requeued"))}      # a failed join gets one retry, and needs part 1's masters for it
    gone = []
    for k, v in ledger.items():
        if v.get("keep_masters") and v.get("day") not in busy:
            remove(v.pop("keep_masters")); gone.append(k)
    return gone


def keep_for_next_part(key, e, ledger):
    """True when a clip of the same day that could be the next part still waits (named Part N, or long-clip sized)."""
    return any(k2 != key and v.get("day") == e.get("day") and v.get("status") in ("new", "pulled", "pulling")
               and ((part_number(k2) or 0) >= 2 or (v.get("size") or 0) >= PART_KEEP_MIN_BYTES) for k2, v in ledger.items())


def srt_cue_count(text):
    """Cues in an SRT body. Zero means ffmpeg's subtitles filter has nothing to burn in and aborts."""
    return len([b for b in re.split(r"\n\s*\n", text.strip()) if "-->" in b])


def check_captions(path, what):
    """A caption file must exist and hold at least one cue BEFORE ffmpeg sees it.

    5 Sep 2026: the nightly run died inside overlays.py 'full' with a filter error and took the
    whole run with it, because captions.srt had been emptied. An empty or unparseable SRT is now
    refused here, naming the clip, instead of surfacing as an ffmpeg traceback.
    """
    if not os.path.exists(path):
        raise RuntimeError("captions file missing for %s: %s" % (what, path))
    n = srt_cue_count(open(path).read())
    if n < 1:
        raise RuntimeError("captions for %s are empty or unparseable (%s): ffmpeg would abort" % (what, path))
    return n


def assert_has_video(path, what):
    """An output with no video stream is not an output (5 Sep 2026: Episode 2196's Learnings clip was audio only,
    cut from a 9:16 master whose picture ended early). Fails the run rather than filing sound as a video."""
    pr = os.path.expanduser("~/tools/bin/ffprobe")
    kinds = subprocess.run([pr, "-v", "error", "-show_entries", "stream=codec_type", "-of", "csv=p=0", path], capture_output=True, text=True).stdout.split()
    if "video" not in kinds: raise RuntimeError("%s has no video stream (%s): refusing to file it" % (what, path))


def overlay(ov, args, what):
    """Run overlays.py and, on failure, raise with its stderr instead of swallowing it."""
    r = subprocess.run([sys.executable, ov] + args, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True)
    if r.returncode != 0:
        tail = "\n".join((r.stderr or "").strip().splitlines()[-15:])
        raise RuntimeError("overlays %s failed for %s (exit %d)\n%s" % (args[0], what, r.returncode, tail))


def build_outputs(masters, srt, day, title, workdir, lfmd=None, role="episode", cut_at=None):
    ov = os.path.join(HERE, "overlays.py")
    caps = os.path.join(workdir, "captions.srt")
    overlay(ov, ["captions", srt, caps], "episode %s" % day)
    check_captions(caps, "episode %s" % day)
    names = output_names(day); paths = {}
    if role == "teaser":
        paths["summary"] = os.path.join(workdir, names["summary"])
        overlay(ov, ["summary", masters["9:16"], caps, paths["summary"], "--day", str(day), "--title", title], "episode %s summary" % day)
        return paths
    if role == "lfmd-only":
        # The Learnings clip alone (redo --only lfmd): no intro, no full render, and no 16:9 master to look for the
        # sign-off pause in. 8 Sep 2026, 22:00: this branch sat AFTER the pause search and the 2196 rebuild died on
        # masters["16:9"]. The diary section ends before the sign-off, so the unclipped captions are the right ones.
        assert_has_video(masters["9:16"], "episode %s 9:16 master" % day)
        piece = trim(masters["9:16"], lfmd[0], lfmd[1], os.path.join(workdir, "lfmd_master.mp4")); assert_has_video(piece, "episode %s Learnings cut" % day)
        lcaps = os.path.join(workdir, "captions_lfmd.srt"); open(lcaps, "w").write(shift_srt(open(caps).read(), lfmd[0], lfmd[1]))
        check_captions(lcaps, "episode %s LFMD" % day)
        paths["lfmd"] = os.path.join(workdir, names["lfmd"])
        overlay(ov, ["lfmd", piece, lcaps, paths["lfmd"], "--day", str(day), "--subtitle", title.replace("|", " ").strip()], "episode %s LFMD" % day)
        clean_short(ov, piece, lcaps, paths, names, workdir, day, title)
        assert_has_video(paths["lfmd"], "episode %s lfmd" % day); return paths
    # the five-word caption chunks, not whisper's ten-second segments: the sign-off and the "welcome back"
    # share one segment, so only the chunks can put the cut in Kevin's gap (10 Sep 2026)
    cap_segs = srt_segments(open(caps).read())
    at, resume = find_pause(masters["16:9"], cap_segs, srt_segments(open(srt).read())[-1][1])
    at, resume, cut_by = cut_with_override(at, resume, cut_at, media_seconds(masters["16:9"]), day)
    if cut_by == "operator": print("intro: jingle cut taken from the figure on the card: %.2f s" % at)
    # The jingle length this render shifts the captions by, measured once and kept on the ledger (jingle_seconds), so
    # a time Kevin reads off this episode is put back on the recording's clock with THIS render's jingle, not a fixed
    # 7.0 s that is wrong the day the jingle file changes (review of PR 948, F4). Measured on the very file spliced in
    # below (intro_clip's local copy), not the Drive mount's copy (review of PR 957).
    intro = intro_clip()
    jingle_s = intro_seconds(intro)
    LAST_CUT.update({"at": at, "resume": resume, "by": cut_by, "jingle_s": jingle_s})
    clipped = clip_caption_at(open(caps).read(), at)                                 # READ before the write opens the file (5 Sep 2026: open(w) first truncated it to nothing)
    with open(caps, "w") as fh: fh.write(clipped)
    check_captions(caps, "episode %s full" % day)
    captioned = os.path.join(workdir, "full_captioned.mp4")
    overlay(ov, ["full", masters["16:9"], caps, captioned], "episode %s full" % day)
    paths["full"] = os.path.join(workdir, names["full"])
    insert_intro(captioned, at, paths["full"], intro)
    paths["podcast"] = podcast_audio(captioned, os.path.join(workdir, names["podcast"]), at, resume)
    # YouTube gets the same cut without burnt-in captions, plus the caption file lined up with the jingle
    paths["full_yt"] = insert_intro(masters["16:9"], at, os.path.join(workdir, names["full_yt"]), intro)
    paths["full_srt"] = os.path.join(workdir, names["full_srt"])
    with open(paths["full_srt"], "w") as fh: fh.write(shift_after(clipped, at, jingle_s))
    check_captions(paths["full_srt"], "episode %s YouTube captions" % day)
    if lfmd:   # the "Learnings from my diary" section only (Kevin, 3 Sep 2026)
        assert_has_video(masters["9:16"], "episode %s 9:16 master" % day)
        piece = trim(masters["9:16"], lfmd[0], lfmd[1], os.path.join(workdir, "lfmd_master.mp4"))
        assert_has_video(piece, "episode %s Learnings cut" % day)
        lcaps = os.path.join(workdir, "captions_lfmd.srt")
        open(lcaps, "w").write(shift_srt(open(caps).read(), lfmd[0], lfmd[1]))
        check_captions(lcaps, "episode %s LFMD" % day)
        paths["lfmd"] = os.path.join(workdir, names["lfmd"])
        # the subheading says what the episode is about (Kevin, 4 Sep 2026)
        overlay(ov, ["lfmd", piece, lcaps, paths["lfmd"], "--day", str(day), "--subtitle", title.replace("|", " ").strip()], "episode %s LFMD" % day)
        clean_short(ov, piece, lcaps, paths, names, workdir, day, title)
    for kind, p in paths.items():
        if p.endswith(".mp4"): assert_has_video(p, "episode %s %s" % (day, kind))
    return paths


def clean_short(ov, piece, lcaps, paths, names, workdir, day, title):
    """The YouTube Short: banner, no burnt-in captions, caption file beside it."""
    paths["lfmd_yt"] = os.path.join(workdir, names["lfmd_yt"])
    overlay(ov, ["lfmd", piece, lcaps, paths["lfmd_yt"], "--day", str(day), "--subtitle", title.replace("|", " ").strip(), "--no-captions"], "episode %s LFMD (YouTube)" % day)
    paths["lfmd_srt"] = os.path.join(workdir, names["lfmd_srt"]); shutil.copyfile(lcaps, paths["lfmd_srt"])


def transcript_name(day, role="episode"):
    """The day folder's transcript file for a clip. The teaser has its own: until 2 Oct 2026 every clip wrote
    Ep<day>_transcript.txt, the teaser renders after the episode, and 26 of the 36 stored files held the teaser's
    words. The output gate (qa.py) reads the episode's to ask whether the diary line was said, so it heard nothing."""
    return ("Ep%d_Summary_transcript.txt" if role == "teaser" else "Ep%d_transcript.txt") % day


def publish_via_api(paths, day, transcript_txt, role="episode"):
    """Finished videos straight up to the shared drive through the API (Kevin, 9 Sep 2026): the Mac's Drive cache
    never holds a copy. Returns links by kind, or None when the API is not set up or fails (the mount copy then runs)."""
    try:
        import drive_api
        if not os.path.exists(drive_api.KEY_FILE): return None
        fid = drive_api.folder_id(drive_api.EDITED_PATH + [hundreds_folder(day), str(day)], create=True)
        links = {}
        for kind, p in paths.items():
            mime = "video/mp4" if p.endswith(".mp4") else "audio/mpeg" if p.endswith(".mp3") else "image/png" if p.endswith(".png") else "application/x-subrip" if p.endswith(".srt") else "application/octet-stream"
            links[kind] = drive_api.link(drive_api.upload(p, fid, mime=mime))
        drive_api.upload(transcript_txt, fid, name=transcript_name(day, role), mime="text/plain")
        return links
    except Exception as ex:
        print("publish: Drive API upload failed for episode %d (%s); using the mounted folder" % (day, str(ex)[:120]), file=sys.stderr)
        return None


def publish_to_drive(paths, day, transcript_txt, role="episode"):
    folder = os.path.join(EDITED_ROOT, hundreds_folder(day), str(day))
    links = publish_via_api(paths, day, transcript_txt, role)
    if links: return folder, links
    os.makedirs(folder, exist_ok=True)
    links = {}
    for kind, p in paths.items():
        dest = os.path.join(folder, os.path.basename(p))
        shutil.copyfile(p, dest)
        links[kind] = dest
    shutil.copyfile(transcript_txt, os.path.join(folder, transcript_name(day, role)))
    # Drive ids appear once the desktop client has synced the file; wait a little, then read them
    for kind, dest in list(links.items()):
        fid = None
        for _ in range(30):
            fid = watch.drive_id(dest)
            if fid: break
            time.sleep(10)
        links[kind] = watch.drive_link(fid) if fid else None
    return folder, links


def find_or_create_record(day, first_drive_id, clip_name, clip_date):
    """The record of the episode this clip was rendered AS, by its name, or a new one with that name. Never another
    episode's record (16 Nov 2026, crossed records). The scan makes one record per SHOOTING day, named for the date
    and carrying the first clip's Raw File Link (watch.scan); a catch-up clip resolves to the day before, finds no
    record of its own name, and the raw-link fallback then handed it the shooting day's record. So 2131's render
    wrote into "Episode 2132 Full Episode" (recI6qope8KqWHphG), 2136's into 2137's (recuGpU5xtE5gNDeO), 2143's into
    2144's (recfkKt2MXikkkeY6), 2156's into 2157's and 2186's into 2187's, each found by raw-link."""
    rid, how = watch.find_record(first_drive_id or "no-id", day, raw_link=False)
    if rid: return rid, how
    r = watch._airtable("POST", watch.API, {"fields": watch.record_fields(day, [clip_name], first_drive_id or "", clip_date)})
    return r["id"], "created"


def process(key, ledger, keep=False):
    e = ledger[key]
    clip = e["local"]
    workdir = os.path.join(os.path.dirname(clip), "render_" + key.replace(".insv", ""))
    os.makedirs(workdir, exist_ok=True)
    t0 = time.time()
    text, srt = transcribe(clip, workdir)
    if len(text) < MIN_TRANSCRIPT_CHARS:
        e["status"] = "broll"; e["transcript_chars"] = len(text)
        if not keep: os.remove(clip)
        watch.save_ledger(ledger)
        print("%s: %d chars of speech, B-roll, skipped" % (key, len(text)))
        return
    date_day = e["day"]
    same_day = [v for k2, v in ledger.items() if v["date"] == e["date"] and k2 != key]
    prev = [v for v in ledger.values() if v["date"] == (dt.date.fromisoformat(e["date"]) - dt.timedelta(days=1)).isoformat()]
    prev_has_talk = any(v.get("status") in ("rendered",) for v in prev) or (bool(prev) and not same_day)
    segs = srt_segments(open(srt).read()); window = lfmd_window(segs)
    duration = float(subprocess.run([os.path.expanduser("~/tools/bin/ffprobe"), "-v", "error", "-show_entries", "format=duration",
                                     "-of", "csv=p=0", clip], capture_output=True, text=True).stdout or 0)
    # A Learnings window a person read off the captions survives a full re-render (Kevin's
    # note on 2086, 9 Oct 2026). redo_day parks it as lfmd_window_keep before it resets the
    # day, because the detector that missed the section once will miss it again, and without
    # this a day sent back for anything else — a thumbnail title, a line of copy — could only
    # be answered by losing its Learnings clip. A kept window that no longer fits the clip is
    # said and dropped; it never stops the render.
    # READ, not popped: Kevin's time and a hand window stay on the entry until this render succeeds. A render that
    # fails later (an upload, an overlay) is put back by watch.requeue_failed and re-cut, and popping them here lost
    # his time and brought back the clip he had rejected (review of PR 948, F2). Popped once the render has landed.
    kept, by_hand = e.get("lfmd_window_keep"), False
    # A hand window his newest note says is in the wrong place, with no time for where it should start (redo_day parks
    # it as lfmd_window_doubted): the clip finder decides, and this window is used only when the finder finds nothing,
    # so the episode never loses a clip it had (gap left by PR 948: 2121 came back "(the same section as before)").
    doubted = e.get("lfmd_window_doubted")
    e.pop("lfmd_doubted_kept", None)
    # Which clip finder searched this render's own words, and whether it found the line. The output gate asks for one
    # automatic re-search only when the finder that searched an episode is older than today's (qa.no_learnings_check):
    # the same finder on the same words gives the same answer.
    searched = {"finder": finder_code(), "found": bool(window), "at": dt.datetime.now().isoformat(timespec="seconds")}
    # The start Kevin gave on his note (redo_day parks it as lfmd_at_keep, already on the recording's clock) is WHERE TO
    # LOOK: the clip starts there only when a Learnings word is heard at that time, and then it beats a window kept by
    # hand and the detector, as his newest word on this clip. Nothing heard: the clip is decided as before, and the
    # receipt says his time found no Learnings line. A time that makes no allowed clip is said and dropped.
    # The ONE exception (2 Dec 2026, fix 4; 2212): when nothing else gives a clip (no Learnings window anywhere in the
    # episode, no window kept or placed by hand), his time is the cut, marked unconfirmed (place_at_note_time).
    at_keep = e.get("lfmd_at_keep")
    note_at, heard, unconfirmed = None, None, False
    e.pop("lfmd_note_unused", None)
    if at_keep:
        try:
            placed, heard = place_from_note(segs, at_keep["master"])
            if placed is None and note_time_may_cut(e, window, key, text, ledger, kept, doubted):
                placed = place_at_note_time(segs, at_keep["master"]); unconfirmed = placed is not None
            if placed is None:
                e["lfmd_note_unused"] = {"full": at_keep["full"]}
                print("%s: the Learnings time on Kevin's note (%s of the full episode) found no Learnings line; %s decides this render"
                      % (key, mmss(at_keep["full"]), "the kept window" if kept else "the detector"), file=sys.stderr)
            else:
                window, by_hand = check_lfmd_window(placed, duration, e.get("episode") or date_day), True
                kept, doubted, note_at = None, None, at_keep
                print("%s: Learnings clip placed %s (%s of the full episode), %.2f to %.2f s"
                      % (key, ("at the time on Kevin's note; the captions heard no Learnings line anywhere in the episode" if unconfirmed
                               else "on \"%s\", heard at the time on Kevin's note" % heard[:60]), mmss(at_keep["full"]), window[0], window[1]))
        except (SystemExit, KeyError, TypeError, ValueError) as ex:
            heard, unconfirmed = None, False
            if isinstance(ex, SystemExit):           # a line was heard, but the rules refuse the clip: the receipt says why
                try: e["lfmd_note_unused"] = {"full": float(at_keep["full"]), "why": unused_why(ex)}
                except (KeyError, TypeError, ValueError): pass
            print("%s: the Learnings time on Kevin's note was dropped (%s); %s decides this render"
                  % (key, str(ex)[-160:], "the kept window" if kept else "the detector"), file=sys.stderr)
    if doubted and not kept and not by_hand:
        if window:
            print("%s: Kevin's note says the Learnings clip placed by hand is in the wrong place; the clip finder's start is used, %.2f to %.2f s"
                  % (key, window[0], window[1]))
        else:
            try:
                window, by_hand = check_lfmd_window(doubted, duration, e.get("episode") or date_day), True
                e["lfmd_doubted_kept"] = True
                print("%s: the clip finder found no other Learnings start, so the section placed by hand before is kept, %.2f to %.2f s"
                      % (key, window[0], window[1]))
            except SystemExit as ex:
                print("%s: the hand-placed Learnings window was dropped (%s); the detector found none either" % (key, str(ex)[-160:]), file=sys.stderr)
    if kept:
        try:
            window, by_hand = check_lfmd_window(kept, duration, e.get("episode") or date_day), True
            print("%s: Learnings window carried through the re-render by hand, %.2f to %.2f s; the detector is not consulted"
                  % (key, window[0], window[1]))
        except SystemExit as ex:
            print("%s: the hand-placed Learnings window was dropped (%s); the detector decides this render"
                  % (key, str(ex)[-160:]), file=sys.stderr)
    role = clip_role(duration, bool(window))
    spoken = watch.spoken_day(text)
    if teaser_for_day_before(role, spoken, date_day, ledger):
        day, reason = spoken, "teaser for day %d, recorded the next day (it says day %d)" % (spoken, spoken)
    else:
        day, reason = watch.resolve_episode(date_day, spoken, prev_day_has_talk=prev_has_talk)
    day, reason = teaser_day_from_lead(key, role, spoken, day, reason, ledger)   # across midnight, or after a catch-up
    if e.get("outputs") and e.get("episode") is not None and e.get("episode") != day:
        # The files on the entry are the OLD episode's. Kept under the new number, a render that stops before writing
        # its own made the old episode's correct record read as crossed (qa.crossed_record) and its card was refused
        # (review of PR 953, F5). Its record still holds the links; this render writes the new episode's own.
        print("%s: now episode %d (was %s); the previous episode's file links are dropped from this clip's entry"
              % (key, day, e.get("episode")))
        e.pop("outputs")
    e["episode"] = day; e["episode_reason"] = reason; e["status"] = "rendering"; watch.save_ledger(ledger)
    e.pop("lfmd_early_ok", None)      # a clip cut again is watched again before an early start is accepted (qa.py accept-early)
    e["lfmd_window"] = window; e["lfmd_closes_talk"] = lfmd_closes_talk(segs, window); e["role"] = role; e["duration"] = round(duration, 1)
    e["lfmd_window_by"] = "operator" if by_hand else "detector"
    note_record(e, note_at, window, heard, unconfirmed, unconfirmed and note_end_confirmed(segs, window))
    e["lfmd_searched"] = searched
    # The spoken phrase the start was matched on, so the output gate judges the clip by the phrase and not by its
    # share of the episode (finding 20261019-phase-3-983). A window read off the captions by hand has no phrase.
    e["lfmd_phrase"] = None if by_hand else lfmd_phrase()
    watch.save_ledger(ledger)
    base = None
    if role == "episode":
        earlier = [k2 for k2, v in ledger.items() if k2 != key and v.get("episode") == day and v.get("role") == "episode" and v.get("status") == "rendered"]
        if not earlier and (part_number(key) or 0) >= 2:
            # never render a later part alone: it would become the episode (the 2071 fault itself)
            e["status"] = "failed"; e["error"] = "part %d of episode %d, but no earlier part has rendered to join it to" % (part_number(key), day)
            e["render_failed"] = dt.datetime.now().isoformat(timespec="seconds")   # steps the day aside in the redo queue (982)
            if not keep: os.remove(clip); shutil.rmtree(workdir, ignore_errors=True)
            watch.save_ledger(ledger); print("%s: NOT rendered: %s" % (key, e["error"]), file=sys.stderr); return
        if earlier:
            b = ledger[earlier[0]]
            kept = b.get("keep_masters") or ""
            if not is_continuation(key, text):
                # Names a day of its own: set aside, the card is not held (finding 20261020-agent-dispatch-1016).
                # Names none: it may be a missed part 2, so it is held for a person as before (review of PR 979).
                second_long_recording(e, day, earlier[0], spoken)
                if not keep: os.remove(clip); shutil.rmtree(workdir, ignore_errors=True)
                watch.save_ledger(ledger)
                if e["status"] == watch.SET_ASIDE: print("%s: SET ASIDE: %s" % (key, e["set_aside"]))
                else: print("%s: NOT rendered: %s" % (key, e["error"]), file=sys.stderr)
                return
            elif not all(os.path.exists(os.path.join(kept, "master_%s.mp4" % a.replace(":", "x"))) for a in RECIPE) or not os.path.exists(os.path.join(kept, "transcript.srt")):
                why = "part of episode %d, but %s's masters are gone, so it cannot be joined; re-render both parts (set both to new in the ledger)" % (day, earlier[0])
            else:
                why = None; base = earlier[0]
            if why:
                e["status"] = "failed"; e["error"] = why; e["requeued"] = "not requeued: it needs a person"   # the page names it; a retry would do the same
                e["render_failed"] = dt.datetime.now().isoformat(timespec="seconds")   # steps the day aside in the redo queue (982)
                if not keep: os.remove(clip); shutil.rmtree(workdir, ignore_errors=True)
                watch.save_ledger(ledger); print("%s: NOT rendered: %s" % (key, why), file=sys.stderr); return
    if role == "teaser":
        what, why = summary_rival(key, day, reason, ledger)
        if what == "set-aside":
            set_aside(e, why)
            if not keep: os.remove(clip); shutil.rmtree(workdir, ignore_errors=True)
            watch.save_ledger(ledger); print("%s: SET ASIDE: %s" % (key, why)); return
        if what == "refuse":
            e["status"] = "failed"; e["error"] = why
            e["requeued"] = "not requeued: it needs a person"       # a retry would do the same
            e["render_failed"] = dt.datetime.now().isoformat(timespec="seconds")   # steps the day aside in the redo queue (982)
            if not keep: os.remove(clip); shutil.rmtree(workdir, ignore_errors=True)
            watch.save_ledger(ledger); print("%s: NOT rendered: %s" % (key, why), file=sys.stderr); return
        if what == "replace":
            print("%s: %s" % (key, why))
    if role == "episode" and base:
        # the later part: its own masters, then part 1 + part 2 joined into the episode's masters and one caption track
        masters2 = render_masters(clip, workdir)
        b = ledger[base]; bdir = b["keep_masters"]
        segs1, segs2 = srt_segments(open(os.path.join(bdir, "transcript.srt")).read()), srt_segments(open(srt).read())
        p2_start, why2 = part_two_start(segs2, window)
        if p2_start is None: raise RuntimeError("%s: %s" % (key, why2))     # run() fails this clip only; a SystemExit would end the night
        p1_end, why1 = part_one_end(segs1, bool(window) and window[0] >= p2_start)
        masters = join_masters(bdir, workdir, p1_end, p2_start, workdir)
        joined = join_srt(segs1, p1_end, segs2, p2_start)
        srt = os.path.join(workdir, "joined.srt"); open(srt, "w").write(joined)
        text = " ".join(t for _, _, t in srt_segments(joined))
        open(os.path.join(workdir, "transcript.txt"), "w").write(text)
        segs = srt_segments(joined); window = lfmd_window(segs); duration = media_seconds(masters["16:9"])
        e.update({"joined_from": base, "join": {"part1_end": p1_end, "part1_why": why1, "part2_start": p2_start, "part2_why": why2},
                  "lfmd_window": window, "lfmd_closes_talk": lfmd_closes_talk(segs, window), "lfmd_phrase": lfmd_phrase(),
                  "duration": round(duration, 1), "pans": [], "horizon_part1": b.get("horizon")})
        watch.save_ledger(ledger)
        print("join: %s 0-%.1f s (%s) + %s from %.1f s (%s) -> %.0f s" % (base, p1_end, why1, key, p2_start, why2, duration))
    elif role == "episode":
        import pointing
        pans = find_pans_for(clip, srt); e["pans"] = pans; watch.save_ledger(ledger)
        if pans: print("pointing: %d pan(s) planned: %s" % (len(pans), pointing.pans_arg(pans)))
        masters = render_masters(clip, workdir, pans=pointing.pans_arg(pans))
    else:
        masters = {"9:16": render_masters(clip, workdir, only="9:16")["9:16"]}
    title = title_from_transcript(text)
    lines = None
    if role == "episode":
        # one headline for the whole episode: the banner said "TAKING MOST OUT | TEAM FOR" while the thumbnail
        # said "GET YOUR TEAM / ALL IN" (2056, Kevin 10 Sep 2026). Claude writes it once, both use it.
        l1, l2, how = thumb_lines(text)
        lines = (l1, l2, how)
        if how == "claude" and l1: title = (l1 + "|" + l2).upper()
    if role == "teaser":
        title = episode_title_for(day, ledger) or title      # the long clip's title on the teaser banner (Kevin, 10 Sep 2026)
    paths = build_outputs(masters, srt, day, title, workdir, lfmd=window, role=role, cut_at=e.get("intro_at_override"))
    e["horizon"] = horizon_for(masters) or e.get("horizon_part1"); e["source_fps"] = source_fps(clip)
    # The rate the episode is ACTUALLY delivered at, measured off the file, not assumed. Findings
    # 20261016-phase-3-937, 20261017-phase-3-960, 20261023-phase-3-1052 and 20261025-phase-3-1075: forcing 24 fps
    # on a 29.97 fps clip resampled on an uneven 5:4 cadence and read as stabilisation judder, and 2099, 2100 and
    # 2106 all shipped and all passed the gate, because nothing measured it. stab.py pins the rate to the source
    # now (fps_for), and this is the number that proves it held.
    e["render_fps"] = source_fps(paths.get("full") or masters.get("16:9") or "")
    if role == "episode":
        e["intro_at"] = LAST_CUT.get("at"); e["podcast_resume"] = LAST_CUT.get("resume"); e["intro_at_by"] = LAST_CUT.get("by")
        e["jingle_seconds"] = LAST_CUT.get("jingle_s")     # the clock his note times are read on (jingle_of)
        paths["thumb"], e["thumb_lines"] = make_thumbnail(masters["9:16"], duration, text, day, workdir, lines=lines)
    folder, links = publish_to_drive(paths, day, os.path.join(workdir, "transcript.txt"), role)
    rid, how = find_or_create_record(day, e.get("drive_id"), key, dt.date.fromisoformat(e["date"]))
    upd = record_updates(day, links, text, reason, key, role)
    if role == "episode" and copy_goes_with_render(day):
        # the copy was written from the old transcript: cleared, so tonight's copy step writes it from this one (2071, 24 Sep 2026)
        upd.update({f: None for f in FULL_COPY_FIELDS})
    watch._airtable("PATCH", watch.API + "/" + rid, {"fields": upd})
    e.update({"status": "rendered", "record_id": rid, "outputs": links, "edited_folder": folder, "title": title,
              "render_seconds": round(time.time() - t0), "rendered": dt.datetime.now().isoformat(timespec="seconds")})
    e.pop("render_failed", None)      # it rendered, so it no longer steps aside in the redo queue (982)
    for k2 in ("lfmd_window_keep", "lfmd_at_keep", "lfmd_window_doubted"): e.pop(k2, None)   # used: the render has landed (F2)
    if base:
        # the joined episode is the day's episode from now on; part 1 is kept on the ledger as a part (qa, the publisher
        # and the Learnings redo all read the day's "episode" entry)
        b = ledger[base]; b["role"] = "part"; b["joined_into"] = key
        shutil.rmtree(b.pop("keep_masters"), ignore_errors=True)
    if role == "episode" and not base and keep_for_next_part(key, e, ledger):
        e["keep_masters"] = workdir; print("%s: masters kept for the next part of day %s" % (key, e.get("day")))
    elif not keep:
        shutil.rmtree(workdir, ignore_errors=True)
    if not keep: os.remove(clip)
    for k2 in release_kept(ledger): print("%s: kept masters released (no part of its day is waiting)" % k2)
    watch.save_ledger(ledger)
    print("%s -> Episode %d %s (%s) in %d s; record %s (%s); links %s" % (key, day, role, reason, e["render_seconds"], rid, how,
          {k: ("ok" if v else "NO DRIVE ID YET") for k, v in links.items()}))


# A CLIP CUT AT HIS TIME AND REFUSED BY THE 40% RULE WAITS FOR AN ANSWER (review of PR 1076, S4). The share rule
# (qa.lfmd_position) refuses a note-time clip that starts in the first 40% of the episode, so the sent-back card is never
# refreshed and the day stays on the rebuild list. Unchecked, the same clip was re-rendered and re-uploaded every night
# for ever. The first refusal is recorded on the entry (lfmd_note_refused, keyed on his note), ONE task is raised for it
# through the task gate, and the nightly rebuild is skipped for that day until someone answers: the clip accepted
# (qa.py accept-early, then the card is resent with no re-render), or a new note. It is a TASK (Status Today), not an
# approval card, owned by the Operations Manager for the reason publish.py gives for its Spotify hold task (S5).
NOTE_REFUSED_TASK = "CONTENT: Runpreneur Episode %d Learnings clip at the note time starts too early (note %s)"
NOTE_REFUSED_OWNER = "task-manager"
NOTE_REFUSED_WAITS = "waits for an answer"


def note_key(feedback):
    """The identity of one send-back note: a changed note is a new answer."""
    return hashlib.sha1(" ".join((feedback or "").split()).encode()).hexdigest()[:12]


def note_time_refusal(e, day):
    """The share rule's words when THIS clip was cut at his note time and refused, else ''."""
    import qa
    try: ok, _hard, detail = qa.lfmd_position(e, 0, day)
    except Exception as ex:                                  # noqa: BLE001 — said, and no refusal is recorded on a guess
        print("episode %d: the share rule could not be read (%s)" % (day, str(ex)[-120:]), file=sys.stderr); return ""
    return detail if (not ok and qa.NOTE_TIME_UNCONFIRMED in detail) else ""


def raise_note_refused_task(day, key, detail, e, card, earlier=None):
    """ONE OPEN task per day and note through the sanctioned gate: the open one under the same name is reused. A task
    closed with no answer does not end the wait (review of PR 1076, S2): `earlier` names it, and the new task says it
    was closed without one. Returns the id; raises SystemExit when the gate or the read fails."""
    import approval
    name = NOTE_REFUSED_TASK % (day, key)
    tid = approval.open_task_named(name, "note refusal task")
    if tid: return tid
    today = dt.date.today().isoformat()
    w = e.get("lfmd_window") or [0, 0]
    desc = ("Kevin sent Runpreneur Episode %d back with a time for its Learnings from my diary clip. The captions did not hear "
            "the Learnings line anywhere in the episode, so the clip was cut at his time, %s. That puts its start in the "
            "first 40%% of the episode. The diary section closes the episode, so a time that early usually belongs to "
            "another part or another episode. The card is held, and the clip is not rebuilt again, until one of two "
            "things happens:\n1. The clip is right: someone watches it and runs python3 scripts/content-engine/qa.py "
            "accept-early --day %d. The next night sends the card back to Kevin, with no new render.\n2. The time is "
            "wrong: the right time goes on Kevin's send-back note on card %s. The next night cuts the clip there.\n"
            "The output gate said: %s.\n%sThis is a task, not an approval: nothing waits on a yes."
            % (day, window_words(w, e.get("intro_at"), jingle_of(e)), day, (card or {}).get("task") or "(no card recorded)", detail[:600],
               ("An earlier task for this, %s, was closed without either answer, so the card is still held.\n" % earlier) if earlier else ""))
    fields = {approval.TF["name"]: name, approval.TF["desc"]: desc, approval.TF["status"]: "Today", approval.TF["priority"]: "Medium",
              approval.TF["due"]: today, approval.TF["business"]: [approval.BUSINESS_PERSONAL],
              approval.TF["notes"]: "Raised by the Content Engine Learnings rebuild %s (review of PR 1076, S4). Created with --force: "
                                    "the exact-name check above is the duplicate guard." % today}
    r = subprocess.run([sys.executable, approval.GATE, "create", "--force", "--owner", NOTE_REFUSED_OWNER, "--fields-json", json.dumps(fields)],
                       capture_output=True, text=True)
    if r.returncode != 0: raise SystemExit("note refusal task: task gate failed: " + (r.stderr or r.stdout)[-400:])
    return json.loads(r.stdout.strip().splitlines()[-1])["taskId"]


def record_note_refusal(day, e, card, detail, raise_task=None):
    """Record the refusal on the entry FIRST (so a gate that is down never costs another render), then raise its one
    task. Returns the task id, or None when the gate refused (tried again on the next skipped night)."""
    key = note_key((card or {}).get("feedback"))
    old = e.get("lfmd_note_refused") or {}
    if old.get("note") == key and old.get("task"): return old["task"]
    e["lfmd_note_refused"] = {"note": key, "window": list(e.get("lfmd_window") or []), "task": None,
                              "detail": detail[:400], "at": dt.datetime.now().isoformat(timespec="seconds")}
    try: tid = (raise_task or raise_note_refused_task)(day, key, detail, e, card)
    except (Exception, SystemExit) as ex:
        print("ERROR: episode %d: the note-time refusal task was not raised (%s); tried again next night" % (day, str(ex)[-200:])); return None
    e["lfmd_note_refused"]["task"] = tid
    print("ERROR: episode %d: the Learnings clip at the time on Kevin's note starts too early; task %s raised, the card waits for an answer" % (day, tid))
    return tid


def refusal_waits(day, e, card, window=None, raise_task=None, open_task=None):
    """What a recorded refusal means for tonight's rebuild: '' (none, or answered by a new note or a hand window: the
    record is dropped and the rebuild runs), 'accepted' (the clip was accepted: resend, no render), or the reason the
    rebuild is skipped (its task is raised again first if the gate refused it before)."""
    r = e.get("lfmd_note_refused")
    if not r: return ""
    if window or (card or {}).get("verdict") != "changes" or r.get("note") != note_key((card or {}).get("feedback")):
        e.pop("lfmd_note_refused", None); return ""
    same = lambda w: isinstance(w, (list, tuple)) and [round(float(x), 2) for x in w] == [round(float(x), 2) for x in r["window"]]
    if r.get("window") and same(e.get("lfmd_early_ok")) and same(e.get("lfmd_window")): return "accepted"    # a tuple from the cut, a list from JSON
    if not r.get("task"):
        e.pop("lfmd_note_refused")
        record_note_refusal(day, e, card, r.get("detail") or "", raise_task)
        r = e["lfmd_note_refused"]
    else:
        # The wait holds only while its task is OPEN (review of PR 1076, S2). Closed with the same note and no accepted
        # clip: ONE new task saying so, and the wait goes on. A read that fails changes nothing tonight.
        import approval
        try: still = (open_task or approval.open_task_named)(NOTE_REFUSED_TASK % (day, r["note"]), "note refusal task")
        except (Exception, SystemExit) as ex:
            still = r["task"]
            print("episode %d: NOT CHECKED whether note refusal task %s is still open (%s)" % (day, r["task"], str(ex)[-160:]), file=sys.stderr)
        if still: r["task"] = still
        else:
            try:
                r["task"] = (raise_task or raise_note_refused_task)(day, r["note"], r.get("detail") or "", e, card, earlier=r["task"])
                print("ERROR: episode %d: note refusal task was closed without an answer; task %s raised, the card still waits" % (day, r["task"]))
            except (Exception, SystemExit) as ex:
                print("ERROR: episode %d: note refusal task closed and a new one was not raised (%s); tried again next night" % (day, str(ex)[-200:]))
                r["task"] = None
    return ("episode %d %s: the Learnings clip cut at the time on Kevin's note starts in the first 40%% of the episode (task %s); "
            "not rebuilt again until it is accepted (qa.py accept-early --day %d) or the note changes" % (day, NOTE_REFUSED_WAITS, r.get("task"), day))


def resend_accepted(day, e, card, ledger):
    """The refused clip was accepted: send the card back to Kevin with its receipt, with no new render."""
    import approval
    note = e.get("lfmd_from_note") or {}
    receipt = lfmd_receipt(card.get("feedback", ""), e["lfmd_window"], intro_at=e.get("intro_at"), jingle_s=jingle_of(e),
                           unconfirmed=note.get("full") if note.get("unconfirmed") is True else None, end_confirmed=note.get("end_confirmed"))
    if not receipt: raise SystemExit("episode %d: the accepted clip has no note to answer; the card is left for a person to resubmit" % day)
    if not clear_block(day, card, "the Learnings clip of episode %d, cut at the time on Kevin's note, was accepted as the diary section" % day):
        raise SystemExit("episode %d: the accepted clip's card has a TOOL wall that could not be lifted" % day)
    with tempfile.NamedTemporaryFile("w", suffix=".txt", delete=False) as fh:
        fh.write(receipt); rpath = fh.name
    try: approval.refresh_card(day, receipt=rpath)
    finally: os.remove(rpath)
    e.pop("lfmd_note_refused", None); watch.save_ledger(ledger)
    outs = e.get("outputs") or {}
    if outs.get("lfmd") and outs.get("lfmd_yt"): release_hold(day)
    print("episode %d: the accepted Learnings clip went back to Kevin with its receipt, with no new render" % day)
    return outs.get("lfmd")


def redo_lfmd(day, window=None):
    """Rebuild one episode's Learnings clip only: re-pull the clip if it is gone, transcribe, render the 9:16
    master (reused when complete), cut the diary section, file it, update the record and refresh the card.

    `window` is (start, end) in seconds, read off the captions by a person, for an episode where whisper mangled the
    phrase so badly no route can reach it (2086 and 2087, 6 Oct 2026: "learning from an hour today" where he said
    "the learnings from my diary today", and on 2086 no diary-like word in any of 287 captions). It REPLACES the
    detector for this one rebuild; the detector itself is untouched, so no other episode's clip moves. Recorded as
    lfmd_window_by "operator", so a hand-placed window is never mistaken for a detected one.""" 
    ledger = watch.load_ledger()
    keys = [k for k, v in ledger.items() if v.get("episode") == day and v.get("role") == "episode"]
    if not keys: raise SystemExit("no episode clip for day %d in the ledger" % day)
    key = keys[0]; e = ledger[key]
    if e.get("joined_from"):
        raise SystemExit("episode %d is joined from %s and %s: set both back to new in the ledger so the night renders and joins them again" % (day, e["joined_from"], key))
    if e.get("lfmd_note_refused"):
        import approval
        card0 = approval.load_state().get(str(day)) or {}
        waits = refusal_waits(day, e, card0, window)
        watch.save_ledger(ledger)
        if waits == "accepted": return resend_accepted(day, e, card0, ledger)
        if waits: raise SystemExit(waits)
    clip = e.get("local") or ""
    if not clip or not os.path.exists(clip):
        e["status"] = "new"; watch.save_ledger(ledger)
        clip = watch.pull(ledger, key)
        if not clip: raise SystemExit("could not pull %s again" % key)
        e = ledger[key]
    workdir = os.path.join(os.path.dirname(clip), "render_" + key.replace(".insv", ""))
    os.makedirs(workdir, exist_ok=True)
    text, srt = transcribe(clip, workdir)
    segs = srt_segments(open(srt).read())
    by_hand = bool(window)
    import approval
    card = approval.load_state().get(str(day)) or {}
    # A window typed on the command line or the redo list wins; next, the start Kevin gave on the card he sent back.
    note_at = None if by_hand or card.get("verdict") != "changes" else note_learnings_at(card.get("feedback", ""), e)
    heard, unused, unconfirmed = None, None, False
    if by_hand:
        window = check_lfmd_window(window, e.get("duration"), day)
        print("episode %d: Learnings window given by hand, %.2f to %.2f s; the detector is not consulted" % (day, window[0], window[1]))
    else:
        window = lfmd_window(segs)
        # today's finder has searched this episode's words: the output gate's one automatic re-search is done
        e["lfmd_searched"] = {"finder": finder_code(), "found": bool(window), "at": dt.datetime.now().isoformat(timespec="seconds")}
        # and the gate's one automatic retry for a line heard with no clip is done (qa.heard_no_clip_check). Unlike
        # lfmd_searched, a full re-render leaves this alone: the same finder on the same words gives the same answer.
        e["lfmd_retried"] = dict(e["lfmd_searched"])
        if note_at:
            placed, heard = place_from_note(segs, note_at["master"])
            if placed is None and note_time_may_cut(e, window, key, text, ledger):
                # 2 Dec 2026, fix 4 (2212): no Learnings word near his time AND the finder heard no Learnings line anywhere
                # in the episode: his time is the cut, marked unconfirmed. A finder window elsewhere stands (M1, 2132).
                placed = place_at_note_time(segs, note_at["master"]); unconfirmed = placed is not None
            try: placed = placed and check_lfmd_window(placed, e.get("duration"), day)
            except SystemExit as ex:
                # A clip the rules refuse (his time inside the last 20 s of the talk gives one under 20 s) is said and
                # dropped, and the finder decides, as process() does. Uncaught, the rebuild died and redo_requested kept
                # the day and failed it the same way every night (review of PR 948, F1).
                placed, heard, note_at, unused, unconfirmed = None, None, None, dict(note_at, why=unused_why(ex)), False
                print("episode %d: the Learnings time on Kevin's note (%s of the full episode) gave no clip the rules allow (%s); the finder decides"
                      % (day, mmss(unused["full"]), unused["why"]), file=sys.stderr)
            if placed:
                window, by_hand = placed, True
                print("episode %d: Learnings clip placed %s (%s of the full episode), %.2f to %.2f s"
                      % (day, ("at the time on Kevin's note; the captions heard no Learnings line anywhere in the episode" if unconfirmed
                               else "on \"%s\", heard at the time on Kevin's note" % heard[:60]), mmss(note_at["full"]), window[0], window[1]))
            elif note_at:
                unused, note_at = note_at, None
                print("episode %d: the Learnings time on Kevin's note (%s of the full episode) found no Learnings line; the finder decides"
                      % (day, mmss(unused["full"])), file=sys.stderr)
    if not window:
        if e.get("lfmd_searched"): watch.save_ledger(ledger)      # the search is recorded even when it found nothing
        raise SystemExit("episode %d has no diary section in its transcript" % day)
    # Saved BEFORE the new clip is filed: a rebuild that dies half way must not leave the new clip under the old yes
    if e.pop("lfmd_early_ok", None) is not None: watch.save_ledger(ledger)      # a clip cut again is watched again (qa.py accept-early)
    masters = render_masters(clip, workdir, only="9:16")
    title = title_from_transcript(text)
    paths = build_outputs(masters, srt, day, title, workdir, lfmd=window, role="lfmd-only")
    # all three: the captioned clip for the socials, the clean clip and its captions for the YouTube Short. Until 17 Sep
    # 2026 only the first was uploaded, so 1841's rebuilt Learnings stayed blocked at "clean Short 0 s".
    folder, links = publish_to_drive({k: paths[k] for k in ("lfmd", "lfmd_yt", "lfmd_srt") if paths.get(k)}, day, os.path.join(workdir, "transcript.txt"))
    rid, how = find_or_create_record(day, e.get("drive_id"), key, dt.date.fromisoformat(e["date"]))
    if links.get("lfmd"): watch._airtable("PATCH", watch.API + "/" + rid, {"fields": {"Reframed Video URL": links["lfmd"]}})
    e["lfmd_window"] = window; e["lfmd_closes_talk"] = lfmd_closes_talk(segs, window)
    e["lfmd_window_by"] = "operator" if by_hand else "detector"
    note_record(e, note_at, window, heard, unconfirmed, unconfirmed and note_end_confirmed(segs, window))
    if unused: e["lfmd_note_unused"] = {k: v for k, v in (("full", unused["full"]), ("why", unused.get("why"))) if v is not None}
    else: e.pop("lfmd_note_unused", None)
    e.pop("lfmd_doubted_kept", None)      # this rebuild decided the clip afresh
    for k2 in ("lfmd_window_keep", "lfmd_at_keep", "lfmd_window_doubted"): e.pop(k2, None)   # used, as a full render uses them (F2)
    e["lfmd_phrase"] = None if by_hand else lfmd_phrase()      # the gate judges the start by the phrase (983)
    e["lfmd_redone"] = dt.datetime.now().isoformat(timespec="seconds"); e["status"] = "rendered"; e["local"] = clip
    e.setdefault("outputs", {}).update({k: v for k, v in links.items() if v})      # the publisher fetches by these links
    watch.save_ledger(ledger)
    print("episode %d: Learnings clip rebuilt -> %s (record %s)" % (day, "ok" if links.get("lfmd") else "NO DRIVE ID YET", rid))
    import approval
    card = approval.load_state().get(str(day)) or {}
    resubmitted = False
    if card.get("verdict") == "approved":
        # Kevin already approved and asked for the clip to be reinstated before publishing: not sent back for a second yes
        print("episode %d: card already approved; not resubmitted" % day)
        resubmitted = True
        # a block the output gate recorded before this rebuild is read again against the new files (1841, 21 Sep 2026)
        print("episode %d: output gate %s" % (day, "passes on the rebuilt files" if approval.recheck_gate(day) else "still BLOCKED on the rebuilt files"))
    elif card.get("verdict") == "changes":
        # 2060 (17 Sep 2026): Kevin sent the card back with "There are no learnings from my diary on this, which need to be
        # added." A sent-back card needs one receipt line per point. Every point gets one: the rebuild for a point about
        # the clip, and for any other point what the rebuild did and that nothing else changed (7 Oct 2026). Only a
        # card sent back with no note at all has nothing to answer.
        receipt = lfmd_receipt(card.get("feedback", ""), window, intro_at=e.get("intro_at"), unused=(unused or {}).get("full"),
                               why_unused=(unused or {}).get("why"), jingle_s=jingle_of(e),
                               unconfirmed=(note_at or {}).get("full") if unconfirmed else None,
                               end_confirmed=(e.get("lfmd_from_note") or {}).get("end_confirmed"))
        placed_how = ("placed at the time on Kevin's note; the captions heard no Learnings line anywhere in the episode" if note_at and unconfirmed
                      else "placed on the Learnings line heard at the time on Kevin's note" if note_at else "window read off the captions by hand"
                      if by_hand else "found by the detector")
        if receipt and not clear_block(day, card, "the Learnings clip of episode %d was rebuilt from %.1f to %.1f s (%s)"
                                       % (day, window[0], window[1], placed_how)):
            # submit refuses a walled card: the day stays on the rebuild list and the next night tries again
            raise SystemExit("episode %d: the Learnings clip is rebuilt but the card's TOOL wall could not be lifted" % day)
        if receipt:
            with tempfile.NamedTemporaryFile("w", suffix=".txt", delete=False) as fh:
                fh.write(receipt); rpath = fh.name
            try: approval.refresh_card(day, receipt=rpath); resubmitted = True
            except SystemExit as ex:
                detail = note_time_refusal(e, day)
                if not detail: raise
                record_note_refusal(day, e, card, detail); watch.save_ledger(ledger)
                raise SystemExit("episode %d %s: %s" % (day, NOTE_REFUSED_WAITS, str(ex)[-200:]))
            finally: os.remove(rpath)
        else:
            print("episode %d: Kevin sent the card back with no note, so there is nothing to answer; the card is left for a person to resubmit" % day, file=sys.stderr)
            # The clip is built; only the resubmission is left, and the Publishing page shows the card as sent back.
            # Kept listed, 2062 was rebuilt every night from 18 to 20 Sep 2026 while nobody resubmitted it.
            # release_hold, not just the redo line: nothing else would ever lift a hold on this day (review, 21 Sep 2026).
            # Safe, because a sent-back card cannot publish until Kevin approves the resubmitted one.
            if links.get("lfmd") and links.get("lfmd_yt"): release_hold(day)
    elif not card.get("task"):
        # 2073 (27 Sep 2026): the output gate held the day before any card went up, which is exactly the case its own
        # message sends here. There is no card to refresh: the night's `approval.py run --pending` raises it now the
        # Learnings clip exists. Before, refresh_card raised "no card to refresh", the rebuild counted as FAILED and
        # stayed on the redo list, to be rebuilt again every night.
        print("episode %d: no card yet; the night's approval run raises it now the Learnings clip exists" % day)
        resubmitted = True
    else:
        approval.refresh_card(day); resubmitted = True
    if links.get("lfmd") and links.get("lfmd_yt") and resubmitted: release_hold(day)
    return paths["lfmd"]


DISPATCH = os.path.join(os.path.dirname(HERE), "agent-dispatch.py")
_DISPATCH_MOD = []


def _dispatch_mod():
    """agent-dispatch.py loaded once, so the receipt rules here are the submit gate's own."""
    if not _DISPATCH_MOD:
        import importlib.util
        spec = importlib.util.spec_from_file_location("agent_dispatch", DISPATCH)
        mod = importlib.util.module_from_spec(spec); spec.loader.exec_module(mod)
        _DISPATCH_MOD.append(mod)
    return _DISPATCH_MOD[0]


def feedback_points(feedback):
    """Kevin's feedback split into points exactly as agent-dispatch's submit gate splits it."""
    return _dispatch_mod().feedback_points(feedback)


LEARN_RE = re.compile(r"learn|diary|dairy|lfmd", re.I)       # a point about the Learnings from my diary clip (2060, 17 Sep 2026)
SHOW_NAME_RE = re.compile(r"diary of (?:a |the )?r\w*(?:\s+p\w*)?", re.I)   # "Diary of a Runpreneur" (whisper: "Ron Prenner") is the show, not the clip
BULLET_RE = re.compile(r"^\s*(?:[-*•]+|\d+[.)])\s+")


JINGLE_RE = re.compile(r"jingle|intro\s+(?:music|sound|clip|sting)", re.I)
# A time as Kevin writes it. Each piece is its own named group, so one function reads all of them (clock_seconds).
#   "00:00:26", "00:00:26s", "0:26", "4:32"            hours optional, seconds under 60, never "4:30pm"
_CLOCK = r"(?:(?P<h>\d{1,2}):)?(?P<cm>\d{1,2}):(?P<cs>[0-5]\d(?:\.\d+)?)s?\b(?!\s*[ap]\.?m\b)"
#   "26 seconds", "26 secs", "26s"
_SECS = r"(?P<ss>\d{1,3}(?:\.\d+)?)\s*(?:seconds?\b|secs?\b|s\b)"
#   "4 minutes and 31 seconds", "6 minutes 25 seconds", "4m50s", "7 minutes"   ("4 more" is not "4 m")
_MINSEC = (r"(?P<mm>\d{1,2})\s*(?:minutes?\b|mins?\b|m(?=\s*\d+(?:\.\d+)?\s*(?:seconds?\b|secs?\b|s\b)))\s*(?:and\s+)?"
           r"(?:(?P<ms>[0-5]?\d(?:\.\d+)?)\s*(?:seconds?\b|secs?\b|s\b))?(?!\s*(?:and\s+)?\d)")   # "5 minutes 20": no time, never 5:00
#   "5m55", "5m 55", "6m40" with no seconds unit (2 Dec 2026, review of PR 1076: "5m55" read as 5:00). The m form above
#   now needs its seconds unit, so a bare "5m55" is read here as 5:55 and never as 5 minutes.
_MSHORT = r"(?P<xm>\d{1,2})\s*m\s*(?P<xs>[0-5]?\d)\b(?!\s*(?:seconds?|secs?|s)\b)"
_HEDGE = r"(?:(?:about|around|roughly|approximately|exactly|precisely|just|the)\s+)*"     # "around about the 6:30 mark" (2062)
# THE JINGLE: "at 26 seconds", "at about 33 seconds", and since 16 Nov 2026 "at exactly 27 seconds", "at 00:00:26"
# and "at 00:00:26s". Those last three are Kevin's own wording on 1808 (20 Oct) and 2113 (2 and 5 Nov), proved on
# 15 Nov to read as nothing, so those redos fell back to the same detector and 2113 came back again (lessons sort,
# line 59). The preposition is still required: "I leave a pause after the intro of maybe 5 seconds" and "look for
# that 5-second pause" describe the PAUSE's length, not where the cut goes, and both are in the notes that bounced
# 2100 three nights running.
CUT_AT_RE = re.compile(r"\bat\s+" + _HEDGE + r"(?:" + _CLOCK + r"|" + _SECS + r")", re.I)
CUT_FROM_NOTE_MIN_S = 8.0     # a cut inside the first 8 s is the "jingle leads the episode" case, never a typed figure
# THE LEARNINGS CLIP: "about 7 minutes and 8 seconds in", "at around 4:32 of the main episode", "at 4m50s",
# "at exactly 4 minutes and 37 seconds" (2087, 2095, 2096, 2097, 2112, 2121, 2122, 2132, 1799: twelve notes from
# 5 Oct to 31 Oct 2026, and nothing read any of them). Minutes are required: the section closes the talk, so a
# seconds-only figure is never its start, and that keeps "a pause of about 5 seconds" out. "About 2 minutes long"
# is a length, not a time.
LEARN_AT_RE = re.compile(r"\b(?:at|about|around|roughly|approximately|exactly|precisely|from)\s+" + _HEDGE
                         + r"(?:" + _CLOCK + r"|" + _MSHORT + r"|" + _MINSEC + r")(?!\s*long\b)", re.I)
NOTE_SENTENCE_RE = re.compile(r"(?<=[.!?])\s+|\n+")


def clock_seconds(m):
    """Seconds from a CUT_AT_RE or LEARN_AT_RE match, whichever of its forms matched."""
    g = m.groupdict()
    if g.get("cs") is not None:
        return int(g.get("h") or 0) * 3600 + int(g["cm"]) * 60 + float(g["cs"])
    if g.get("xm") is not None:
        return int(g["xm"]) * 60 + float(g["xs"])
    if g.get("mm") is not None:
        return int(g["mm"]) * 60 + float(g.get("ms") or 0)
    return float(g["ss"])


def about_jingle(point):
    """Whether one point of Kevin's note is about where the intro jingle goes."""
    return bool(JINGLE_RE.search(point or ""))


def note_sentences(feedback):
    """Every sentence of Kevin's note, his [date] stamps dropped. Unlike feedback_points, a short one counts:
    "Everyday learnings for my diary." (2097, 8 Oct) is five words and still says what the next sentence is about."""
    text = re.sub(r"^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}\]\s*", "", str(feedback or ""), flags=re.M)
    return [s.strip() for s in NOTE_SENTENCE_RE.split(text) if s.strip()]


# A sentence about how LONG the clip runs, or where it ENDS, gives no start: "It should end at 8:05", "The learnings
# clip should run for about 2 minutes" (review of PR 948, 16 Nov 2026).
LENGTH_WORDS_RE = re.compile(r"\b(?:end|ends|ending|ended|finish\w*|length|lasts?|lasting|runs?\s+for|how\s+long)\b"
                             r"|\d\s*(?:minutes?|mins?|seconds?|secs?)\s+long\b", re.I)


# The ONE sentence a Learnings time may come from without naming the clip (Kevin, 16 Nov 2026, on PR 957): the one
# straight after a Learnings sentence, when it is plainly about that clip. It starts with It, This or That, says where
# the clip starts, and names no other part of the episode. 2112's 26 Oct note: "Learnings from my diary is wrong. It
# should kick in at around 4:32 of the main episode." "The jingle should start at 0:05" never qualifies.
FOLLOW_ON_RE = re.compile(r"^\W*(?:it|this|that)\b", re.I)
FOLLOW_START_RE = re.compile(r"\b(?:kick(?:s|ed|ing)?\s+in|start\w*|begin\w*|began|come[s]?\s+in|came\s+in|should\s+be\s+at)\b", re.I)
OTHER_PART_RE = re.compile(r"\b(?:jingle|intro\w*|title\w*|summary|short\w*|thumbnail\w*|teaser|banner)\b", re.I)


def note_figures(feedback, topic, figure_re):
    """Every figure figure_re finds in a sentence of Kevin's note that NAMES `topic` itself ('jingle' or
    'learnings'). A time never carries into or out of a neighbouring sentence (review of PR 948, 16 Nov 2026):
    "The jingle is in the right place. The thumbnail at 0:45 shows the wrong frame." must not move the jingle to
    45 s. The price is paid knowingly: 2100's "The jingle is still in the wrong place. It should appear at about 33
    seconds" now gives no figure and the pause detector decides, as it does for a jingle note with no time. A
    Learnings sentence about length or the end of the clip gives no start. The one exception is a Learnings
    follow-on sentence (FOLLOW_ON_RE above), and only for the Learnings clip."""
    out, sents = [], note_sentences(feedback)
    for i, s in enumerate(sents):
        if topic == "jingle" and not about_jingle(s): continue
        if topic == "learnings" and LENGTH_WORDS_RE.search(s): continue
        if topic == "learnings" and not about_learnings(s):
            follows = i > 0 and about_learnings(sents[i - 1]) and not LENGTH_WORDS_RE.search(sents[i - 1])
            if not (follows and FOLLOW_ON_RE.search(s) and FOLLOW_START_RE.search(s) and not OTHER_PART_RE.search(s)): continue
        out += [round(clock_seconds(m), 2) for m in figure_re.finditer(s)
                if topic != "learnings" or not about_learnings(s) or learnings_owns_time(s, m)]
    return out


# A time in a Learnings sentence belongs to the clip only when no other subject sits between it and the nearest
# Learnings word (2 Dec 2026, review of PR 1076): "The learnings from my diary clip is missing and the thumbnail at
# 2:10 is blurry" read as a Learnings start at 2:10. Unsure is no time.
OTHER_SUBJECT_RE = re.compile(r"\b(?:jingle|intro\w*|title\w*|summary|short\w*|thumbnail\w*|teaser|banner|music|caption\w*|"
                              r"subtitle\w*|audio|sound|volume)\b", re.I)


def learnings_owns_time(sentence, m):
    """True when the time matched by `m` sits in the same clause as the nearest Learnings word, with no other
    subject (OTHER_SUBJECT_RE) between them."""
    show = [(x.start(), x.end()) for x in SHOW_NAME_RE.finditer(sentence)]
    words = [w for w in LEARN_RE.finditer(sentence) if not any(a <= w.start() < b for a, b in show)]
    if not words: return False
    def gap(w): return sentence[w.end():m.start()] if w.end() <= m.start() else sentence[m.end():w.start()]
    nearest = min(words, key=lambda w: len(gap(w)))
    return not OTHER_SUBJECT_RE.search(gap(nearest))


def learnings_times_unused(feedback):
    """The receipt clause when Kevin's note carries a Learnings-style time that was NOT used, else ''. Said so he
    never reads a rebuild as following a time it ignored (Kevin, 16 Nov 2026, on PR 957)."""
    about, used = learnings_time_from(feedback)
    if not about or used is not None: return ""
    seen = sorted({round(clock_seconds(m)) for x in note_sentences(feedback) if not OTHER_PART_RE.search(x) and not about_jingle(x)
                   for m in LEARN_AT_RE.finditer(x)} - {0})      # a jingle or title time is not a Learnings time left unused
    if not seen: return ""
    read = {v for v in note_figures(feedback, "learnings", LEARN_AT_RE) if v > 0}
    return "the time%s on your note (%s) %s not used: %s" % (
        "s" if len(seen) > 1 else "", " and ".join(mmss(v) for v in seen), "were" if len(seen) > 1 else "was",
        "the note gives two different times for the clip" if len(read) > 1 else
        "%s not in a sentence about the Learnings clip" % ("they are" if len(seen) > 1 else "it is"))


def jingle_cut_from(feedback):
    """(about, seconds) read off a sent-back card: whether Kevin's note has a point about the jingle, and the
    timestamp he gave for it, or None when he gave none.

    Findings 20261018-ceo-memory-sweep-973 and 20261025-phase-3-1077. He gave a figure on 2100 ("about 33
    seconds") and on 2113 ("at 26 seconds") and nothing could act on either, so each redo re-rendered the same
    cut and the card came straight back. Two different figures in one note is NOT guessed at: it returns None and
    the detector runs, because a wrong cut asserted from a guess is the thing that bounced four times."""
    text = feedback or ""
    if not any(about_jingle(pt) for pt in feedback_points(text)): return False, None
    found = {v for v in note_figures(text, "jingle", CUT_AT_RE) if v >= CUT_FROM_NOTE_MIN_S}
    if len(found) != 1: return True, None
    return True, found.pop()


def learnings_time_from(feedback):
    """(about, seconds) for the Learnings clip: whether Kevin's note has a point about it, and the time he gave
    for where it starts, ON THE FULL EPISODE he watched (master_time puts it on the recording's clock), or None.
    Two different times is not guessed at: on 2112 (13 Oct 2026) he wrote "about 4:30" for this episode and "about
    6 minutes and 30 seconds in" for a different one, in the same note."""
    text = feedback or ""
    if not any(about_learnings(s) for s in note_sentences(text)): return False, None
    found = {v for v in note_figures(text, "learnings", LEARN_AT_RE) if v > 0}
    if len(found) != 1: return True, None
    return True, found.pop()


# A Learnings sentence saying the clip is in the WRONG PLACE (gap left by PR 948, 16 Nov 2026), matched on his own
# phrases only: "is still not in the right place" (2121, 2112, 2122), "is wrong" (2112), "is not correct" (2112),
# "clipped the wrong section" (2081), "find the learnings from my diary again" (2130). Bare words ("wrong", "redo",
# "again") fired on praise and on notes about something else (review of PR 957: "is fine but please redo the jingle",
# "Nothing wrong with the learnings", "spot on again", "cut off too early again"), so a sentence that praises, names
# another part of the episode, or talks about the clip's end or look never fires. Missing one keeps the old behaviour.
LEARN_DOUBT_RE = re.compile(r"\b(?:wrong\s+(?:place|section|part|bit|spot)|(?:is|are|was|were)\s+(?:still\s+)?(?:wrong|incorrect)"
                            r"|(?:is|are|was|were)(?:\s+still)?\s+not\s+(?:in\s+the\s+right\s+place|correct|right)"
                            r"|(?:is|are|was|were)n['’]t\s+(?:in\s+the\s+right\s+place|correct|right)"
                            r"|find\s+(?:the\s+)?learn\w*\b.*\bagain)\b", re.I)
LEARN_LOOK_RE = re.compile(r"\b(?:nothing|fine|good|great|spot\s+on|perfect|jingle|intro|title|banner|subtitle\w*|caption\w*|text|"
                           r"wording|words?|font|spell\w*|thumbnail|summary|teaser|audio|sound|volume|music|fit|fits|cut\s+off|"
                           r"cuts\s+off|too\s+(?:early|late|short|long)|end\w*|length)\b", re.I)


def learnings_doubted(feedback):
    """Whether Kevin's note says the Learnings clip is in the wrong place WITHOUT a time for where it starts. Then the
    hand-placed window is not carried through the re-render as the answer (redo_day parks it as lfmd_window_doubted):
    2121's 31 Oct note re-rendered the same window and the card came back "(the same section as before)"."""
    about, t = learnings_time_from(feedback)
    if not about or t is not None: return False
    return any(about_learnings(s) and LEARN_DOUBT_RE.search(s) and not LEARN_LOOK_RE.search(s) for s in note_sentences(feedback))


def master_time(full_s, intro_at, jingle_s=None):
    """A time on the FULL episode, the video Kevin watches and writes his times against, as a time on the recording
    the clips are cut from. The full episode has the jingle spliced in at intro_at (insert_intro), so everything
    after it sits jingle_s later than in the recording. Proved on 2121 (16 Nov 2026): he wrote "exactly 4 minutes
    and 37 seconds", which is where "the latest on my diet for this day" starts in the full episode's captions; the
    window placed by hand at 276.74 s on the RECORDING started 7 s after that, and the card came back twice more.
    None when the render recorded no jingle cut: the shift is not guessed. A time inside the jingle maps to the
    cut. jingle_s defaults to the measured jingle length (INTRO_SECONDS_FALLBACK), so no file is read here."""
    if intro_at is None or full_s is None: return None
    j = INTRO_SECONDS_FALLBACK if jingle_s is None else float(jingle_s)
    t, at = float(full_s), float(intro_at)
    if t < at: return round(t, 2)
    return round(max(at, t - j), 2)


def jingle_of(entry):
    """The jingle length the render of this ledger entry spliced in (jingle_seconds, recorded from 16 Nov 2026), else
    INTRO_SECONDS_FALLBACK, which is what every earlier render used. A value that is not a plausible length is not
    trusted. Every reader of his times goes through this, so the clock follows the jingle file (review of PR 948, F4)."""
    try:
        raw = (entry or {}).get("jingle_seconds")
        j = None if isinstance(raw, bool) else float(raw)
        if j is not None and math.isfinite(j) and 0 < j < 60: return j
    except (TypeError, ValueError):
        pass
    return INTRO_SECONDS_FALLBACK


def full_time(master_s, intro_at, jingle_s=None):
    """The other way: a time on the recording as a time on the full episode, for anything Kevin reads (receipts).
    The recording's own time when no jingle cut is recorded."""
    if intro_at is None: return float(master_s)
    j = INTRO_SECONDS_FALLBACK if jingle_s is None else float(jingle_s)
    return round(float(master_s) + (j if float(master_s) >= float(intro_at) else 0.0), 2)


LEARN_SNAP_S = 1.5    # a player shows 4:37 for 277.0 to 277.99, so the phrase starts at most this far before his figure


def lfmd_window_at(segments, start, min_len=20.0, max_len=180.0):
    """(start, end) of a Learnings section whose START is given (Kevin's time, on the recording's clock), or None
    when it is past the end of the recording. The start moves back to the nearest caption that begins up to
    LEARN_SNAP_S before it, never further; the end is found exactly the way lfmd_window finds it (the first sign-off after the
    segment the start falls in, held to the same floor and ceiling). The selftest holds the two together: on the
    detector's own start this returns the detector's own window."""
    if not segments: return None
    start = float(start)
    if start >= segments[-1][1]: return None
    snap = [a for a, _, _ in segments if start - LEARN_SNAP_S <= a <= start]
    if snap: start = max(snap)          # the caption nearest his figure, so dense captions never pull it further back
    i = max([k for k, (a, _, _) in enumerate(segments) if a <= start] or [0])
    end = segments[-1][1]
    for a, b, t in segments[i + 1:]:
        if SIGNOFF_RE.search(t):
            end = b; break
    if end - start < min_len: end = min(segments[-1][1], start + min_len)
    if end - start > max_len:
        ends = [b for _, b, _ in segments if start + min_len <= b <= start + max_len]
        end = ends[-1] if ends else start + max_len
    return (round(start, 2), round(end, 2))


# HIS TIME IS WHERE TO LOOK, NEVER A CUT ON ITS OWN (review of PR 948, 16 Nov 2026). The clip starts at his time only
# when a Learnings word is heard within NOTE_LOOK_BACK_S before it or NOTE_LOOK_AHEAD_S after it; otherwise the clip
# is decided as before (a window kept by hand, else the finder, else none) and the 40% rule still judges it. Back-test
# of the 13 times his notes gave (11 episodes) against the full episodes' captions: 10 sit 0 to 4 s after the spoken
# line ("about 7 minutes and 8 seconds" on 2096, the line at 7:04.5) and start on it. 2132's "4m50s", the 5:05 given to
# 2121 on 19 Oct (2122's) and 2095's 5:15 have no Learnings word near them, so they move nothing.
LEARN_NEAR_RE = re.compile(r"\b(?:learn\w*|lesson\w*|latest|diar\w*|diet|dairy)\b", re.I)
NOTE_LOOK_BACK_S, NOTE_LOOK_AHEAD_S = 6.0, 2.0


SENTENCE_END_RE = re.compile(r"[.!?][\"'”’)\]]*\s*$")
STRONG_LEARN_RE = re.compile(r"\b(?:learn\w*|lesson\w*)\b", re.I)


def place_from_note(segments, master_s):
    """(window, heard) for the Learnings start Kevin gave, on the recording's clock: the clip from the Learnings words
    heard at his time, and those words. (None, None) when no Learnings word is heard near it.

    The earliest caption with a Learnings word near his time starts the clip. It is stepped past ONLY when it closes a
    sentence, is not the line itself (no learn/lesson word, and the clip finder does not read it as the line), and the
    next caption in his look IS the line by the finder's own reading (lfmd_said): "...watching my diet." then "So the
    learnings from my diary today" (review of PR 948, F5). A line the transcriber turned into weak words ("The latest
    from my diary." then "Diet wise I have been good.") is never stepped past: the finder reads the first as the line
    and the second as nothing (review of PR 957)."""
    t = float(master_s)
    near = [k for k, (a, b, x) in enumerate(segments) if a <= t + NOTE_LOOK_AHEAD_S and b >= t - NOTE_LOOK_BACK_S and LEARN_NEAR_RE.search(x)]
    if not near: return None, None
    i, text = 0, lambda j: segments[near[j]][2]
    while (i + 1 < len(near) and SENTENCE_END_RE.search(text(i)) and not STRONG_LEARN_RE.search(text(i))
           and not lfmd_said(text(i)) and lfmd_said(text(i + 1))):
        i += 1
    a, _, heard = segments[near[i]]
    return lfmd_window_at(segments, a), " ".join(heard.split())


def note_learnings_at(feedback, entry):
    """{"full": s, "master": s} for the Learnings start Kevin gave on this note, or None (no time, two times, or a
    render with no jingle cut recorded, so his figure cannot be put on the recording's clock). Says which."""
    about, full_s = learnings_time_from(feedback)
    if not about or full_s is None: return None
    raw = master_time(full_s, (entry or {}).get("intro_at"), jingle_of(entry))
    if raw is None:
        print("episode %s: Kevin gave the Learnings clip at %s of the full episode, but the last render recorded no jingle "
              "cut, so it cannot be put on the recording's clock; the finder decides" % ((entry or {}).get("episode"), mmss(full_s)),
              file=sys.stderr)
        return None
    return {"full": full_s, "master": raw}


def place_at_note_time(segments, master_s):
    """The ONE case Kevin's time is the cut on its own (2 Dec 2026, fix 4; finding 20261011-agent-dispatch-826, episode
    2212): no Learnings word near his time AND the clip finder heard no Learnings line anywhere in the episode AND no
    window kept or placed by hand, so without it there is no clip and the sent-back card is stuck for ever. Callers check
    those conditions; everywhere else M1 stands (review of PR 948: his time is where to look, never a cut on its own).
    The start snaps back to a caption that begins up to LEARN_SNAP_S before his time, and the end is found exactly as for
    a caption-found start (lfmd_window_at: the first sign-off after it, held to the same floor and ceiling). None when his
    time is past the end of the recording. Recorded as UNCONFIRMED (note_record) and said on the receipt, the gate's
    proof line and the top of the card."""
    return lfmd_window_at(segments, master_s)


def note_cut_window(e):
    """The window an earlier note-time cut placed on this entry (rounded), or None."""
    n = (e or {}).get("lfmd_from_note") or {}
    try: return [round(float(x), 2) for x in n["window"]] if n.get("unconfirmed") is True else None
    except (KeyError, TypeError, ValueError): return None


def hand_windows(e, kept=None, doubted=None):
    """Every window a person placed on this entry: kept through a re-render, doubted by a note with no time, or on the
    entry as placed by hand ("operator"). A window an earlier note-time cut placed is HIS time, not a hand window, so
    his newer time can move it."""
    mine, out = note_cut_window(e), []
    cands = [kept if kept is not None else e.get("lfmd_window_keep"), doubted if doubted is not None else e.get("lfmd_window_doubted")]
    if e.get("lfmd_window_by") == "operator": cands.append(e.get("lfmd_window"))
    for w in cands:
        try: r = [round(float(x), 2) for x in w] if w else None
        except (TypeError, ValueError): r = w or None
        if r and r != mine: out.append(w)
    return out


def joined_or_joining(key, e, text, ledger):
    """Why this clip is one part of an episode joined from two recordings, or ''. Kevin's times are on the JOINED
    episode's clock, so a cut on one part's own clock is the wrong place (review of PR 1076, M2)."""
    if e.get("joined_from"): return "it is joined from two recordings"
    if is_continuation(key, text): return "it is a later part of a two-part episode"
    # Matched on the EPISODE, as process() finds the part it joins to: a recording day can also hold a catch-up
    # episode for the day before (2131 was recorded on day 2132), and that is not a part of this one.
    ep = e.get("episode")
    for k2, v in (ledger or {}).items():
        if k2 == key or ep is None or v.get("episode") != ep: continue
        if v.get("role") == "part" or v.get("joined_into") or v.get("joined_from"): return "its episode has a joined part"
        if v.get("role") == "episode" and v.get("status") == "rendered": return "another recording of its episode has rendered"
    if next_part_waits(key, e, ledger or {}): return "a later part of its episode waits to be joined to it"
    return ""


def next_part_waits(key, e, ledger):
    """keep_for_next_part, matched on the EPISODE once it is known (review of PR 1076, S1): another episode's catch-up
    clip recorded the same day and not yet pulled is not a part of this one. A waiting clip counts when its entry or its
    name ("2300 Full Part 2") gives this episode. Before the first render resolves the episode, the day decides, as
    keep_for_next_part does."""
    ep = e.get("episode")
    if ep is None: return keep_for_next_part(key, e, ledger)
    for k2, v in ledger.items():
        if k2 == key or v.get("status") not in ("new", "pulled", "pulling"): continue
        if not ((part_number(k2) or 0) >= 2 or (v.get("size") or 0) >= PART_KEEP_MIN_BYTES): continue
        named = watch.DAY_NAMED_RE.match((k2 or "").strip())
        if v.get("episode") == ep or (named and int(named.group(1)) == ep): return True
    return False


def note_time_may_cut(e, window, key=None, text="", ledger=None, kept=None, doubted=None):
    """True only in the one case Kevin's time may be the cut on its own (2 Dec 2026, fix 4): the clip finder heard no
    Learnings line anywhere in the episode, no window was placed by hand, and the episode is one recording. Everywhere
    else M1 of the PR 948 review stands and the output is origin/main's."""
    if window: return False
    if hand_windows(e, kept, doubted): return False
    if key is not None and joined_or_joining(key, e, text, ledger): return False
    return True


def note_end_confirmed(segments, window):
    """True when the window ends on a heard sign-off."""
    return bool(window) and any(round(b, 2) == round(float(window[1]), 2) and SIGNOFF_RE.search(t) for _, b, t in segments)


def note_record(e, note_at, window, heard=None, unconfirmed=False, end_confirmed=None):
    """Keep on the ledger that THIS window starts at the time on Kevin's note: on the Learnings words heard there (and
    those words), or, in the one case place_at_note_time allows, at his time with no Learnings line heard anywhere,
    marked unconfirmed. The output gate (qa.lfmd_position) takes heard words as evidence; an unconfirmed window is still
    judged by the share rule and its proof line carries the mark. A window carried through a later re-render keeps the
    record only while it is still the same window."""
    if note_at and heard:
        e["lfmd_from_note"] = {"full": note_at["full"], "master": note_at["master"], "window": list(window), "heard": heard}
    elif note_at and unconfirmed and window:
        e["lfmd_from_note"] = {"full": note_at["full"], "master": note_at["master"], "window": list(window), "heard": "", "unconfirmed": True,
                               "end_confirmed": bool(end_confirmed)}
    elif window is None or (e.get("lfmd_from_note") or {}).get("window") != list(window):
        e.pop("lfmd_from_note", None)


def note_unconfirmed_words(full_s, end_confirmed=None):
    """The receipt clause for a clip placed at his time because the captions heard no Learnings line anywhere. With no
    sign-off heard after it, its end is the length rule's, and the clause says so (review of PR 1076, S1)."""
    return ("placed at the time on your note (%s), because the captions did not hear the Learnings line anywhere in "
            "this episode%s" % (mmss(full_s), "; no sign-off was heard after it, so its end is not confirmed either"
                                if end_confirmed is False else ""))


def note_unused_words(full_s, where, why=None):
    """The receipt clause when his time found nothing (review of PR 948): said plainly, with where the clip came from.
    `why` is set when a Learnings line WAS heard there but the clip it gives is one the rules refuse (F1)."""
    if why: return "your time (%s) gave no clip the rules allow (%s); the clip is from %s" % (mmss(full_s), why, where)
    return "your time (%s) found no Learnings line; the clip is from %s" % (mmss(full_s), where)


def unused_why(ex):
    """check_lfmd_window's refusal in his words, without the 'episode N:' it starts with."""
    return re.sub(r"^episode \S+:\s*", "", str(ex)).strip()[:160]


def mmss(s):
    return "%d:%02d" % (int(s) // 60, int(s) % 60)


def about_learnings(point):
    """Whether one point of Kevin's note is about the Learnings from my diary clip. The show's own name does not count:
    "the title should say Diary of a Runpreneur" is about the title (review, 7 Oct 2026)."""
    return bool(LEARN_RE.search(SHOW_NAME_RE.sub(" ", point or "")))


# HOW the video is made, not WHICH footage is used. A re-render on unchanged code produces the same
# picture, so answering one of these points with "the day is re-rendered; nothing else is changed"
# claims the point was handled when nothing touched it. 15 Oct 2026, finding 20261015-phase-3-889:
# day 2106 came back with four points, two of them about stabilisation getting jolty, and all four
# got the same sentence. The real cause (29.97 fps resampled to 24) was found two days later by a
# different route, by luck. Deliberately narrow: a word here only changes the receipt LINE and files
# a finding, it never stops the re-render.
NEEDS_CODE_RE = re.compile(
    r"\b(stabilis\w*|stabiliz\w*|jolty|judder\w*|jerky|jerk|stutter\w*|shaky|shake|wobbl\w*"
    r"|frame ?rate|fps|dropped frames|blurr\w*|out of focus|pixelat\w*"
    r"|out of sync|lip ?sync|audio level\w*|volume"
    # TIMING and TEXT FIT, added 21 Oct 2026 (finding 20261021-phase-3-1021). The words above cover a
    # picture that shakes and nothing else, so two whole classes of "how it is made" still got the
    # dishonest line, measured on the receipts parked in content_engine_resubmit:
    #   2100, 18 Oct: "Still not timed correctly. Try again." — his SECOND timing complaint on that day,
    #     and the receipt told him the day was re-rendered and nothing else changed, both times.
    #   2114, 15 Oct: "The wording doesn't fit on the title card" — answered the same way, while the
    #     actual fix (measured text fitting, overlays.py) was written five days later by another route.
    # Each of those is a layout or an edit decision in the code: re-rendering reproduces it exactly.
    r"|mistimed|timing|timed)\b", re.I)

# Phrases, because the single words that carry these points mean nothing on their own: "fit", "long"
# and "over" appear in ordinary notes about footage ("the long climb", "the bit over the bridge"), so a
# bare word here would send footage points down the code lane and stop filing the ones that matter.
NEEDS_CODE_PHRASE_RE = re.compile(
    r"(does ?n.?t fit|do ?n.?t fit|does not fit|do not fit|did ?n.?t fit|did not fit|won.?t fit|will not fit"
    r"|not fit(?:ting)?\b|fit on the|fits? in the (?:card|box|frame|banner)|overflow\w*|overlap\w*"
    r"|cut ?off|cuts? off|runs? (?:past|over|off)|off ?screen|off the (?:screen|card|edge)"
    r"|too (?:long|wide|big|small) (?:for|to fit)|wrong size|not timed|never times|times? (?:it )?wrong"
    r"|too (?:early|late)|out of time)", re.I)


def needs_code_change(point):
    """Whether this point of Kevin's note is about how the video is MADE, which only a code change reaches."""
    text = point or ""
    return bool(NEEDS_CODE_RE.search(text) or NEEDS_CODE_PHRASE_RE.search(text))


def receipt_points(feedback):
    """Kevin's note as the points a receipt answers, one line each. Split where agent-dispatch's gate splits it
    (sentence ends and new lines, his [date] stamps dropped), so there is a line for every point the gate counts. A
    piece too short to be a point on its own ("Thanks." or "- fix the title") rides with the point after it, the last
    with the one before, so no word of his note goes without a line. Bullet marks are dropped from the words shown.
    [] only when there is no note at all."""
    ad = _dispatch_mod()
    text = re.sub(r"^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}\]\s*", "", str(feedback or ""), flags=re.M)
    parts = [p.strip() for p in re.split(r"(?<=[.!?])\s+|\n+", text) if p.strip()]
    groups, short = [], []
    for p in parts:
        if len(p.split()) >= ad.RECEIPT_MIN_WORDS: groups.append(short + [p]); short = []
        else: short.append(p)
    if short:
        if groups: groups[-1] += short
        else: groups = [short]
    show = lambda p: " ".join(BULLET_RE.sub("", p).replace("→", "to").replace("->", "to").split())
    out = [" ".join(w for w in (show(x) for x in g) if w) or " ".join(" ".join(g).split()) for g in groups]
    gate = feedback_points(feedback)
    return out if len(out) >= len(gate) else [show(p) or p for p in gate]     # never fewer lines than the gate asks for


def answer_points(points, learnings_change, other_change, code_change=None):
    """'- <his point> → <what changed>' for each point: the Learnings answer for a point about that clip, the other
    answer for anything else. Never refuses a point for want of a keyword (Kevin, 7 Oct 2026: 2062's rebuilt card sat
    61.7 h unsent because one sentence carried its topic in a pronoun).

    `code_change` answers a point about how the video is made (needs_code_change): a re-render on the current code
    does not touch it, and saying so is the whole point of the line."""
    def answer(p):
        if about_learnings(p): return learnings_change
        if code_change and needs_code_change(p): return code_change
        return other_change
    return "".join("- %s → %s\n" % (p, answer(p)) for p in points)


def window_words(window, intro_at=None, jingle_s=None):
    """'4:37 to 5:50 of the full episode' when the jingle cut is known (the clock Kevin reads his times off), else
    the recording's own '4:30 to 5:43'. Until 16 Nov 2026 every receipt gave the recording's clock, 7 s behind the
    video he watches, so 2121's said "4:36" while the clip started 7 s after the 4:37 he had asked for. jingle_s is
    the entry's own jingle length (jingle_of)."""
    if intro_at is None: return "%s to %s" % (mmss(window[0]), mmss(window[1]))
    return "%s to %s of the full episode" % (mmss(full_time(window[0], intro_at, jingle_s)), mmss(full_time(window[1], intro_at, jingle_s)))


def lfmd_receipt(feedback, window, points=None, intro_at=None, unused=None, why_unused=None, jingle_s=None, unconfirmed=None,
                 end_confirmed=None):
    """One '- <his point> → <what changed>' line per point after a Learnings rebuild. A point about the clip is answered
    with the rebuild; any other point says what the rebuild did and that nothing else on the episode changed, so he can
    see at once if a point needed more. '' only when he left no note (7 Oct 2026; before, '' whenever any point lacked
    a Learnings word, and 2062 and 2086 were left for a person). `unused` is the time on his note that found no
    Learnings line, said plainly with where the clip came from instead."""
    pts = points if points is not None else receipt_points(feedback)
    if not pts: return ""
    clip = "the Learnings from my diary clip is rebuilt from %s" % window_words(window, intro_at, jingle_s)
    if unconfirmed is not None: clip += " (%s)" % note_unconfirmed_words(unconfirmed, end_confirmed)
    elif unused is not None: clip += " (%s)" % note_unused_words(unused, "the clip finder", why_unused)
    elif learnings_times_unused(feedback): clip += " (%s)" % learnings_times_unused(feedback)
    return answer_points([p.strip() for p in pts], clip + " and goes to the socials and the YouTube Short with this episode",
                         "rebuilt to this note: " + clip + "; nothing else on the episode changed")


def check_lfmd_window(window, duration, day):
    """A hand-read (start, end) checked against the SAME bounds the detector holds itself to, so a typed window can
    never produce a clip the detector would have refused. Raises SystemExit naming what is wrong."""
    import inspect
    lo = inspect.signature(lfmd_window).parameters["min_len"].default
    hi = inspect.signature(lfmd_window).parameters["max_len"].default
    try: start, end = float(window[0]), float(window[1])
    except (TypeError, ValueError, IndexError): raise SystemExit("episode %d: window must be two numbers, got %r" % (day, window))
    if not end > start: raise SystemExit("episode %d: window end %.2f is not after its start %.2f" % (day, end, start))
    if start < 0: raise SystemExit("episode %d: window starts before the recording (%.2f)" % (day, start))
    if not lo <= end - start <= hi:
        raise SystemExit("episode %d: window is %.1f s, outside the %.0f to %.0f s a Learnings clip is allowed to be" % (day, end - start, lo, hi))
    if duration and end > float(duration) + 0.5:
        raise SystemExit("episode %d: window ends at %.2f s but the episode is %.1f s long" % (day, end, float(duration)))
    return (round(start, 2), round(end, 2))


REDO_LFMD_FILE = os.path.expanduser("~/.config/od/content_engine_redo_lfmd")
HOLD_FILE = os.path.expanduser("~/.config/od/content_engine_hold_days")


def _drop_day(path, day):
    try: lines = open(path).read().splitlines()
    except OSError: return False
    keep = [l for l in lines if not re.match(r"\s*%d\b" % day, l)]
    if len(keep) == len(lines): return False
    tmp = path + ".tmp"; open(tmp, "w").write("\n".join(keep) + ("\n" if keep else "")); os.replace(tmp, path)
    return True


def release_hold(day):
    """The Learnings clip exists: the day may publish, and its rebuild request is done."""
    if _drop_day(HOLD_FILE, day): print("episode %d: hold released (Learnings clip in place)" % day)
    _drop_day(REDO_LFMD_FILE, day)


REDO_LINE_RE = re.compile(r"\s*(\d{3,4})\b(?:\s+@(\d+(?:\.\d+)?)-(\d+(?:\.\d+)?))?")


def redo_line(line):
    """(day, window or None) from one line of the redo list: "2086 reason", or "2086 @334.88-435.44 reason" when the
    section was read off the captions by hand. None when the line names no day (a comment, or a blank)."""
    m = REDO_LINE_RE.match(line)
    if not m: return None
    return int(m.group(1)), ((float(m.group(2)), float(m.group(3))) if m.group(2) else None)


# THE ONE AUTOMATIC RE-SEARCH (review of PR 948, 16 Nov 2026: no hold may wait for a person). A long episode with no
# Learnings clip, whose words were last searched by an older clip finder than today's, is put on this list ONCE by the
# approval run (approval.output_gate); the night's Learnings rebuild searches it again with today's finder. Found: the
# clip is cut and the card goes up with it. Not found: the line comes off the list and the card goes to Kevin with
# one line at the top saying so. It is never a block, and it never repeats: redo_lfmd records the search.
RESEARCH_TAG = "auto re-search"
RESEARCH_LINE_RE = re.compile(r"^\s*(\d{3,4})\s+" + re.escape(RESEARCH_TAG) + r"\s+(\d{4}-\d{2}-\d{2})\b")


def queue_research(day, path=None, today=None):
    """Put the day on the Learnings rebuild list for its one automatic re-search, unless it is already listed.
    Returns True when it was added. Written whole and renamed over, so a reader never sees half a file."""
    path = path or REDO_LFMD_FILE
    try: lines = open(path).read().splitlines()
    except FileNotFoundError: lines = []
    if any((redo_line(l) or (None,))[0] == day for l in lines): return False
    lines.append("%d %s %s: no Learnings line was found when it was cut, by an older clip finder than today's"
                 % (day, RESEARCH_TAG, (today or dt.date.today()).isoformat()))
    os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w") as fh: fh.write("\n".join(lines) + "\n")
    os.replace(tmp, path)
    return True


def research_queued(day, path=None):
    """The date the day's automatic re-search was queued, or None when it is not on the list as one."""
    path = path or REDO_LFMD_FILE
    try: lines = open(path).read().splitlines()
    except FileNotFoundError: return None
    for l in lines:
        m = RESEARCH_LINE_RE.match(l)
        if m and int(m.group(1)) == day: return dt.date.fromisoformat(m.group(2))
    return None


def redo_requested(path=None):
    """Nightly: rebuild the Learnings clip for every day listed in content_engine_redo_lfmd (one day per line, an
    optional @start-end window, then the reason). A failure stays listed for the next night and is printed; a success
    clears the day and its hold. An automatic re-search that finds nothing comes off the list (see RESEARCH_TAG)."""
    path = path or REDO_LFMD_FILE
    try: asked = [(r[0], r[1], RESEARCH_TAG in l) for r, l in ((redo_line(l), l) for l in open(path)) if r]
    except OSError: asked = []
    if not asked: print("redo: no Learnings rebuilds requested"); return
    for day, window, auto in asked:
        try: redo_lfmd(day, window)
        except (Exception, SystemExit) as ex:
            if auto and "no diary section" in str(ex):
                _drop_day(path, day)
                print("redo: episode %d: the automatic re-search found no Learnings line either; the card goes to Kevin saying so" % day)
                continue
            if NOTE_REFUSED_WAITS in str(ex):
                # kept listed, so an accept-early or a new note is picked up next night; skipped cheaply until then (S4)
                print("redo: episode %d not rebuilt: %s" % (day, str(ex)[-300:])); continue
            print("redo: episode %d Learnings rebuild FAILED, kept for the next night (%s)" % (day, str(ex)[-200:]), file=sys.stderr)
            if "no diary section" in str(ex):
                # the finder found nothing Kevin says is there: the fixer lane's job, never a person's to stumble on (7 Oct 2026)
                try:
                    import approval
                    card = approval.load_state().get(str(day)) or {}
                    if card.get("verdict") == "changes":
                        block_sent_back(day, card, "Kevin sent episode %d back for its Learnings from my diary section. The Learnings rebuild looked through "
                                        "the episode's captions for the spoken 'learnings from my diary' line (render.lfmd_window) and found none." % day, code=finder_code())
                except (Exception, SystemExit) as bx:
                    print("redo: episode %d not blocked for the fixer lane (%s)" % (day, str(bx)[-200:]), file=sys.stderr)


def set_cut(day, at=None, clear=False, ledger=None, save=None):
    """Record (or drop) Kevin's own jingle timestamp for a day, so the next render puts it there.

    The figure is checked NOW against the episode's measured length, so a typo is refused at the keyboard rather
    than at 02:00 in the middle of the night's render."""
    ledger = ledger if ledger is not None else watch.load_ledger()
    keys = [k for k, v in ledger.items() if v.get("episode") == day and v.get("role") == "episode"]
    if not keys: raise SystemExit("no episode clip for day %d in the ledger" % day)
    e = ledger[keys[0]]
    if clear:
        had = e.pop("intro_at_override", None)
        (save or watch.save_ledger)(ledger)
        print("episode %d: jingle cut back to the detector (was %s)" % (day, had))
        return None
    want = check_cut_override(at, e.get("duration"), day)
    e["intro_at_override"] = want
    (save or watch.save_ledger)(ledger)
    print("episode %d: jingle cut set to %.2f s; re-render it (render.py redo --day %d)" % (day, want, day))
    return want


def redo_full(day, keep=False):
    """Rebuild one episode's whole output set (Kevin sent 2056 back on 10 Sep 2026: no jingle, no Learnings clip):
    re-pull the clip if it is gone, then run the normal render; the Drive uploads replace the day's files."""
    ledger = watch.load_ledger()
    keys = [k for k, v in ledger.items() if v.get("episode") == day and v.get("role") == "episode"]
    if not keys: raise SystemExit("no episode clip for day %d in the ledger" % day)
    key = keys[0]; e = ledger[key]
    if e.get("joined_from"):
        raise SystemExit("episode %d is joined from %s and %s: set both back to new in the ledger so the night renders and joins them again" % (day, e["joined_from"], key))
    clip = e.get("local") or ""
    if not clip or not os.path.exists(clip):
        e["status"] = "new"; watch.save_ledger(ledger)
        clip = watch.pull(ledger, key)
        if not clip: raise SystemExit("could not pull %s again" % key)
        ledger = watch.load_ledger()
    ledger[key]["status"] = "pulled"; ledger[key]["local"] = clip; ledger[key]["redo"] = dt.datetime.now().isoformat(timespec="seconds")
    ledger[key].pop("outputs", None); watch.save_ledger(ledger)
    process(key, ledger, keep=keep)
    import approval
    if str(day) in approval.load_state():      # a card already exists: refresh it (a sent-back card needs --receipt, see approval.py)
        approval.refresh_card(day, receipt=os.environ.get("CE_RECEIPT") or None)
    return key


FULL_COPY_FIELDS = ("Blog Copy", "Blog Post Description", "YouTube Copy", "Podcast Copy")   # platform_copy.TYPES["Long Form Video"]


def copy_goes_with_render(day):
    """Whether an episode render clears the day's copy so tonight's copy step writes it from the new transcript: for a
    card Kevin sent back (2071, 24 Sep 2026), and for a day with no card yet (2073, 28 Sep 2026: re-rendered with its
    Learnings clip, it kept its old copy, stayed at "Optimisation and Design Done" and never reached the card step, which
    takes only "Copies in Progress"; its old output-gate block never cleared). A card waiting for Kevin or approved keeps
    its copy: copy rewritten after his yes would reach the world unseen. Unreadable state keeps the copy."""
    try:
        import approval
        e = approval.load_state().get(str(day)) or {}
    except Exception as ex:
        print("render: approval state not readable (%s); the copy is left as it is" % str(ex)[:100], file=sys.stderr); return False
    return e.get("verdict") == "changes" or not e.get("task")


def card_sent_back(day):
    try:
        import approval
        return (approval.load_state().get(str(day)) or {}).get("verdict") == "changes"
    except Exception as ex:
        print("render: approval state not readable (%s); the copy is left as it is" % str(ex)[:100], file=sys.stderr); return False


def _when(iso):
    """An aware datetime from the ledger's local stamp or Airtable's UTC one; None when unreadable."""
    try:
        t = dt.datetime.fromisoformat(str(iso).replace("Z", "+00:00"))
        return t if t.tzinfo else t.astimezone()
    except ValueError:
        return None


RESUBMIT_DIR = os.path.expanduser("~/.config/od/content_engine_resubmit")   # <day>.md: the receipt for a card Kevin sent back


def redo_queue_order(ledger):
    """Tonight's sent-back redo queue, in order. The night's recorded plan first, then any day sent back after it.

    Read through ONE function so the place, the total and the head of the queue can never disagree
    (finding 20261021-queue-fixer-1026: two readings of "the queue" is how a draining queue read as a jam)."""
    live = watch.redo_order(ledger, exclude=watch.gap_days(), start=watch.start_day())
    planned = watch.planned_redo_order()
    # Not filtered to days still in `live`: the day that drained tonight is exactly the one whose place must stay
    # counted, or the day behind it moves to the front and reads as stuck.
    return (planned + [d for d in live if d not in planned]) if planned else live


def waited_nights(day, now=None):
    """Nights this day's parked receipt has waited, or None when no receipt is parked for it."""
    t = watch.receipt_parked(day)
    if t is None or t == float("inf") or t != t:
        return None
    try:
        return nights_parked(t, now=now)
    except (OverflowError, OSError, ValueError):
        return None


def redo_queue_place(day, ledger):
    """(place, total) for `day` in the night's sent-back redo queue, or (None, total) when it is not in it.

    The night renders ONE redo, whatever the slots (Kevin, 7 Oct 2026), longest-waiting first, and a day whose pull
    was refused goes behind the rest. So a day sitting second or later in this queue is not rendering tonight and is
    not stalled either: it is waiting its turn. It calls watch.redo_order, the SAME list plan() takes the night's
    redo from, with the same gap-day and takeover-day filters — two readers of one queue giving two answers is how
    'waiting' got read as 'broken' (finding 20261016-phase-3-935), and a place computed off a different sort is
    exactly that bug again.

    One function was still not one ANSWER (finding 20261020-phase-3-1004). plan() reads the queue at 02:00 and this
    reads it again hours later, after the night's redo has rendered and left it, so every day behind it moves up one.
    On 20 Oct 2026 day 2113 was 2 of 6 when the night planned, 2112 drained, and this read 2113 as 1 of 5 and called
    it stuck — a day that had in fact waited its turn in a queue that was draining. So the night's plan RECORDS its
    order and this reads that record, falling back to a live sort when there is none (a report run before the first
    recorded night, or a stale record). A day sent back AFTER the plan ran is not in the record, so it is appended in
    live order rather than dropped: it really is at the back of tonight's queue."""
    live = watch.redo_order(ledger, exclude=watch.gap_days(), start=watch.start_day())
    planned = watch.planned_redo_order()
    # Not filtered to days still in `live`: the day that drained tonight is exactly the one whose place must stay
    # counted, or the day behind it moves to the front and reads as stuck.
    redo = redo_queue_order(ledger)
    mine = {v.get("day") for v in ledger.values()
            if (v.get("episode") == day or (v.get("day") == day and not v.get("episode")))
            and v.get("status") == "new" and v.get("reset")}
    for i, d in enumerate(redo):
        if d == day or d in mine:
            return i + 1, len(redo)
    return None, len(redo)


def nights_parked(receipt_mtime, now=None):
    """Nights the resubmit receipt has sat parked. 0 means it was parked today, so the day has not yet had a night.

    Whole days, not hours: a receipt parked at 14:16 and read at 09:00 the next morning has had ONE night, and
    rounding that to zero is what let a day read as "rendering tonight" eight mornings running."""
    now = now or dt.datetime.now()
    return max(0, (now.date() - dt.datetime.fromtimestamp(receipt_mtime).date()).days)


def resubmit_due(day, ledger, receipt_mtime, card, full_fields):
    """'' when a sent-back card may go back to Kevin with its receipt, else why not yet. The receipt is written when the
    fix is set in motion; the card waits until the night has re-rendered the episode AFTER that, nothing of the day is
    still waiting, and the copy has been written again (24 Sep 2026, 2071: re-rendered overnight, copy rewritten after)."""
    if (card or {}).get("verdict") != "changes": return "the card is not sent back"
    mine = [v for v in ledger.values() if v.get("episode") == day or (v.get("day") == day and not v.get("episode"))]
    if any(v.get("status") in ("new", "pulled", "pulling", "rendering") for v in mine):
        # "A clip is still waiting to render" is true of a queue wait and of a stalled render, and it reads as the
        # second. Day 2106 waited six nights behind the one-redo-a-night cap while every report said this, so nobody
        # could tell a jam from a queue (finding 20261016-phase-3-935). Name the place and the nights.
        place, total = redo_queue_place(day, ledger)
        waited = nights_parked(receipt_mtime)
        if place is not None and place > 1:
            why = ("it is %d of %d sent-back days in the night's redo queue, so about %d more night(s): "
                   "one redo a night, longest-waiting first" % (place, total, place - 1))
            # JUDGE THE ORDER, NOT THE CLOCK (finding 20261021-queue-fixer-1026, recurrence 30 Oct 2026).
            # Until today this warned whenever `waited > place - 1`: the nights parked against the nights the
            # POSITION says are left. Those measure different things — nights_parked counts every night the day
            # spent further back, `place - 1` counts from the front — so a day that correctly waited its turn
            # behind two days that both drained read as a jam. The night log of 29-30 Oct has the plan rendering
            # day 2132 one night and 2112 the next with the queue shrinking 6, 5, 4, draining exactly as
            # designed, while the morning report said it was NOT draining. That is the same defect as findings
            # 20261016-phase-3-935 and 20261020-phase-3-1004: the one line meant to tell a jam from a queue
            # cried wolf on every normal wait.
            #
            # The queue is ordered longest-waiting first, so that order IS the invariant: in a correct queue the
            # day at the front has waited at least as long as every day behind it. A day further back that has
            # waited LONGER is being jumped, which is exactly the starvation of 18 Oct 2026 (finding
            # 20261018-phase-3-975, day 2100 re-taking the slot while 2106 waited eight nights). So the warning
            # fires on the broken order and never on a wait, and it says which day is in front rather than
            # declaring the estimate untrustworthy.
            head = next(iter(redo_queue_order(ledger)), None)
            head_waited = waited_nights(head) if head is not None and head != day else None
            if head_waited is not None and waited > head_waited:
                why += ("; BUT it has been parked %d night(s) while day %d in front of it has waited only %d, so "
                        "the queue is out of order and NOT draining longest-waiting first: this day is being "
                        "jumped, and the estimate cannot be trusted" % (waited, head, head_waited))
            elif waited:
                why += ("; its receipt has been parked %d night(s), most of that waiting its turn further back "
                        "in a queue that is in the right order" % waited)
            return why
        if place == 1:
            if waited >= 1:
                return ("it is first in the night's redo queue and STILL has not rendered after %d night(s) with its "
                        "receipt parked: the night run is not reaching it, so this is stuck, not waiting" % waited)
            return "a clip of the day is still waiting to render; it is first in the night's redo queue, so tonight"
        return "a clip of the day is still waiting to render"
    bad = [v for v in mine if v.get("status") == "failed"]
    if bad:
        # "a clip of the day failed to render" was the whole answer until 20 Oct 2026, and it read the same on every
        # one of the ten mornings day 2106's card sat on it (finding 20261020-phase-3-1005): a second long recording
        # that the episode role refuses as a duplicate, marked "it needs a person", with no person told. A clip the
        # engine has already said it will not retry is not a render that is about to happen, so say WHICH clip, WHY,
        # that it needs a person, and how many nights it has been like that — the morning report lifts this line, so
        # a timeless sentence is a stall nobody can see.
        v = sorted(bad, key=lambda x: bool(x.get("requeued")), reverse=True)[0]
        name = next((k for k, vv in ledger.items() if vv is v), "a clip")
        why = "%s failed to render: %s" % (name, (v.get("error") or "no reason recorded")[:300])
        if v.get("requeued"):
            why += ("; the engine will NOT retry it (%s), so this needs a ruling from Kevin, not another night. "
                    "Its receipt has been parked %d night(s)" % (v["requeued"], nights_parked(receipt_mtime)))
        else:
            why += "; the card goes back once that is put right"
        return why   # never part 1 alone (review, 24 Sep 2026)
    ep = [v for v in mine if v.get("role") == "episode" and v.get("status") == "rendered"]
    if not ep: return "the episode has not rendered"
    if max((v.get("rendered") or "") for v in ep) < dt.datetime.fromtimestamp(receipt_mtime).isoformat(timespec="seconds"):
        return "the episode has not rendered since the receipt was written"
    if not (full_fields.get("YouTube Copy") or "").strip(): return "the copy has not been written again yet"
    wrote, made = _when(full_fields.get("AI Last Run")), _when(max((v.get("rendered") or "") for v in ep))
    if not wrote or not made or wrote < made: return "the copy is older than the render"
    return ""


def resubmit_ready(root=None):
    """Send back to Kevin every sent-back card whose fix has landed, with the receipt written for it. Returns the days sent."""
    import approval
    root = root or RESUBMIT_DIR
    if not os.path.isdir(root): return []
    ledger = watch.load_ledger(); state = approval.load_state(); sent = []
    for name in sorted(os.listdir(root)):
        m = re.match(r"^(\d+)\.md$", name)
        if not m: continue
        day, path = int(m.group(1)), os.path.join(root, name)
        full = approval.bundle(day)["Long Form Video"] or {"fields": {}}
        why = resubmit_due(day, ledger, os.path.getmtime(path), state.get(str(day)), full["fields"])
        if why: print("resubmit: episode %d waits: %s" % (day, why)); continue
        card, text = state.get(str(day)) or {}, open(path).read()
        try:
            missing = learnings_missing(day, ledger, text)
            if missing:
                # the receipt would tell him the clip is back when the finder found none: the fixer lane takes it (7 Oct 2026)
                block_sent_back(day, card, missing, receipt=path, code=finder_code()); continue
            w = _episode_window(day, ledger)
            if not clear_block(day, card, "the re-render of episode %d found its Learnings section%s (render ledger), so the clip "
                               "the wall was for now exists" % (day, " at %.1f to %.1f s" % (w[0], w[1]) if w else "")): continue
            text = concrete_receipt(text, day, ledger, card)
        except Exception as ex:                                   # noqa: BLE001 — one day never stops the others
            print("resubmit: episode %d NOT resubmitted: %s" % (day, str(ex)[-300:]), file=sys.stderr); continue
        with tempfile.NamedTemporaryFile("w", suffix=".md", delete=False) as fh:
            fh.write(text); concrete = fh.name                    # the parked file keeps its time: resubmit_due reads it
        try:
            approval.refresh_card(day, receipt=concrete)
        except SystemExit as ex:
            ep = next((v for v in ledger.values() if v.get("episode") == day and v.get("role") == "episode"), None)
            detail = note_time_refusal(ep, day) if ep else ""
            if detail:
                record_note_refusal(day, ep, card, detail); watch.save_ledger(ledger)
            print("resubmit: episode %d NOT resubmitted: %s" % (day, str(ex)[-300:]), file=sys.stderr); continue
        finally:
            os.remove(concrete)
        os.replace(path, path + ".sent"); sent.append(day)
        with open(path + ".sent", "w") as fh: fh.write(text)      # the record holds what he was sent
        print("resubmit: episode %d card back with Kevin, with its receipt" % day)
    return sent


# A failed clip's verdicts, recomputed by the night. Its episode number stays: popping it moved a teaser recorded the
# next morning onto the day it was recorded, and its card went back without it (review, 27 Sep 2026).
# render_failed joins them (19 Oct 2026, finding 20261019-phase-3-982): a fresh send-back starts level in the redo
# queue, and an old render failure must not push it behind days Kevin sent back later.
RESET_STALE = ("error", "requeued", "role", "episode_reason", "lfmd_window", "render_failed")


def receipt_lines(text):
    """The receipt lines agent-dispatch's submit gate counts, parsed by the gate itself."""
    import importlib.util
    spec = importlib.util.spec_from_file_location("agent_dispatch", os.path.join(os.path.dirname(HERE), "agent-dispatch.py"))
    mod = importlib.util.module_from_spec(spec); spec.loader.exec_module(mod)
    return mod.receipt_lines(text)


def last_nightly_finish(path=None):
    """When the nightly content run last finished, in local time, from run-job.sh's status log; None if unknown."""
    path = path or os.path.expanduser("~/knowledge-os/logs/job-status.jsonl")
    last = None
    try:
        with open(path) as fh:
            for line in fh:
                if '"content-engine"' not in line: continue
                try: r = json.loads(line)
                except ValueError: continue
                if r.get("job") == "content-engine": last = r.get("ts")
    except OSError:
        return None
    try: return dt.datetime.fromisoformat(str(last).replace("Z", "+00:00")).astimezone().replace(tzinfo=None) if last else None
    except ValueError: return None


def receipt_stale(written, now, last_night, hours=24):
    """A waiting receipt is stale once a nightly run has finished after it was written (the night had its chance and
    the card did not go back), or after `hours` whatever the log says. A plain 24 h cut-off against a check that runs
    once a day at 07:05 cost a whole extra day for a receipt written at 07:20 (review, 27 Sep 2026)."""
    return (now - written).total_seconds() >= hours * 3600 or bool(last_night and written < last_night <= now)


def render_running():
    """True while a content render is actually running on this Mac. A clip left "rendering" or "pulling" by a night
    that was killed (the Mac slept, a SIGKILL) is orphaned, not in motion; nothing else resets a stale "rendering"
    (review, 27 Sep 2026). An unreadable process table counts as running, so nothing is reset on a guess."""
    try:
        r = subprocess.run(["/usr/bin/pgrep", "-f", "content-engine-run.sh|content-engine/render.py"], capture_output=True, text=True, timeout=10)
    except Exception:                                             # noqa: BLE001
        return True
    return r.returncode == 0


def redo_day(day, receipt_path, why, ledger=None, state=None, root=None, today=None, last_night=None, running=None):
    """Set a sent-back day's fix in motion the way 2071 and 2072 were (Kevin, 27 Sep 2026: daily-ops works sent-back
    cards). Every clip of the day goes back to 'new' with a dated note, so the night re-renders the whole day on the
    current code and rewrites its copy; the receipt waits in RESUBMIT_DIR until resubmit-ready sends the card back
    with it. It refuses rather than guesses: the card must be sent back, the receipt must answer every point of his
    note, nothing of the day may be mid-render, and no receipt may already be waiting. Returns the clips reset."""
    import approval
    root = root or RESUBMIT_DIR
    state = approval.load_state() if state is None else state
    card = state.get(str(day)) or {}
    if card.get("verdict") != "changes":
        raise SystemExit("episode %d: the card is not sent back (verdict %r); redo-day works only a card Kevin sent back" % (day, card.get("verdict")))
    text = open(receipt_path).read()
    points, lines = feedback_points(card.get("feedback", "")), receipt_lines(text)
    about, cut_s = jingle_cut_from(card.get("feedback", ""))
    if not lines or len(lines) < len(points):
        raise SystemExit("episode %d: the receipt answers %d point(s) but Kevin made %d; one '- <his point> → <what changed>' line each"
                         % (day, len(lines), len(points)))
    dest = os.path.join(root, "%d.md" % day)
    stale = False
    if os.path.exists(dest):
        written, now = dt.datetime.fromtimestamp(os.path.getmtime(dest)), dt.datetime.now()
        if not receipt_stale(written, now, last_nightly_finish() if last_night is None else last_night):
            raise SystemExit("episode %d: a receipt already waits (%s, written %s) and no night has run since; the fix is already in motion"
                             % (day, dest, written.strftime("%d %b %H:%M")))
        stale = True
    ledger = watch.load_ledger() if ledger is None else ledger
    mine = [k for k, v in ledger.items() if v.get("episode") == day or (v.get("day") == day and not v.get("episode"))]
    if not mine: raise SystemExit("episode %d: no clip of the day in the ledger" % day)
    busy = [k for k in mine if ledger[k].get("status") in ("pulling", "rendering")]
    if busy and (render_running() if running is None else running):
        raise SystemExit("episode %d: %s mid-render; try again after the night's run" % (day, ", ".join(busy)))
    # every refusal is behind us: only now is a stale receipt set aside (kept beside it, never deleted)
    if stale: os.replace(dest, dest + ".stale-" + dt.datetime.now().strftime("%Y%m%d-%H%M%S"))
    note = "%s: %s" % ((today or dt.date.today()).strftime("%-d %b %Y"), why)
    doubt = learnings_doubted(card.get("feedback", ""))
    for k in mine:
        e = ledger[k]
        # Carried across the reset, so the re-render reuses it rather than asking the
        # detector that missed the section in the first place (9 Oct 2026).
        hand = e.get("lfmd_window") if e.get("lfmd_window_by") == "operator" else None
        if e.get("status") in ("failed", watch.SET_ASIDE):     # a set-aside clip is decided again on the current code
            for f in RESET_STALE + ("set_aside",): e.pop(f, None)
        if doubt and e.get("role") == "episode" and (hand or e.get("lfmd_window_keep") or e.get("lfmd_at_keep")):
            # His note says the clip is in the wrong place and gives no time: the window he rejected is not carried as
            # the answer. The finder decides, and the window is the fallback only (process), so no clip is lost.
            e["lfmd_window_doubted"] = hand or e.get("lfmd_window_keep") or e.get("lfmd_window_doubted")
            if not e["lfmd_window_doubted"]: e.pop("lfmd_window_doubted")
            e.pop("lfmd_window_keep", None); e.pop("lfmd_at_keep", None)
            print("episode %d: Kevin's note says the Learnings clip is in the wrong place and gives no time, so the clip finder "
                  "decides; the window placed by hand is used only if the finder finds none" % day)
        elif hand: e["lfmd_window_keep"] = hand
        # The jingle figure Kevin gave on THIS note, acted on rather than read and dropped. A jingle point with no
        # figure drops any stored one, so the detector gets another go instead of repeating the cut he just
        # rejected (2100, sent back 15, 16 and 17 Oct 2026 for the same cut).
        if e.get("role") == "episode" and about:
            if cut_s is None: e.pop("intro_at_override", None)
            else:
                # A figure outside the cold open is dropped and said, and the day still queues with the pause detector:
                # a refusal here left the day unqueued with its clips already set back to new (review of PR 948).
                try: e["intro_at_override"] = check_cut_override(cut_s, e.get("duration"), day)
                except SystemExit as ex:
                    e.pop("intro_at_override", None)
                    print("episode %d: the jingle figure on Kevin's note was dropped (%s); the pause detector decides" % (day, ex), file=sys.stderr)
        # The Learnings start Kevin gave on THIS note (lessons sort line 34: twelve notes gave one and nothing read
        # them). Put on the recording's clock with the jingle cut of the render he watched, which is this entry's
        # intro_at before the reset; process() places the clip there and the detector is not asked.
        if e.get("role") == "episode":
            at = note_learnings_at(card.get("feedback", ""), e)
            if at:
                e["lfmd_at_keep"] = at
                print("episode %d: Learnings clip to start at %s of the full episode (%.2f s on the recording), from Kevin's note"
                      % (day, mmss(at["full"]), at["master"]))
        e["status"] = "new"; e["reset"] = note
    watch.save_ledger(ledger)
    os.makedirs(root, exist_ok=True)
    tmp = dest + ".tmp"
    with open(tmp, "w") as fh: fh.write(text if text.endswith("\n") else text + "\n")
    os.replace(tmp, dest)
    print("episode %d: %d clip(s) back to new (%s); receipt waits at %s; the 22:00 run re-renders the day and sends the card back"
          % (day, len(mine), ", ".join(mine), dest))
    return mine


# ---------- a sent-back card is queued within the hour, not left for a person (Kevin, 7 Oct 2026) ----------
# 7 Sep to 7 Oct 2026, nine send-backs: a median 44 h passed between Kevin's "Changes requested" and anyone running
# redo-day, because no scheduled job ran it. approval.py sync (hourly, and in the night run) now calls queue_sent_back
# straight after it reads his verdicts. The fix still has to render and Kevin still decides on the card it sends back.
# Nothing in the render or the copy step reads his note: a point that is not about the Learnings clip is answered by
# a re-render on the current code, and its receipt line says exactly that, so he can see when a point needed more.

REDO_LEARNINGS = ("the episode is re-rendered at the front of the night's queue and its Learnings from my diary clip is "
                  "found again in the new captions; it goes to the socials and the YouTube Short with this episode")
REDO_OTHER = ("rebuilt to this note: the whole day is re-rendered at the front of the night's queue on the current code "
              "and its copy is written again; nothing else is changed for this point")
REDO_NEEDS_CODE = ("NOT answered by this rebuild: this point is about how the video is made, not which footage is used, so "
                   "re-rendering on the current code gives the same picture. It is filed as a finding for a code fix and "
                   "this rebuild does not change it")
CLIP_FINDER = "clip-finder"       # the TOOL wall's subject: the fixer lane's finding is titled "Agent blocked: clip-finder"


def sent_back_receipt(feedback):
    """The receipt the hourly sync parks with a redo: one line per point of Kevin's note, '' when he left none."""
    pts = receipt_points(feedback)
    return answer_points(pts, REDO_LEARNINGS, REDO_OTHER, REDO_NEEDS_CODE) if pts else ""


def file_code_points(day, feedback, run=None):
    """File ONE finding for the points a re-render cannot answer, so the receipt's promise is true.

    Returns the points filed. The receipt tells Kevin the point is filed for a code fix, and before this nothing
    filed anything: day 2106's judder was found two days later by a different route (finding 20261015-phase-3-889).
    A failure to file is printed and never stops the redo — the card still goes back with the honest line.
    """
    pts = [p for p in receipt_points(feedback) if not about_learnings(p) and needs_code_change(p)]
    if not pts: return []
    cmd = [sys.executable, os.path.join(os.path.dirname(HERE), "findings.py"), "add",
           "--routine", "content-engine", "--severity", "high", "--touches-code",
           "--title", "Episode %d came back on how the video is MADE, which a re-render cannot fix: %s"
                      % (day, "; ".join(p[:80] for p in pts))[:240],
           "--where", "scripts/content-engine/render.py (the night render of day %d)" % day,
           "--detail", "Kevin sent episode %d back. These point(s) are about the picture itself, so the re-render "
                       "answers them with the same output: %s" % (day, " | ".join(pts)),
           "--fix", "Find what in the render produces this and change the code; the re-render alone will not."]
    try:
        r = (run or subprocess.run)(cmd, capture_output=True, text=True, timeout=120)
        if getattr(r, "returncode", 1) != 0:
            print("episode %d: could not file the code-fix finding (%s)" % (day, (r.stderr or "")[-200:]), file=sys.stderr)
    except (OSError, subprocess.SubprocessError) as ex:
        print("episode %d: could not file the code-fix finding (%s)" % (day, str(ex)[-200:]), file=sys.stderr)
    return pts


def finder_code():
    """A fingerprint of the clip finder's own code (LFMD_START_RE up to lfmd_closes_talk in this file). A day blocked
    because the finder found nothing is queued again once it changes, which is the fixer's change landing in the
    runtime checkout. Only the finder: an edit anywhere else in the file would re-render every blocked day for nothing."""
    import hashlib
    with open(os.path.abspath(__file__), encoding="utf-8") as fh: src = fh.read()
    i, j = src.find("\nLFMD_START_RE = "), src.find("\ndef lfmd_closes_talk(")
    return hashlib.sha1((src[i:j] if 0 <= i < j else src).encode("utf-8")).hexdigest()[:12]


def _episode_window(day, ledger):
    ep = [v for v in ledger.values() if v.get("episode") == day and v.get("role") == "episode"]
    return next((v.get("lfmd_window") for v in ep if v.get("lfmd_window")), None)


def learnings_missing(day, ledger, receipt_text):
    """Why a re-rendered day may not go back to Kevin on the hourly sync's receipt, or ''. That receipt promises the
    Learnings clip for a point about it (REDO_LEARNINGS); when the re-render's finder found no Learnings section,
    sending the card back would tell him it is fixed when it is not. A receipt a person wrote is theirs: not checked."""
    if REDO_LEARNINGS not in (receipt_text or ""): return ""
    ep = [v for v in ledger.values() if v.get("episode") == day and v.get("role") == "episode" and v.get("status") == "rendered"]
    if not ep or any(v.get("lfmd_window") for v in ep): return ""
    return ("Kevin sent episode %d back for its Learnings from my diary section. The re-render looked through the episode's "
            "captions for the spoken 'learnings from my diary' line (render.lfmd_window) and found none, so there is no "
            "Learnings clip to send back to him." % day)


def concrete_receipt(text, day, ledger, card):
    """The parked receipt with its Learnings promise replaced by what the re-render found: the clip's times, and
    whether it is the section he sent back, so a wrong section found again reads as exactly that."""
    if REDO_LEARNINGS not in (text or ""): return text
    w = _episode_window(day, ledger)
    if not w: return text
    ep = next((v for v in ledger.values() if v.get("episode") == day and v.get("role") == "episode" and v.get("lfmd_window")), {})
    at, j = ep.get("intro_at"), jingle_of(ep)
    known, before = "redo_lfmd_before" in (card or {}), ((card or {}).get("redo_lfmd_before") or {}).get("window")
    was = ("" if not known else " (there was none before)" if not before
           else " (the same section as before)" if [round(float(x), 1) for x in before] == [round(float(x), 1) for x in w]
           else " (it ran from %s before)" % window_words(before, at, j))
    note, unused = ep.get("lfmd_from_note") or {}, ep.get("lfmd_note_unused") or {}
    where = "the clip finder" if ep.get("lfmd_window_by") == "detector" else "the window placed by hand before"
    mine = note.get("window") == list(w)
    placed = (" (%s)" % note_unconfirmed_words(note.get("full"), note.get("end_confirmed")) if mine and note.get("unconfirmed") is True else
              ", starting on the Learnings line heard at the time on your note" if mine else
              " (%s)" % note_unused_words(unused["full"], where, unused.get("why")) if unused.get("full") is not None else
              # his note said the hand-placed section was wrong and gave no time, and the finder found no other start
              " (the clip finder found no other start, so this is the section placed by hand before; send it back with "
              "the time it starts and the clip moves there)" if ep.get("lfmd_doubted_kept") else "")
    if not placed and learnings_times_unused((card or {}).get("feedback")): placed = " (%s)" % learnings_times_unused(card["feedback"])
    return text.replace(REDO_LEARNINGS, "the episode was re-rendered and its Learnings from my diary clip now runs from %s%s%s; "
                        "it goes to the socials and the YouTube Short with this episode" % (window_words(w, at, j), placed, was))


def dispatch_run(*args):
    """agent-dispatch.py, as (exit code, output). Never raises: a hung or missing dispatcher is a failed call, said by
    the caller, and never ends the loop it runs in (review, 7 Oct 2026)."""
    try:
        r = subprocess.run([sys.executable, DISPATCH] + list(args), capture_output=True, text=True, timeout=300)
        return r.returncode, (r.stdout + r.stderr).strip()
    except Exception as ex:                                       # noqa: BLE001
        return 1, "agent-dispatch did not run: %s" % str(ex)[-200:]


def block_sent_back(day, card, why, receipt=None, code=None, run=None, mark=None, now=None):
    """Block the card with a TOOL wall on the clip finder (agent-dispatch.py block, which writes the wall into the
    card's notes and files the finding the fixer lane works), instead of leaving the day for a person to stumble on
    (Kevin, 7 Oct 2026). A receipt promising the clip is set aside, kept beside it. `code` is finder_code() when only
    a change to the finder can help: queue_sent_back then waits for that change. Returns True when the wall is written."""
    import approval
    run, mark, now = run or dispatch_run, mark or approval.mark, now or dt.datetime.now()
    task, synced, stamp = (card or {}).get("task"), (card or {}).get("synced"), now.isoformat(timespec="seconds")
    if not task:
        print("ERROR: episode %d: no card to block for the fixer lane (%s)" % (day, why[:160])); return False
    rc, out = run("block", task, "--kind", "TOOL", "--subject", CLIP_FINDER, "--why", why)
    if rc:
        print("ERROR: episode %d: card %s NOT blocked for the fixer lane: %s" % (day, task, out[-300:]))
        mark(day, redo_not_queued={"for": synced, "at": stamp, "why": "the clip finder found nothing and the TOOL wall could not be written: " + why[:240]})
        return False
    if receipt and os.path.exists(receipt):
        os.replace(receipt, receipt + ".blocked-" + now.strftime("%Y%m%d-%H%M%S"))
    mark(day, redo_blocked={"for": synced, "at": stamp, "why": why[:400], "code": code}, redo_not_queued=None)
    print("episode %d: card %s blocked for the fixer lane (TOOL %s): %s" % (day, task, CLIP_FINDER, why[:200]))
    return True


def clear_block(day, card, evidence, run=None, mark=None):
    """Lift the TOOL wall this engine put on a card, with what it saw, before the card goes back to Kevin: submit
    refuses a card while a wall stands (agent-dispatch.py, the wall gate), so without this a blocked day could never
    be resent (review, 7 Oct 2026). A card with no wall of ours is left alone. Returns True when the card may go."""
    if not (card or {}).get("redo_blocked"): return True
    import approval
    run, mark = run or dispatch_run, mark or approval.mark
    rc, out = run("unblock", card["task"], "--evidence", evidence)
    if rc and "no open blocker" not in out:
        print("ERROR: episode %d: card %s still blocked, NOT sent back: %s" % (day, card["task"], out[-300:])); return False
    mark(day, redo_blocked=None)
    print("episode %d: card %s unblocked: %s" % (day, card["task"], evidence[:160]))
    return True


def queue_sent_back(state=None, ledger=None, root=None, redo_file=None, episodes=None, live=None, run=None, mark=None,
                    running=None, last_night=None, code=None, now=None, reach=None):
    """Set every card Kevin sent back in motion within the hour of his verdict (Kevin, 7 Oct 2026). For each one whose
    day is not already in motion it reads the card live, writes the receipt from his note and runs redo_day: the day's
    clips go back to new, watch.plan renders it first that night, and resubmit-ready sends the card back to him with
    the receipt. In motion means a receipt waits for it, it is on the Learnings rebuild list, or a clip of it is
    mid-render, so a second run queues nothing twice. What it cannot queue is recorded on the card's state as
    redo_not_queued, which the morning stuck pass names at once. `reach(ledger)` is the set of recording days the night
    plan would ever render. Returns {"queued": [...], "waiting": {...}, "notQueued": {...}}."""
    import approval
    now = now or dt.datetime.now()
    state = approval.load_state() if state is None else state
    ledger = watch.load_ledger() if ledger is None else ledger
    root, redo_file = root or RESUBMIT_DIR, redo_file or REDO_LFMD_FILE
    live, mark, code = live or approval.live_verdict, mark or approval.mark, code or finder_code()
    reach = reach or (lambda led: set(watch.plan(led, 10 ** 6)[0]))
    if episodes is None:
        import publish
        episodes = publish.load_state()
    try: listed = {r[0] for r in (redo_line(l) for l in open(redo_file)) if r}
    except OSError: listed = set()
    try: receipts = {int(n[:-3]) for n in os.listdir(root) if re.match(r"^\d+\.md$", n)}
    except OSError: receipts = set()
    out, stamp = {"queued": [], "waiting": {}, "notQueued": {}}, now.isoformat(timespec="seconds")

    def wait(day, why):
        out["waiting"][day] = why; print("episode %d: sent back; already in motion or waiting: %s" % (day, why))

    def not_queued(day, e, why):
        out["notQueued"][day] = why; print("episode %d: sent back, NOT queued for its redo: %s" % (day, why))
        was = e.get("redo_not_queued") or {}
        if was.get("why") != why or was.get("for") != e.get("synced"):
            mark(day, redo_not_queued={"for": e.get("synced"), "at": stamp, "why": why})

    def one(day, e):
        nonlocal running
        if not e.get("task"): return not_queued(day, e, "no card is recorded for it")
        if day in receipts: return wait(day, "a receipt waits for it in content_engine_resubmit")
        if day in listed: return wait(day, "it is on the Learnings rebuild list")
        mine = {k: v for k, v in ledger.items() if v.get("episode") == day or (v.get("day") == day and not v.get("episode"))}
        blocked = e.get("redo_blocked") or {}
        if blocked.get("for") == e.get("synced") and blocked.get("code") and blocked["code"] == code:
            return wait(day, "blocked for the fixer lane (TOOL %s) until the clip finder changes" % CLIP_FINDER)
        no_clip = ("Looked in the render ledger for the clips of day %d (its episode, its summary and anything recorded for it) to "
                   "re-render the episode Kevin sent back, and found none." % day)
        if not mine and blocked.get("for") == e.get("synced") and blocked.get("why") == no_clip:
            return wait(day, "blocked for the fixer lane: no clip of the day in the ledger")
        busy = [k for k, v in mine.items() if v.get("status") in ("pulling", "rendering")]
        if busy:
            if running is None: running = render_running()
            if running: return wait(day, "%s mid-render; it is queued after the run" % ", ".join(sorted(busy)))
        if (episodes.get(str(day)) or {}).get("youtube_link"):
            return not_queued(day, e, "it is already on YouTube, which a re-render would not reach")
        if not receipt_points(e.get("feedback")):
            return not_queued(day, e, "sent back with no note, so a re-render has nothing to answer and would come back unchanged")
        if mine:
            trial = json.loads(json.dumps(ledger))
            for k in mine: trial[k]["status"] = "new"; trial[k]["reset"] = "trial"
            missed = sorted({v.get("day") for v in mine.values()} - reach(trial), key=str)
            if missed:
                return not_queued(day, e, "the night plan would never render recording day(s) %s: older than the takeover day and not on "
                                          "the gap list, or a gap day while gap days are paused or too big for the disk. A person "
                                          "re-renders it (render.py redo --day %d)" % (", ".join(map(str, missed)), day))
        try: outcome, feedback = live(e["task"])
        except (Exception, SystemExit) as ex:
            return not_queued(day, e, "NOT CHECKED: the card could not be read (%s)" % str(ex)[-160:])
        if outcome != "Changes requested" or " ".join(str(feedback or "").split()) != " ".join(str(e.get("feedback") or "").split()):
            # The engine's record is older than the card (1841, 10 Sep 2026: a resubmit made by hand left the old verdict
            # here, and his approval went unread for 58.6 h). Cleared, so the next sync reads his answer afresh.
            mark(day, verdict=None, outcome=None, synced=None, feedback=None)
            return wait(day, "the card reads %r now%s; the next sync reads his answer afresh" % (outcome or "waiting for Kevin", " with a different note" if outcome == "Changes requested" else ""))
        before = _episode_window(day, mine)
        with tempfile.NamedTemporaryFile("w", suffix=".md", delete=False) as fh:
            fh.write(sent_back_receipt(e["feedback"])); rpath = fh.name
        # the receipt tells Kevin these points are filed for a code fix, so they are actually filed
        for p in file_code_points(day, e["feedback"]):
            print("episode %d: \"%s\" needs a code change; filed as a finding, the re-render does not answer it" % (day, p[:120]))
        try:
            redo_day(day, rpath, "Kevin sent it back: " + " ".join(e["feedback"].split())[:140], ledger=ledger, state=state, root=root,
                     today=now.date(), last_night=last_night, running=running)
        except SystemExit as ex:
            if "no clip of the day" in str(ex): block_sent_back(day, e, no_clip, run=run, mark=mark, now=now)
            else: not_queued(day, e, str(ex)[-300:])
            return
        finally:
            os.remove(rpath)
        # a wall from an earlier try stays until the card goes back: resubmit lifts it with what the re-render found
        mark(day, redo_queued=stamp, redo_lfmd_before={"window": before}, redo_not_queued=None)
        receipts.add(day); out["queued"].append(day)
        print("episode %d: sent back; queued for its redo, first in the night's plan" % day)

    for d, e in sorted(state.items(), key=lambda x: str(x[0])):
        if not (isinstance(e, dict) and e.get("verdict") == "changes"): continue
        if not str(d).isdigit():
            print("approval state: %r is not a day number; its sent-back card is not queued" % (d,)); continue
        try: one(int(d), e)
        except Exception as ex:                                   # noqa: BLE001 — one card never stops the others
            out["notQueued"][int(d)] = "could not be queued this run: %s" % str(ex)[-200:]
            print("ERROR: episode %s: sent back, NOT queued this run: %s" % (d, str(ex)[-200:]))
    return out


def teaser_waits(key, ledger):
    """A short clip renders AFTER the day's long one so its banner can carry the episode title (1841's teaser
    said 'Diary of a Runpreneur', Kevin 10 Sep 2026). It waits while a bigger clip of the same day is still
    new, pulled or rendering; a day with no bigger clip, or one whose long clip failed, renders at once."""
    return watch.waits_for_bigger(key, ledger)


def episode_title_for(day, ledger):
    """The banner title the day's long clip produced, if it has rendered."""
    for v in ledger.values():
        if v.get("episode") == day and v.get("role") == "episode" and v.get("status") == "rendered" and v.get("title"):
            return v["title"]
    return None


def run(limit=1, keep=False):
    ledger = watch.load_ledger()
    keys = [k for k, v in ledger.items() if v.get("status") == "pulled" and v.get("local") and os.path.exists(v["local"])]
    keys = sorted(keys, key=lambda k: (ledger[k]["date"], -(ledger[k].get("size") or 0)))     # the long clip of a day first
    waiting = [k for k in keys if teaser_waits(k, ledger)]
    keys = [k for k in keys if k not in waiting][:limit]
    for k in waiting: print("render: %s waits for the day's long clip (title first)" % k)
    if not keys:
        print("render: nothing pulled" + (" (%d waiting)" % len(waiting) if waiting else "")); return
    failed = []
    for k in keys:
        try:
            process(k, ledger, keep)
        except Exception as exc:   # one bad clip must never take the rest of the night with it (5 Sep 2026)
            failed.append(k)
            ledger = watch.load_ledger()
            if k in ledger:
                ledger[k]["status"] = "failed"; ledger[k]["error"] = str(exc)[:500]
                ledger[k]["render_failed"] = dt.datetime.now().isoformat(timespec="seconds")
                watch.save_ledger(ledger)
            print("render FAILED for %s: %s" % (k, exc), file=sys.stderr)
    print("render: %d of %d clips done, %d failed%s" % (len(keys) - len(failed), len(keys), len(failed),
          (" (" + ", ".join(failed) + ")") if failed else ""))
    ledger = watch.load_ledger()
    for k in waiting:                                    # the short clips whose long clip has just finished
        if k in ledger and ledger[k].get("status") == "pulled" and not teaser_waits(k, ledger):
            try: process(k, ledger, keep); print("render: %s rendered after its episode" % k)
            except Exception as exc:
                ledger = watch.load_ledger(); ledger[k]["status"] = "failed"; ledger[k]["error"] = str(exc)[:500]
                ledger[k]["render_failed"] = dt.datetime.now().isoformat(timespec="seconds"); watch.save_ledger(ledger)
                print("render FAILED for %s: %s" % (k, exc), file=sys.stderr)


def one(clip, day, out):
    os.makedirs(out, exist_ok=True)
    text, srt = transcribe(clip, out)
    print("transcript chars", len(text), "spoken day", watch.spoken_day(text))
    masters = render_masters(clip, out)
    paths = build_outputs(masters, srt, day, title_from_transcript(text), out)
    print(json.dumps(paths, indent=1))


def _selftest_parts():
    """2071 (24 Sep 2026), from the real captions: part 1's sound died at 6:48, part 2 is a note to Sam and the learnings."""
    segs1 = [(355.12, 362.64, "just don't be afraid to kind of stop having regular breaks. The last thing you want to do is give"),
             (362.64, 368.48, "yourself a longer term injury or make yourself feel rougher for longer than necessary. So,"),
             (368.48, 374.48, "ultimately, loads from a diary is if how can you exercise when you're feeling under the weather?"),
             (374.48, 380.40, "Well, my first suggestion would be that if you are feeling under the weather, your body is"),
             (402.96, 410.96, "and use the exercise as a kind of recovery."), (410.96, 416.96, "[silence]"), (416.96, 422.96, "[silence]")]
    segs2 = [(0.0, 7.54, "So Sam if you can stitch this together to my previous run as it the sound cut out off"), (7.54, 9.38, "way through."),
             (9.38, 17.16, "So learning from my diary for today are that if you are feeling rough and you need to run"),
             (17.16, 21.6, "or exercise there's a few things you can do to try and get through it to mitigate the"),
             (100.0, 109.3, "Thank you as always, stay positive, stay happy and I'll see you again tomorrow.")]
    assert is_continuation("2071 Full Part 2.insv", "") and is_continuation("VID_x.insv", " ".join(t for _, _, t in segs2))
    assert not is_continuation("2071 Full - Part 1.insv", " ".join(t for _, _, t in segs1)) and not is_continuation("2072 Full.insv", "welcome back to day 2072")
    w2 = lfmd_window(segs2); assert w2 and w2[0] == 9.38, w2
    p2, why2 = part_two_start(segs2, w2); assert p2 == 9.38 and "note to the editor" in why2, (p2, why2)
    p1, why1 = part_one_end(segs1, True); assert 367.5 < p1 < 368.48 and "own learnings" in why1, (p1, why1)
    assert part_one_end(segs1, False)[0] == 411.26, "no learnings to replace: part 1 runs to where the speech stops"
    assert part_two_start([(0.0, 5.0, "Welcome back to day 2072")], None) == (0.0, "no note to the editor; the whole part is used")
    j = srt_segments(join_srt(segs1, p1, segs2, p2))
    assert j[1][2].endswith("necessary.") and not any("loads from a diary" in t or "Sam" in t for _, _, t in j), j
    assert j[2][2].startswith("So learning from my diary") and abs(j[2][0] - p1) < 0.01, "part 2 follows on at the join"
    # the summary he recorded the next morning (1 Feb 09:23, "day 2,071") and a clip of the day waiting keep part 1's masters
    led = {"p1": {"day": 2071, "status": "rendered", "keep_masters": "/nonexistent/render_p1"}, "p2": {"day": 2071, "status": "new"},
           "t": {"day": 2072, "status": "new", "size": 5e8}}
    assert release_kept(led, remove=lambda p: None) == [] and led["p1"]["keep_masters"], "part 2 still waits: kept"
    led["p2"]["status"] = "rendered"; assert release_kept(led, remove=lambda p: None) == ["p1"] and "keep_masters" not in led["p1"]
    assert keep_for_next_part("2071 Full - Part 1.insv", {"day": 2071}, {"2071 Full Part 2.insv": {"day": 2071, "status": "new", "size": 1.3e9}})
    assert not keep_for_next_part("2072 Full.insv", {"day": 2072}, {"2072 Summary.insv": {"day": 2072, "status": "new", "size": 5.7e8}}), "a teaser is not a part"
    assert teaser_for_day_before("teaser", 2071, 2072, {}) and not teaser_for_day_before("episode", 2071, 2072, {})
    assert not teaser_for_day_before("teaser", 2072, 2072, {}) and not teaser_for_day_before("teaser", None, 2072, {})
    assert not teaser_for_day_before("teaser", 2071, 2072, {"x": {"episode": 2071, "role": "teaser", "status": "rendered"}}), "the day already has its teaser"
    import time as _t
    t0 = _t.mktime(dt.datetime(2026, 9, 24, 18, 0).timetuple())
    card, fullf = {"verdict": "changes"}, {"YouTube Copy": "x", "AI Last Run": "2026-09-25T02:10:00.000Z"}
    led = {"p2": {"episode": 2071, "day": 2071, "role": "episode", "status": "rendered", "rendered": "2026-09-25T01:30:00"},
           "t": {"episode": 2071, "day": 2072, "role": "teaser", "status": "rendered", "rendered": "2026-09-25T03:40:00"}}
    assert resubmit_due(2071, led, t0, card, fullf) == "", "re-rendered after the receipt, nothing waiting, copy written: goes back"
    assert "not rendered since" in resubmit_due(2071, dict(led, p2=dict(led["p2"], rendered="2026-09-24T00:46:50")), t0, card, fullf)
    assert "still waiting" in resubmit_due(2071, dict(led, p1={"day": 2071, "status": "new"}), t0, card, fullf)
    assert "failed" in resubmit_due(2071, dict(led, p3={"day": 2071, "episode": 2071, "status": "failed"}), t0, card, fullf), "a failed part holds the card"
    assert "copy" in resubmit_due(2071, led, t0, card, {"YouTube Copy": ""}) and "not sent back" in resubmit_due(2071, led, t0, {"verdict": "approved"}, fullf)
    assert "older than the render" in resubmit_due(2071, led, t0, card, {"YouTube Copy": "x", "AI Last Run": "2026-09-23T22:48:00.000Z"}), "yesterday's copy is not today's"
    import platform_copy as _pc
    assert FULL_COPY_FIELDS == tuple(f for _, f in _pc.TYPES["Long Form Video"]["sections"]), "the fields cleared are the fields the writer writes"
    assert STITCH_RE.search("So Sam if you can stitch this together to my previous run") and STITCH_RE.search("can you add this onto the last clip")
    assert not STITCH_RE.search("join me today as I talk about the previous week") and not STITCH_RE.search("I want to add to that the earlier point")


def _selftest_copy_goes_with_render():
    import approval
    real = approval.load_state
    try:
        for state, want, why in (({"2073": {"qa_blocked": {}}}, True, "2073: no card yet"), ({}, True, "a first render"),
                                 ({"2072": {"task": "t", "verdict": "changes"}}, True, "sent back"),
                                 ({"2074": {"task": "t", "verdict": "approved"}}, False, "approved keeps its copy"),
                                 ({"2075": {"task": "t"}}, False, "a card waiting for Kevin keeps its copy")):
            approval.load_state = lambda s=state: s
            day = int(next(iter(state))) if state else 2099
            assert copy_goes_with_render(day) is want, why
        def boom(): raise OSError("unreadable")
        approval.load_state = boom
        assert copy_goes_with_render(2073) is False, "unreadable state keeps the copy"
    finally:
        approval.load_state = real


def _selftest_teaser_pairing():
    """Day 2106's shape (finding 20261020-agent-dispatch-1016), invented names on the real clock: long 001 at 14:18:15
    for 428.2 s, its teaser 002 at 14:25:28, a second long 003 at 14:26:34 for 384.5 s, and 004 at 14:33:12."""
    D, FLAG, NO_DAY = "2026-03-07", "spoken day 2101 disagrees with the date (2106); date used, flagged", "no spoken day, date used"
    led = {"c001.insv": {"date": D, "hms": "141815", "duration": 428.2, "role": "episode", "episode": 2106, "status": "rendered",
                         "rendered": "2026-11-19T01:00:00", "episode_reason": FLAG},
           "c002.insv": {"date": D, "hms": "142528", "duration": 47.5, "status": "new", "day": 2106, "role": "teaser", "episode": 2106},
           "c003.insv": {"date": D, "hms": "142634", "duration": 384.5, "role": "episode", "episode": 2106, "status": watch.SET_ASIDE},
           "c004.insv": {"date": D, "hms": "143312", "duration": 35.8, "status": "new", "day": 2106}}
    assert camera_seconds("142634") == 51994 and camera_seconds("011000") == 4200
    assert camera_seconds("2071 Full") is None and camera_seconds("251000") is None and camera_seconds(None) is None
    assert long_recording_before("c002.insv", led)[0] == "c001.insv", "002 starts 5 s after 001 ends: it is 001's teaser"
    assert long_recording_before("c004.insv", led)[0] == "c003.insv", "004 starts 14 s after 003 ends: it is 003's teaser"
    assert long_recording_before("c001.insv", led) is None, "nothing long came before 001"
    over = dict(led, **{"c002.insv": dict(led["c002.insv"], hms="142000")})
    assert long_recording_before("c002.insv", over) is None, "a start inside 001's own length is not a real clock: no pairing"
    broll = dict(led, **{"c003.insv": dict(led["c003.insv"], status="broll", role=None)})
    assert long_recording_before("c004.insv", broll)[0] == "c001.insv", "B-roll is never the recording a teaser follows"
    # 004 follows the set-aside 003, so it is set aside with it, whichever of the two teasers renders first
    assert summary_rival("c004.insv", 2106, NO_DAY, led)[0] == "set-aside"
    first = dict(led, **{"c002.insv": dict(led["c002.insv"], role="teaser", episode=2106, status="rendered", episode_reason=FLAG)})
    assert summary_rival("c004.insv", 2106, NO_DAY, first)[0] == "set-aside", "the 18 Oct fault: 004 replaced 002"
    assert summary_rival("c002.insv", 2106, FLAG, led) == ("", ""), "002 follows the episode: the day's first summary renders"
    # 004 rendered as the summary by an older night, 003 now set aside: 002 takes the summary back
    old = dict(led, **{"c004.insv": dict(led["c004.insv"], role="teaser", episode=2106, status="rendered", episode_reason=NO_DAY)})
    assert follows_episode("c004.insv", 2106, old) is False
    assert follows_episode("c002.insv", 2106, old) is True and summary_rival("c002.insv", 2106, FLAG, old)[0] == "replace"
    # a held second recording (failed, needs a person) is not set aside: it may be a part 2, so its teaser is not either
    held = dict(old, **{"c003.insv": dict(led["c003.insv"], status="failed", error=SECOND_LONG + " 2106 (c001.insv is already its episode)",
                                          requeued="not requeued: it needs a person")})
    assert not is_set_aside(held["c003.insv"]) and follows_episode("c004.insv", 2106, held) is None
    # the review's cases (PR 979): outside the window, naming the right day, or the day's last summary: never set aside
    late = dict(led, **{"c004.insv": dict(led["c004.insv"], hms="190000")})
    assert long_recording_before("c004.insv", late) is None and summary_rival("c004.insv", 2106, NO_DAY, late)[0] != "set-aside"
    assert summary_rival("c004.insv", 2106, "spoken day matches the date", led)[0] != "set-aside", "names the right day"
    alone = dict(led, **{"c002.insv": dict(led["c002.insv"], role="teaser", episode=2106, status="failed")})
    assert summary_rival("c004.insv", 2106, NO_DAY, alone) == ("", ""), "the day's last remaining summary is rendered"
    a2, a3 = {}, {}
    second_long_recording(a2, 2106, "c001.insv", None); second_long_recording(a3, 2106, "c001.insv", 2102)
    assert a2["status"] == "failed" and a2["requeued"].endswith("needs a person") and a2.get("render_failed"), a2
    assert a3["status"] == watch.SET_ASIDE and "names day 2102, not 2106" in a3["set_aside"], a3
    a4 = {}; second_long_recording(a4, 2106, "c001.insv", 2106)
    assert a4["status"] == "failed" and "this episode's own day" in a4["error"], "a missed part 2 opening 'day 2106' is held"
    says = dict(first, **{"c004.insv": dict(led["c004.insv"], duration=None)})
    assert summary_rival("c004.insv", 2106, "spoken day matches the date", says)[0] == "set-aside", "004 saying 2106 never replaces 002"
    # a fresh day, 004 decided before 002 has shown itself to be a teaser: 004 renders, then 002 takes the summary back
    early = dict(led, **{"c002.insv": {"date": D, "hms": "142528", "status": "pulled", "day": 2106}})
    assert summary_rival("c004.insv", 2106, NO_DAY, early) == ("", ""), "no clip has shown itself to be the other summary"
    early["c004.insv"] = dict(early["c004.insv"], role="teaser", episode=2106, status="rendered", episode_reason=NO_DAY)
    assert summary_rival("c002.insv", 2106, FLAG, early)[0] == "replace", "002 follows the episode: it takes the summary back"
    broll = dict(led, **{"c002.insv": {"date": D, "hms": "142528", "status": "new", "day": 2106, "reset": "redo"}})
    assert not other_summary("c004.insv", 2106, broll), "unrendered B-roll is never the day's other summary"
    # across midnight: absolute time pairs it, and a teaser naming no day takes the episode of the recording it follows
    night = {"l": {"date": D, "hms": "235200", "duration": 400.0, "role": "episode", "episode": 2106, "status": "rendered"},
             "t": {"date": "2026-03-08", "hms": "000110", "duration": 40.0, "status": "new", "day": 2107}}
    assert long_recording_before("t", night)[0] == "l" and teaser_day_from_lead("t", "teaser", None, 2107, NO_DAY, night)[0] == 2106
    assert teaser_day_from_lead("t", "teaser", 2107, 2107, "spoken day matches the date", night)[0] == 2107, "a named day wins"
    # with no camera times, a clip that names no day never counts as agreeing (finding 20261020-agent-dispatch-1015)
    nohms = {"a.insv": {"episode": 2106, "role": "teaser", "status": "rendered", "episode_reason": FLAG}}
    assert summary_rival("b.insv", 2106, NO_DAY, nohms)[0] == "refuse", "no spoken day must not replace a flagged summary"
    assert "names no day" in summary_rival("b.insv", 2106, NO_DAY, nohms)[1]
    # set aside is settled: no error, no "it needs a person", no failure stamp that would step the day aside
    e = {"status": "failed", "error": "x", "requeued": "not requeued: it needs a person", "render_failed": "t", "role": "episode"}
    set_aside(e, "why")
    assert e == {"status": watch.SET_ASIDE, "set_aside": "why", "role": "episode"}, e
    # the card goes back once the day is 001 + 002 with 003 and 004 set aside; the old marking held it for a ruling
    done = dict(led, **{"c002.insv": first["c002.insv"], "c004.insv": dict(led["c004.insv"], role="teaser", episode=2106, status=watch.SET_ASIDE)})
    copy = {"YouTube Copy": "copy", "AI Last Run": "2026-11-19T02:00:00Z"}
    receipt = dt.datetime(2026, 11, 18, 12, 0).timestamp()
    assert resubmit_due(2106, done, receipt, {"verdict": "changes"}, copy) == "", resubmit_due(2106, done, receipt, {"verdict": "changes"}, copy)
    held_day = dict(done, **{"c003.insv": held["c003.insv"]})
    assert "needs a ruling from Kevin" in resubmit_due(2106, held_day, receipt, {"verdict": "changes"}, copy), "a held recording still holds the card"
    import inspect as _ip; pr = _ip.getsource(process)
    assert "set_aside(e, why)" in pr and 'if what == "set-aside":' in pr, "process acts on the teaser's set-aside decision"
    assert "second_long_recording(e, day, earlier[0], spoken)" in pr, "process decides a second long recording through the helper"
    assert "teaser_day_from_lead(key, role, spoken, day, reason, ledger)" in pr, "process takes a no-day teaser's episode from its pair"


def selftest():
    _selftest_copy_goes_with_render()
    _selftest_parts()
    _selftest_teaser_pairing()
    assert hundreds_folder(2049) == "2001-2100" and hundreds_folder(2100) == "2001-2100" and hundreds_folder(2101) == "2101-2200"
    assert output_names(2225)["full"] == "Episode_2225_Full_Episode.mp4" and output_names(2225)["podcast"] == "Ep2225_Podcast.mp3"
    assert output_names(2225)["full_yt"] == "Episode_2225_Full_Episode_YT.mp4" and output_names(2225)["lfmd_srt"] == "Ep2225_LFMD_YT.srt"
    assert transcript_name(2081) == "Ep2081_transcript.txt" and transcript_name(2081, "teaser") == "Ep2081_Summary_transcript.txt", "the teaser must never write the episode's transcript file"
    s3 = "1\n00:00:01,000 --> 00:00:03,000\nbefore\n\n2\n00:00:10,000 --> 00:00:12,500\nafter\n"
    sh = shift_after(s3, 5.0, 7.0)
    assert "00:00:01,000 --> 00:00:03,000" in sh and "00:00:17,000 --> 00:00:19,500" in sh, sh
    assert "00:00:08,000 --> 00:00:10,000" in shift_after(s3, 0.0, 7.0), "a jingle at the very start moves every cue"
    assert INTRO_SECONDS_FALLBACK == 7.0 and intro_seconds("/nonexistent.mp4") == 7.0
    import inspect as _i; bo = _i.getsource(build_outputs); assert 'paths["full_yt"] = insert_intro(masters["16:9"]' in bo and bo.count("clean_short(") == 2, "both YouTube variants are built"
    segs_i = [(0, 4, "consecutive day 2195 of a diary of a Runpreneur"), (4, 9, "if that resonates with you keep on watching"), (9, 15, "welcome back to consecutive day"), (300, 305, "so let's go")]
    assert INTRO_CLIP.endswith("Vlog Intro/runprenuer-intro_clip.mp4") and INTRO_TRIM_START == 1.0
    segs_c = [(0, 2.2, "So today I want to"), (19.9, 22.2, "So keep in mind,"), (22.2, 24.5, "keep on listening, hope"),
              (24.5, 26.8, "you find it useful."), (26.8, 28.6, "Welcome back to consecutive"), (28.6, 30.4, "day, 2057, with a")]
    txt, when = flat_captions(segs_c)
    assert "listening, hope you find it useful." in txt, "the chunks join, so a phrase split across them still matches"
    assert abs(when(txt.index("Welcome")) - 26.8) < 0.2, when(txt.index("Welcome"))
    w = intro_window(segs_c, 500)
    assert w and 26.3 < w[0] <= 26.9 and abs(w[1] - 26.8) < 0.3, ("the LAST sign-off before the welcome, not the first", w)
    assert intro_window([(0, 5, "just talking"), (300, 305, "let us go")], 600) is None, "no sign-off, no welcome: the jingle leads"
    assert intro_window([(0, 3, "welcome back to consecutive day 9")], 100)[0] >= 0.0
    assert pick_cut([(10.0, 10.9)], 10.2, 10.6) == (10.15, 10.7) and pick_cut([(1.0, 1.9)], 10.2, 10.6) is None
    led = {"a full.insv": {"date": "2026-09-10", "size": 3000, "status": "pulled"}, "a sum.insv": {"date": "2026-09-10", "size": 500, "status": "pulled"},
           "b sum.insv": {"date": "2026-09-11", "size": 500, "status": "pulled"}}
    assert teaser_waits("a sum.insv", led) and not teaser_waits("a full.insv", led) and not teaser_waits("b sum.insv", led), "a teaser waits only while its day's long clip is unfinished"
    led["a full.insv"].update({"status": "rendered", "episode": 2056, "role": "episode", "title": "GET YOUR TEAM|ALL IN"})
    assert not teaser_waits("a sum.insv", led) and episode_title_for(2056, led) == "GET YOUR TEAM|ALL IN" and episode_title_for(2057, led) is None
    import inspect as _i4; pr = _i4.getsource(process); assert "episode_title_for(day, ledger) or title" in pr, "the teaser banner carries the episode title"
    assert 'lines = (l1, l2, how)' in pr and 'title = (l1 + "|" + l2).upper()' in pr and "make_thumbnail(masters[\"9:16\"], duration, text, day, workdir, lines=lines)" in pr, "one headline: banner and thumbnail agree"
    assert 'e["horizon"] = horizon_for(masters)' in pr and source_fps("/nonexistent") is None and horizon_for({"16:9": "/nonexistent"}) is None
    assert lfmd_window([(0, 5, "hello"), (200, 210, "So the latest in my diary is that you should"), (240, 250, "stay positive, see you tomorrow")]) == (200, 250), "whisper's 'latest in my diary' (2056)"
    assert lfmd_window([(0, 5, "the learnings from my diary today"), (30, 40, "thank you as always")]) == (0, 40)
    assert lfmd_window([(0, 5, "I wrote it in my dairy today"), (30, 40, "see you tomorrow")]) == (0, 40), "the mis-spelt diary still counts"
    assert lfmd_window([(0, 5, "a diary of a Runpreneur"), (30, 40, "see you tomorrow")]) is None, "the show's name is not the section"
    assert lfmd_window([(0, 5, "So I suppose the learning from"), (5, 9, "a diet today is that problems"), (60, 70, "see you tomorrow")]) == (0, 70), "2060: mis-heard and split across two caption chunks"
    assert lfmd_window([(0, 5, "the learnings from my"), (5, 9, "diary today"), (40, 50, "stay positive")]) == (0, 50), "a phrase split over two chunks"
    assert lfmd_window([(0, 5, "I changed my diet today"), (40, 50, "stay positive")]) is None, "a diet on its own is not the section"
    assert DIARY_NEAR_MISS_RE.search("so the learning I took from the dire today") and not DIARY_NEAR_MISS_RE.search("the diary of a Runpreneur")
    # 2062 (18 Sep 2026): "the learning for my diary is there" -> "my dive". The section was skipped AND the near-miss
    # guard missed it too, so the card reached Kevin with no Learnings clip and nothing flagged. He sent it back.
    assert lfmd_window([(0, 5, "intro"), (390, 396, "ultimately the learning for my dive is there"), (500, 510, "see you tomorrow")]) == (390.0, 510.0), "2062: whisper heard dive"
    assert lfmd_window([(0, 5, "the learnings from my dive today"), (30, 40, "stay positive")]) == (0, 40), "1964/2032/2033's wording"
    assert lfmd_window([(0, 5, "learning from a diver today"), (30, 40, "stay positive")]) == (0, 40), "2042's wording"
    assert DIARY_NEAR_MISS_RE.search("the learning for my dive is there"), "a mis-heard diary must still reach the output gate"
    # "dive" on its own is an ordinary word (2062 also says "when you dive deeper into it"): only the tight context counts
    assert lfmd_window([(0, 5, "when you dive deeper into it"), (40, 50, "stay positive")]) is None, "a dive on its own is not the section"
    # 2081 (1 Oct 2026), its own captions: the clip was cut from the aside at 1:23; his line is at 6:37 and whisper heard "dive"
    s2081 = [(82.8, 83.9, "So there's always this vlog"), (83.9, 85.0, "for those, kind of my"), (85.0, 86.1, "diary, so to speak, so"), (86.1, 87.2, "I should call"),
             (87.2, 89.7, "a diary of a run-preneur."), (396.5, 397.8, "goals and objectives."), (397.8, 399.5, "So the next thing for"), (399.5, 401.2, "my dive for today is"),
             (401.2, 402.8, "when you are facing entrepreneur"), (524.8, 525.8, "Thank you as always."), (525.8, 526.5, "Stay positive, stay happy,")]
    assert lfmd_window(s2081) == (397.8, 525.8), "2081: the Learnings line, not the aside at 1:23: %s" % (lfmd_window(s2081),)
    assert lfmd_window(s2081[:5] + s2081[-2:]) is None, "'kind of my diary, so to speak' alone is not the section"
    assert lfmd_window([(0, 5, "I went for my dive this morning"), (40, 50, "stay positive")]) is None, "'for my dive' without 'today' is not the section"
    assert lfmd_window([(0, 5, "that paid for my dividends today"), (40, 50, "stay positive")]) is None, "only dive, diver, dives"
    assert lfmd_window([(0, 3, "this vlog for those kind"), (3, 6, "of my diary so to"), (40, 50, "stay positive")]) is None, "the aside split after 'kind' is still the aside"
    assert lfmd_start("of\nmy diary so", "those kind,") is None, "a line break or a comma in the join changes nothing"
    assert lfmd_window([(0, 5, "the learnings kind of my diary today are"), (40, 50, "stay positive")]) == (0, 50), "a real line with the same filler still counts"
    assert lfmd_window([(0, 3, "so the learnings sort"), (3, 6, "of my diary today are"), (40, 50, "stay positive")]) == (3, 50), "and split over two captions (the last caption that starts it, as before)"
    assert lfmd_window([(0, 5, "I want to dive into the numbers"), (40, 50, "stay positive")]) is None
    assert not DIARY_NEAR_MISS_RE.search("we learn a lot when we all go and dive deeper into the numbers together"), "too far from learn to be the section"
    # 2073 (27 Sep 2026): whisper wrote "the learnings of my dive today". "of" + a mis-heard diary was not covered, so no
    # clip was cut and the output gate held the card (rightly), with every later day stuck behind it.
    assert lfmd_window([(0, 5, "intro"), (375.36, 383.28, "So ultimately, the learnings of my dive today are that the people you spend the most time"), (400, 410, "see you tomorrow")]) == (375.36, 410.0), "2073: 'learnings of my dive'"
    # 2072 (27 Sep 2026): the 44-second summary says "day 2072 of the diary of a Runpreneur", which whisper wrote as "of the
    # diary cover on printer". The "of a" guard missed it, the show's name read as a Learnings line, and the summary was
    # refused as a second episode. The day number in front of "of the diary" is what marks the show's name.
    s2072 = [(0.0, 8.68, "So, consecutive day, 2072 of the diary cover on printer, and today's episode I talk all"),
             (8.68, 15.44, "about an injury recovery update from having a broken foot to back running again, and what"),
             (15.44, 20.56, "I learned and what would I do differently to expedite the recovery process."), (35, 38.96, "Stay positive, stay happy. I'll see you again tomorrow.")]
    assert lfmd_window(s2072) is None, "2072: the show's name, mis-heard, is not a Learnings section"
    assert lfmd_window([(0, 3, "So, consecutive day, 2072"), (3, 8, "of the diary cover on printer, and today's"), (30, 40, "see you tomorrow")]) is None, "the day number in the chunk before still marks the show's name"
    assert lfmd_window([(0, 5, "welcome to day 2,071 of the diary cover of Prenner"), (30, 40, "see you tomorrow")]) is None, "'2,071' as whisper writes it"
    assert lfmd_window([(0, 5, "day 2072 of the diary cover on printer, and the learnings from my diary today"), (30, 40, "see you tomorrow")]) == (0, 40), "a real Learnings line after the show's name still counts"
    # review, 27 Sep 2026: a number before "of MY diary" is a real line; a full stop or dash after the day number is still the show
    assert lfmd_window([(0, 5, "So the learnings from day 2073 of my diary are that"), (30, 40, "see you tomorrow")]) == (0, 40), "'day 2073 of my diary' is a Learnings line"
    assert lfmd_window([(0, 5, "the learnings for day 2073"), (5, 9, "in my diary today are"), (30, 40, "see you tomorrow")]) == (5, 40), "a number in the chunk before 'in my diary'"
    assert lfmd_window([(0, 4, "So, consecutive day 2072."), (4, 8, "Of the diary cover on printer, and today's"), (30, 40, "see you tomorrow")]) is None, "a full stop after the day number"
    assert lfmd_window([(0, 5, "consecutive day 2072 - of the diary cover on printer"), (30, 40, "see you tomorrow")]) is None, "a dash after the day number"
    assert lfmd_window([(0, 5, "I learned of a diver who ran it barefoot"), (30, 40, "see you tomorrow")]) is None, "'learned of a diver' is not the section"
    assert lfmd_window([(0, 5, "So, consecutive day 2072... of the diary cover on printer"), (30, 40, "see you tomorrow")]) is None, "an ellipsis after the day number"
    assert lfmd_window([(0, 5, "consecutive day 2072 — of the diary cover on printer"), (30, 40, "see you tomorrow")]) is None, "a long dash after the day number"
    assert lfmd_window([(0, 5, "these are the learnings of the diary of a Runpreneur"), (30, 40, "see you tomorrow")]) is None, "the 'of' route keeps the 'of a' guard"
    assert lfmd_window([(0, 5, "So the learnings from my diary of the day are rest more"), (30, 40, "see you tomorrow")]) == (0, 40), "'from my diary of the day' is a real line"
    assert lfmd_window([(0, 5, "the learnings from my dive of the day are rest"), (30, 40, "see you tomorrow")]) == (0, 40), "'from my dive of the day' too"
    assert lfmd_window([(0, 5, "So the learnings of my diary of the day are rest more"), (30, 40, "see you tomorrow")]) == (0, 40), "'of my diary of the day' (review, 27 Sep 2026)"
    assert lfmd_window([(0, 5, "the learnings of my dive of the day are rest"), (30, 40, "see you tomorrow")]) == (0, 40), "'of my dive of the day'"
    assert DIARY_NEAR_MISS_RE.search("the learnings I took of my dire of the day"), "the near-miss guard lets 'of the day' through too"
    assert lfmd_window([(0, 5, "welcome to the diary of the Runpreneur"), (30, 40, "see you tomorrow")]) is None, "'of the <anything but day>' stays the show's name"
    assert lfmd_window([(0, 5, "the learnings for day 2073 from the diary are"), (30, 40, "see you tomorrow")]) == (0, 40), "'from the diary' after a number still counts"
    assert lfmd_window([(0, 5, "I started in 2019. From the diary today, rest more"), (30, 40, "see you tomorrow")]) == (0, 40), "a year, then 'From the diary'"

    r = lfmd_receipt("", (295.52, 403.35), points=["There are no learnings from my diary on this, which need to be added."])
    assert r.startswith("- There are no learnings from my diary on this") and "4:55 to 6:43" in r and r.count("\n") == 1, r
    r2 = lfmd_receipt("", (1, 30), points=["No learnings clip", "The title is wrong"])
    assert r2.count("\n") == 2 and "- The title is wrong → rebuilt to this note: " in r2 and "nothing else on the episode changed" in r2, \
        "a point about something else gets its line, saying what the rebuild did and that nothing else changed (7 Oct 2026): %s" % r2
    assert lfmd_receipt("", (1, 30)) == "", "no note, nothing to answer"
    import inspect as _ins; rs = _ins.getsource(redo_lfmd); assert "receipt=rpath" in rs and "and resubmitted: release_hold(day)" in rs
    assert lfmd_window([(0, 5, "So I think the learning story for today is"), (30, 40, "see you tomorrow")]) == (0, 40), "1841 (2025): he says 'the learning story for today'"
    assert lfmd_window([(0, 5, "So consecutive day, 2056th of the diary of a Ron Prenner, and today's"), (30, 40, "see you tomorrow")]) is None, "the show's name is not a Learnings section (2056 teaser)"
    assert lfmd_window([(0, 5, "welcome back to consecutive day 2195 of the diary of a Runpreneur"), (30, 40, "stay positive")]) is None
    assert lfmd_window([(0, 5, "So the learnings from my diary of today"), (30, 40, "see you tomorrow")]) == (0, 40), "'my diary of today' still counts"
    assert lfmd_window([(0, 5, "the lessons for today"), (30, 40, "stay positive")]) == (0, 40)
    import inspect as _i3; ii = _i3.getsource(insert_intro); assert "intro_clip()" in ii and "check_intro_length(" in ii, "the jingle comes from the API copy and the output length is proved"
    try: check_intro_length("/nonexistent", "/nonexistent", "/nonexistent"); ok = True
    except SystemExit: ok = False
    assert ok, "unreadable paths measure 0 and pass the arithmetic; the real guard is on real files"
    assert lfmd_window([(0, 5, "intro"), (60, 66, "so anyway, so learning through my diary, running off road"), (66, 90, "one"), (90, 95, "see you again tomorrow")]) == (60.0, 95.0), "2195's wording"
    assert lfmd_window([(0, 5, "intro"), (60, 66, "So I suppose the learnings from my diet today"), (66, 90, "one"), (90, 95, "see you again tomorrow")]) == (60.0, 95.0), "2054: whisper heard diet"
    assert lfmd_window([(0, 5, "intro"), (60, 66, "the lessons from the dairy are"), (66, 90, "one"), (90, 95, "see you again tomorrow")]) == (60.0, 95.0), "lessons / dairy"
    assert lfmd_window([(0, 5, "I learned a lot on this diet plan"), (5, 40, "more")]) is None, "not a diary section"
    assert pick_cut([(4.2, 4.5), (7.9, 9.4)], 4.0, 9.0) == (8.05, 9.2), "the pause after the last sign-off word, speech back at its end"
    assert pick_cut([(4.2, 4.5), (6.0, 6.3)], 4.0, 9.0) is None, "word gaps under half a second never count"
    assert pick_cut([(30.83, 33.72)], 28.0, 34.0) == (30.98, 33.52), "2194: the caption ran 3 s past the last word"
    assert podcast_filter(8.05, 9.4).startswith("[0:a]atrim=0:8.050") and "atrim=9.400" in podcast_filter(8.05, 9.4) and podcast_filter(8.0, 8.0) is None
    f4 = record_updates(2195, {"full": "u1", "thumb": "t"}, "t", "r", "c"); assert f4["Reframed Video URL"] is None, "no Learnings clip means the old link is cleared"
    srt_c = "1\n00:00:28,000 --> 00:00:34,000\nhope you find it useful\n\n2\n00:00:34,000 --> 00:00:40,000\nwelcome back\n"
    assert "00:00:28,000 --> 00:00:30,980" in clip_caption_at(srt_c, 30.98) and "00:00:34,000 --> 00:00:40,000" in clip_caption_at(srt_c, 30.98), clip_caption_at(srt_c, 30.98)
    assert clip_caption_at(srt_c, 0.0) == srt_c
    import tempfile
    tf = os.path.join(tempfile.gettempdir(), "od-caps-%d.srt" % os.getpid()); open(tf, "w").write(srt_c)
    clipped = clip_caption_at(open(tf).read(), 30.98)
    with open(tf, "w") as fh: fh.write(clipped)
    assert len(open(tf).read()) > 50 and "00:00:30,980" in open(tf).read(), "the clipped caption file is written, never emptied"; os.remove(tf)
    assert master_complete("/nonexistent/master.mp4", "/nonexistent/clip.insv") is False
    t = title_from_transcript("So consecutive day, 2,225 of a diary of a Runpreneur, and today's episode I talk all about how you can record a video using a structured script to turn that video into an autonomous AI agent, which is going")
    assert "|" in t and "RECORD" in t and len(t) < 90, t
    assert title_from_transcript("nothing useful here") == "DIARY OF A|RUNPRENEUR"
    f = record_updates(2225, {"full": "u1", "lfmd": "u2", "summary": "u3", "thumb": "u4"}, "text", "why", "clip")
    assert f["Video Edited URL"] == "u1" and f["Reframed Video URL"] == "u2" and f["Summary Video URL"] == "u3"
    assert f["Thumbnail URL"] == "u4" and "Thumbnail URL" not in record_updates(2225, {"full": "u1"}, "t", "r", "c")
    real = thumbnail.titles_from_transcript
    thumbnail.titles_from_transcript = lambda t: (_ for _ in ()).throw(SystemExit("claude failed: offline"))
    try: l1, l2, how = thumb_lines("nothing useful here")
    finally: thumbnail.titles_from_transcript = real
    assert (l1, l2, how) == ("DIARY OF A", "RUNPRENEUR", "banner"), "a Claude failure falls back to the banner title, never stops the render"
    assert f["Record Status"] == STATUS_DONE and "why" in f["Notes"]
    f2 = record_updates(2225, {"full": None}, "t", "r", "c"); assert "Video Edited URL" not in f2
    f3 = record_updates(2225, {"summary": "u3"}, "t", "r", "c", role="teaser")
    assert "Record Status" not in f3 and "Transcription" not in f3 and f3["Summary Video URL"] == "u3", "a teaser never closes the episode"
    assert clip_role(41.6, False) == "teaser" and clip_role(700, True) == "episode" and clip_role(100, True) == "episode"
    # one day, ONE summary (2106, finding 20261015-phase-3-888): the flag decides, not the render order
    _flag = "spoken day 2101 disagrees with the date (2106); date used, flagged"
    _ok = "spoken day matches the date"
    _led = lambda why: {"a.insv": {"episode": 2106, "role": "teaser", "status": "rendered", "episode_reason": why}}
    assert summary_rival("b.insv", 2106, _ok, {}) == ("", ""), "the first summary of a day is always rendered"
    assert summary_rival("b.insv", 2106, _ok, _led(_flag))[0] == "replace", "a clean teaser replaces a flagged summary"
    assert summary_rival("b.insv", 2106, _flag, _led(_ok))[0] == "refuse", "a flagged teaser never overwrites a clean summary"
    assert summary_rival("b.insv", 2106, _ok, _led(_ok))[0] == "refuse", "two clean teasers: the first stays, the second is named"
    assert summary_rival("b.insv", 2106, _flag, _led(_flag))[0] == "refuse", "both flagged: the first stays, so the answer is the same either way"
    assert summary_rival("b.insv", 2107, _ok, _led(_ok)) == ("", ""), "another day's summary is not a rival"
    assert summary_rival("a.insv", 2106, _ok, _led(_ok)) == ("", ""), "a re-render of the day's own summary is not a rival of itself"
    segs = [(0, 5, "So consecutive day 2195"), (5, 60, "today I talk about off-road running"), (60, 70, "so the learnings from my diary today are"),
            (70, 95, "be careful on descents"), (95, 100, "Thank you as always, stay positive"), (100, 110, "[BLANK]")]
    assert lfmd_window(segs) == (60.0, 100.0), lfmd_window(segs)
    assert lfmd_window(segs[:2]) is None
    segs2 = [(0, 5, "learning from my diary teaser"), (5, 50, "body"), (50, 55, "learnings for my diary"), (55, 58, "see you tomorrow")]
    assert lfmd_window(segs2) == (50.0, 58.0), "last mention wins; padding never runs past the clip end"
    srt = "1\n00:00:58,000 --> 00:01:02,000\nA\n\n2\n00:01:02,000 --> 00:01:05,000\nB\n"
    shifted = shift_srt(srt, 60.0, 65.0)
    assert "00:00:00,000 --> 00:00:02,000" in shifted and "00:00:02,000 --> 00:00:05,000" in shifted, shifted
    # 5 Sep 2026: an empty captions.srt aborted overlays.py 'full' and killed the whole nightly run
    assert srt_cue_count(srt) == 2 and srt_cue_count("") == 0 and srt_cue_count("   \n\n  ") == 0
    assert srt_cue_count("1\nnot a cue\n") == 0, "a block with no timing line is not a cue"
    import tempfile
    with tempfile.TemporaryDirectory() as td:
        empty = os.path.join(td, "captions.srt"); open(empty, "w").write("")
        for bad, why in ((empty, "empty"), (os.path.join(td, "gone.srt"), "missing")):
            try: check_captions(bad, "test"); raise AssertionError("%s SRT must be refused" % why)
            except RuntimeError as exc: assert "test" in str(exc), str(exc)
        good = os.path.join(td, "ok.srt"); open(good, "w").write(srt)
        assert check_captions(good, "test") == 2
    # 7 Oct 2026: a hand-read Learnings window for 2086 and 2087, whose phrase whisper mangled past every route.
    # The typed window is held to the DETECTOR's own bounds, so it can never make a clip the detector would refuse.
    assert check_lfmd_window((334.88, 435.44), 458.8, 2086) == (334.88, 435.44)
    assert check_lfmd_window(("381", "501"), 504.1, 2087) == (381.0, 501.0), "strings off a text file are read as numbers"
    for bad, why in (((435.44, 334.88), "end before start"), ((-1, 100), "starts before the recording"),
                     ((100, 110), "9 s is under the 20 s floor"), ((100, 400), "300 s is over the 180 s ceiling"),
                     ((400, 470), "ends past a 458.8 s episode"), (("a", "b"), "not numbers")):
        try: check_lfmd_window(bad, 458.8, 2086); raise AssertionError("must refuse: " + why)
        except SystemExit as exc: assert "2086" in str(exc), str(exc)
    assert check_lfmd_window((400.0, 458.9), 458.8, 2086) == (400.0, 458.9), "half a second of rounding slack at the end"
    # the redo list: a bare day, a day with a reason, a day with a hand-read window, and a line naming no day
    assert redo_line("2086\n") == (2086, None)
    assert redo_line("2086 Learnings clip missed\n") == (2086, None)
    assert redo_line("2086 @334.88-435.44 whisper heard no diary word at all\n") == (2086, (334.88, 435.44))
    assert redo_line("2087 @381-501 'learning from an hour today'\n") == (2087, (381.0, 501.0))
    assert redo_line("# a comment\n") is None and redo_line("\n") is None and redo_line("  \n") is None
    # 2087 (7 Oct 2026): the "an hour" mis-hearing, and the ordinary words it must NOT take
    assert lfmd_window([(0, 5, "intro"), (381.0, 388.0, "So ultimately, learning from an hour today, that if you're running higher than 2,000 metres"), (495, 501, "stay positive, see you tomorrow")]) == (381.0, 501.0), "2087: 'learning from an hour today'"
    assert lfmd_window([(0, 5, "the learnings from my hour today are"), (30, 40, "see you tomorrow")]) == (0, 40), "'my hour' too"
    for text in ("I ran for an hour today and it was hard",
                 "we learned a lot in an hour, today was good",
                 "the learnings from an hour of running are",
                 "I will learn from our hours of work"):
        assert lfmd_window([(0, 5, text), (30, 40, "see you tomorrow")]) is None, "must not match: " + text
    # The jingle cut Kevin gives on a sent-back card (findings 20261018-ceo-memory-sweep-973 and
    # 20261025-phase-3-1077). 2100 came back three nights running and 2113 once more, each with a figure in the
    # note; find_pause is deterministic, so every redo put the jingle in the same wrong place.
    assert check_cut_override(26.0, 600.0, 2113) == 26.0
    assert check_cut_override("33", 600.0, 2100) == 33.0, "a figure typed off the card is read as a number"
    for bad, why in ((None, "not a number"), ("later", "not a number"), (float("nan"), "not finite"),
                     (-1.0, "before the start"), (400.0, "past the cold open"), (599.5, "under 2 s left")):
        try:
            check_cut_override(bad, 600.0, 2113); raise AssertionError("must refuse: " + why)
        except SystemExit as exc:
            assert "2113" in str(exc), str(exc)
    # the measured gap length is kept, so the podcast still has the same pause taken out
    assert cut_with_override(41.2, 43.7, 26.0, 600.0, 2113) == (26.0, 28.5, "operator")
    assert cut_with_override(41.2, 43.7, None, 600.0, 2113) == (41.2, 43.7, "detector"), "no figure, the detector stands"
    assert cut_with_override(41.2, 43.7, "", 600.0, 2113)[2] == "detector", "a blank figure is not a figure"
    # the door that stores it, and the one that takes it away again
    led = {"c.insv": {"episode": 2113, "role": "episode", "duration": 600.0}}
    saved = []
    import contextlib as _cl, io as _io
    with _cl.redirect_stdout(_io.StringIO()):     # set_cut tells the operator what it did; the selftest's stdout is JSON
        assert set_cut(2113, at="26", ledger=led, save=lambda l: saved.append(1)) == 26.0
        assert led["c.insv"]["intro_at_override"] == 26.0 and saved == [1]
        assert set_cut(2113, clear=True, ledger=led, save=lambda l: saved.append(1)) is None
        assert "intro_at_override" not in led["c.insv"], led
        for bad_day, bad_at, why in ((2113, "900", "a typo is refused at the keyboard"), (9999, "26", "an unknown day is refused")):
            try:
                set_cut(bad_day, at=bad_at, ledger=led, save=lambda l: saved.append(1)); raise AssertionError(why)
            except SystemExit as exc:
                assert str(bad_day) in str(exc), str(exc)
    # build_outputs must actually ASK for the stored figure, and the episode path must pass it: a door nothing
    # walks through is the bug these findings describe. Back-test by dropping cut_at= from the call at the
    # episode branch; this assertion then fails.
    import inspect as _i4
    bo = _i4.getsource(build_outputs)
    assert "cut_with_override(at, resume, cut_at" in bo, "the stored figure must override the detector's cut"
    pr2 = _i4.getsource(process)
    assert 'cut_at=e.get("intro_at_override")' in pr2, "the episode render must pass the stored figure"
    assert 'e["render_fps"] = source_fps(' in pr2, "the delivered frame rate must be measured onto the ledger"
    # Kevin's own words off the 2100 and 2113 cards. The figures he GAVE are taken; the figures that describe the
    # PAUSE's length are not, because taking a 5 there is how a note about the jingle puts the jingle at 5 s.
    assert jingle_cut_from("The intro jingle should happen at 26 seconds of the full episode. It is still not in the right place.") == (True, 26.0)
    # a time counts only in the sentence that names the jingle (review of PR 948): 2100's second sentence gives none
    assert jingle_cut_from("The jingle is still in the wrong place. It should appear at about 33 seconds on this episode, but you just need to look for that 5-second pause.") == (True, None)
    assert jingle_cut_from("The jingle should appear at about 33 seconds on this episode, but you just need to look for that 5-second pause.") == (True, 33.0)
    assert jingle_cut_from("The jingle still in the wrong place. I leave a pause after the intro of maybe 5 seconds.") == (True, None), "a pause length is not a cut point"
    assert jingle_cut_from("The jingle needs to wait until the pause.") == (True, None), "a jingle point with no figure drops any stored one"
    assert jingle_cut_from("The Learnings clip is the wrong section.") == (False, None), "no jingle point, nothing to act on"
    assert jingle_cut_from("") == (False, None) and jingle_cut_from(None) == (False, None)
    # two different figures in one note is refused, not averaged or picked
    assert jingle_cut_from("The jingle should be at 26 seconds. Actually the jingle belongs at 31 seconds.") == (True, None)
    assert jingle_cut_from("The jingle should be at 26 seconds, so at 26 s please.") == (True, 26.0), "the same figure twice is one figure"
    assert about_jingle("the intro music is late") and about_jingle("JINGLE") and not about_jingle("the thumbnail is wrong")
    # redo_day must actually act on it. Back-test by deleting the intro_at_override branch there; this fails.
    import inspect as _i5
    rd = _i5.getsource(redo_day)
    assert 'jingle_cut_from(card.get("feedback"' in rd and 'e["intro_at_override"] = check_cut_override(' in rd, \
        "a sent-back jingle figure must reach the ledger, or the night re-renders the same cut"
    assert 'e.pop("intro_at_override", None)' in rd, "a jingle point with no figure must drop a stored one"
    assert "intro_at_override" not in RESET_STALE, "his figure must survive a failed-clip reset"
    _selftest_note_times()
    print(json.dumps({"checks": 155, "failed": []}))


def _selftest_note_times():
    """16 Nov 2026, lessons sort lines 59 and 34. Kevin's own sentences, word for word off his cards."""
    # the jingle: 1808 (20 Oct) and 2113 (2 and 5 Nov), each of which read as nothing before, so the detector ran again
    assert jingle_cut_from("The intro jingle should go in at exactly 27 seconds of the full video.") == (True, 27.0)
    assert jingle_cut_from("The intro jingle should happen at 00:00:26 of the full episode.") == (True, 26.0)
    assert jingle_cut_from("Try again - the instructions are pretty clear - The intro jingle should happen at 00:00:26s of the full episode.") == (True, 26.0)
    assert jingle_cut_from("The intro jingle should be at 0:26 on the full episode.") == (True, 26.0), "m:ss"
    # a Learnings time in the same note never moves the jingle, and a jingle figure is never a Learnings start
    assert jingle_cut_from("The intro jingle is still in the wrong place. The learnings from my diary start at 4:37.") == (True, None)
    assert learnings_time_from("The intro jingle should happen at 26 seconds of the full episode.") == (False, None)
    # the Learnings clip: twelve notes gave its start and nothing read one
    assert learnings_time_from("Learnings from my diary is at exactly 4 minutes and 37 seconds of the main episode.") == (True, 277.0)
    assert learnings_time_from("Learnings from my diary is wrong. It should kick in at around 4:32 of the main episode.") == (True, 272.0), \
        "the one sentence straight after, plainly about the same clip, is read (Kevin, 16 Nov 2026)"
    assert learnings_time_from("The learnings from my diary is fine. The jingle should start at 0:05.") == (True, None), \
        "a time never carries out of its own sentence into another part of the episode (review of PR 948)"
    assert learnings_time_from("Learnings from my diary should kick in at around 4:32 of the main episode.") == (True, 272.0)
    assert learnings_time_from("Learning from my diary is at 4m50s of the episode - please sort and resubmit for approval") == (True, 290.0)
    assert learnings_time_from("There was a learnings from my diary in this episode, about 7 minutes and 8 seconds in.") == (True, 428.0)
    assert learnings_time_from('There was a "Learnings for my diary" which was at about 9:50 into the episode.') == (True, 590.0)
    # 2112, 13 Oct: two times, one of them about a different episode, so neither is taken
    assert learnings_time_from('"Learnings from my diary" is not correct. I think it kicked in at about 4:30 on the main episode. '
                               'I gave you feedback on a different episode about 6 minutes and 30 seconds in.') == (True, None)
    assert learnings_time_from("The learnings clip is about 2 minutes long.") == (True, None), "a length is not a start"
    assert learnings_time_from("Learning from my diary is still not in the right place") == (True, None)
    # his times are on the FULL episode, 7 s ahead of the recording after the jingle (2121: 4:37 = 270 s recorded)
    assert master_time(277.0, 25.65) == 270.0 and master_time(20.0, 25.65) == 20.0
    assert master_time(28.0, 25.65) == 25.65, "inside the jingle: the cut"
    assert master_time(277.0, None) is None, "no recorded cut, no guessed shift"
    assert full_time(270.0, 25.65) == 277.0 and full_time(20.0, 25.65) == 20.0 and full_time(270.0, None) == 270.0
    assert window_words((269.7, 343.0), 25.65) == "4:36 to 5:50 of the full episode" and window_words((269.7, 343.0)) == "4:29 to 5:43"
    # the clip from a given start ends where the detector's would, and the two cannot drift apart
    segs = [(0, 5, "intro"), (381.0, 388.0, "So ultimately, learning from an hour today, that if you're running higher than 2,000 metres"),
            (440.0, 450.0, "keep it in mind"), (495, 501, "stay positive, see you tomorrow")]
    assert lfmd_window_at(segs, lfmd_window(segs)[0]) == lfmd_window(segs) == (381.0, 501.0)
    assert lfmd_window_at(segs, 382.0) == (381.0, 501.0), "a caption starting up to 1.5 s before his figure is its start"
    assert lfmd_window_at(segs, 384.0) == (384.0, 501.0), "and never further back"
    assert lfmd_window_at(segs, 600.0) is None and lfmd_window_at([], 10.0) is None
    # his time is where to LOOK (review of PR 948): the clip starts on Learnings words heard near it, never at his time alone
    assert place_from_note(segs, 385.0) == ((381.0, 501.0), "So ultimately, learning from an hour today, that if you're running higher than 2,000 metres")
    assert place_from_note(segs, 445.0) == (None, None) and place_from_note(segs, 900.0) == (None, None)
    assert learnings_time_from("There are learnings from my diary around about the 6:30 mark of the episode.") == (True, 390.0), "2062"
    assert learnings_time_from("Everyday learnings for my diary. It's at 6 minutes and 58 seconds of the full episode, then the learnings for my diary.") == (True, 418.0)
    # a length or an end is never a start
    for n in ("The learnings clip should run for about 2 minutes.", "The learnings from my diary should end at 8:05.",
              "The learnings from my diary is around 1 minute and 30 seconds in length."):
        assert learnings_time_from(n) == (True, None), n
    entry = {"episode": 2121, "intro_at": 25.65}
    assert note_learnings_at("Learnings from my diary is at exactly 4 minutes and 37 seconds of the main episode.", entry) == {"full": 277.0, "master": 270.0}
    import contextlib as _cl2, io as _io2
    with _cl2.redirect_stderr(_io2.StringIO()):
        assert note_learnings_at("Learnings from my diary is at 4:37.", {"episode": 2121}) is None, "no recorded cut: not placed"
    # the record that lets the gate take his time as evidence, kept only while the window is the same one
    e = {}; note_record(e, {"full": 277.0, "master": 270.0}, (270.0, 343.0))
    assert "lfmd_from_note" not in e, "no heard words, no record: the note alone is never evidence"
    note_record(e, {"full": 277.0, "master": 270.0}, (270.0, 343.0), "latest on my diet for")
    assert e["lfmd_from_note"] == {"full": 277.0, "master": 270.0, "window": [270.0, 343.0], "heard": "latest on my diet for"}
    note_record(e, None, (270.0, 343.0)); assert "lfmd_from_note" in e, "the same window carried through a re-render"
    note_record(e, None, (300.0, 380.0)); assert "lfmd_from_note" not in e, "a different window is not his"


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("mode"); ap.add_argument("clip", nargs="?"); ap.add_argument("--day", type=int, default=0); ap.add_argument("--only", default="")
    ap.add_argument("--out", default=os.path.expanduser("~/knowledge-os/logs/content-engine/manual"))
    ap.add_argument("--limit", type=int, default=1); ap.add_argument("--keep", action="store_true")
    ap.add_argument("--receipt", default=""); ap.add_argument("--why", default="")
    ap.add_argument("--window", default="", help="START-END in seconds: the Learnings section read off the captions by hand, for redo --only lfmd")
    ap.add_argument("--at", default="", help="seconds: where the jingle goes on this episode, from Kevin's own note (render.py cut)")
    ap.add_argument("--clear", action="store_true", help="render.py cut: drop the stored figure and let the detector choose again")
    a = ap.parse_args()
    if a.mode == "selftest": selftest()
    elif a.mode == "run": run(a.limit, a.keep)
    elif a.mode == "redo" and a.only == "lfmd":
        w = None
        if a.window:
            parts = re.split(r"[-\s]+", a.window.strip().lstrip("@"))
            if len(parts) != 2: raise SystemExit('usage: --window START-END (seconds), e.g. --window 334.88-435.44')
            w = (float(parts[0]), float(parts[1]))
        redo_lfmd(a.day, w)
    elif a.mode == "redo-requested": redo_requested()
    elif a.mode == "redo": redo_full(a.day, keep=a.keep if hasattr(a, "keep") else False)
    elif a.mode == "one": one(a.clip, a.day, a.out)
    elif a.mode == "cut":
        if not a.day or not (a.at or a.clear): raise SystemExit('usage: render.py cut --day N --at 26.0   (or --clear)')
        set_cut(a.day, at=(a.at or None), clear=a.clear)
    elif a.mode == "resubmit-ready": resubmit_ready()
    elif a.mode == "queue-sent-back": print(json.dumps(queue_sent_back()))
    elif a.mode == "redo-day":
        if not (a.day and a.receipt and a.why): raise SystemExit("usage: render.py redo-day --day N --receipt FILE --why \"one line\"")
        redo_day(a.day, a.receipt, a.why)
    else: raise SystemExit("unknown mode")
