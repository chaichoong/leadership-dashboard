#!/usr/bin/env python3
"""publish.py — R10 of the Content Engine's Runpreneur 360 lane: scheduling through GoHighLevel.

Only episodes Kevin APPROVED on the card (approvals.json verdict "approved", record at
"Approved for Publishing" or later) ever reach this script. Everything goes through the
GHL Social Planner on the Runpreneur sub-account, the channels the team used by hand:

  Stage 1, the night after approval: the FULL episode to YouTube (GHL youtube account,
           type video, public), scheduled for 06:00 London that morning, with the thumbnail.
  Stage 2, the night after YouTube publishes: GHL reports the video link; it goes onto the
           record and into the copy (the "[ADD YOUTUBE LINK]" line), then the SUMMARY clip
           (09:00) and the LEARNINGS clip (17:00) are scheduled to every connected social
           channel with that record's copy for the platform.
  sync:    every night, GHL post statuses -> published links onto the record's link fields;
           when every post is out the record reads "Published".

Kevin's publishing map (3 Sep 2026): the teaser and the Learnings clip go to the socials
and drive people to the full episode on YouTube. So the socials wait for the YouTube link;
without a YouTube account connected in GHL (Kevin's one click, the OAuth start URL is
printed by `youtube-link`) the approved episode holds and the digest line says so.

Media is uploaded once per file into the GHL media library (curl, key via a config file
so it never sits in the process table) and the CDN URL is cached in publishing.json.
X is not scheduled: GHL dropped it in Dec 2024. Nothing here creates a post unless the
episode is approved; `plan` prints what a run would do and creates nothing.

State: ~/knowledge-os/logs/content-engine/publishing.json (episode -> media urls, posts,
youtube link). The repo is public; keys live in ~/.config/od/.
"""
import argparse, datetime as dt, json, os, re, subprocess, sys, tempfile, time, urllib.error, urllib.parse, urllib.request
from zoneinfo import ZoneInfo

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import watch  # noqa: E402
import platform_copy as pc  # noqa: E402
import approval  # noqa: E402
import youtube_ads  # noqa: E402

LONDON = ZoneInfo("Europe/London")
GHL = "https://services.leadconnectorhq.com"
FFMPEG = os.path.expanduser("~/tools/bin/ffmpeg"); FFPROBE = os.path.expanduser("~/tools/bin/ffprobe")
KEY_FILE = os.path.expanduser("~/.config/od/ghl_social_key_runpreneur")
LOC_FILE = os.path.expanduser("~/.config/od/ghl_location_id_runpreneur")
USER_FILE = os.path.expanduser("~/.config/od/ghl_user_id_kevin")
# Resolved at CALL time, never bound at import: the sibling of finding 20261203-phase-3-1559's
# approval.py bug, found by the same sweep. STATE stays as the real default for anything reading
# the constant; load_state and save_state ask _state_path().
STATE = os.path.join(watch.CE_DIR, "publishing.json")


def _state_path():
    return os.path.join(os.path.dirname(watch.LEDGER), "publishing.json")
EDITED_ROOT = os.path.expanduser("~/Library/CloudStorage/GoogleDrive-kevin@runpreneur.org.uk/Shared drives/Marketing/Runpreneur/Runpreneur Edited Video")
UA = "Mozilla/5.0 od-content-engine"   # Cloudflare in front of GHL bans the default Python user agent

STATUS_APPROVED = approval.STATUS_APPROVED
STATUS_YT = "YT Publishing & SEO in Progress"
STATUS_SOCIALS = "Publishing In Progress"
STATUS_PUBLISHED = "Published"
PUBLISHABLE = (STATUS_APPROVED, STATUS_YT, STATUS_SOCIALS)
YT_SLOT, SUMMARY_SLOT, LFMD_SLOT = (6, 0), (9, 0), (17, 0)     # kept for the specs; the real times come from PLATFORM_SLOTS
STAGGER_HOURS = 6     # YouTube: a second episode the same day goes six hours later, a third twelve (catch-up, 8 Sep 2026)
STAGGER_SOCIAL_HOURS = 2
# Same-day publishing (Kevin, 8 Sep 2026): YouTube first thing, the clips later the same day when each
# platform is busiest in the UK. LinkedIn is a lunchtime and end-of-day read; Facebook and Instagram
# lunchtime and early evening; TikTok evening; Threads with Instagram.
PLATFORM_SLOTS = {"youtube": {"full": (6, 0)},
                  "linkedin": {"summary": (12, 0), "lfmd": (17, 30)}, "facebook": {"summary": (12, 30), "lfmd": (18, 0)},
                  "instagram": {"summary": (12, 30), "lfmd": (18, 0)}, "threads": {"summary": (12, 0), "lfmd": (18, 0)},
                  "tiktok": {"summary": (13, 0), "lfmd": (19, 30)}}
SOON_MINUTES = 15   # GoHighLevel refused a post 5 minutes out with "Schedule Date must be after current date" (9 Sep 2026); 15 clears its own minimum
SOCIAL_LEAD_MINUTES = 30   # a social post carries the YouTube link, so it never goes out before the video is public + this


def staggered(slot, index, hours=STAGGER_HOURS):
    """(hour, minute) for the index-th episode published the same day: 06:00, 12:00, 18:00 for YouTube."""
    return ((slot[0] + hours * index) % 24, slot[1])


def when_for(platform, clip, index, now=None, youtube_at=None):
    """The UTC ISO time a post goes out: today's slot for that platform and clip, moved along for the
    index-th episode of the day; if the slot has already passed, a few minutes from now. Same day, never
    tomorrow (Kevin, 10 Sep 2026: "YouTube in the morning and then the social media and everything else in
    the afternoon... we weren't going to do day one and day two"). A social post carries the YouTube link, so
    it is never earlier than the video going public plus SOCIAL_LEAD_MINUTES either."""
    now = now or dt.datetime.now(LONDON)
    base = PLATFORM_SLOTS.get(platform, {}).get(clip) or (SUMMARY_SLOT if clip == "summary" else LFMD_SLOT if clip == "lfmd" else YT_SLOT)
    h, m = staggered(base, index, STAGGER_HOURS if platform == "youtube" else STAGGER_SOCIAL_HOURS)
    slot = now.replace(hour=h, minute=m, second=0, microsecond=0)
    if slot < now + dt.timedelta(minutes=SOON_MINUTES): slot = now + dt.timedelta(minutes=SOON_MINUTES)
    if platform != "youtube" and youtube_at:
        try: yt = dt.datetime.strptime(youtube_at, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=dt.timezone.utc).astimezone(LONDON)
        except (TypeError, ValueError): yt = None
        if yt and slot < yt + dt.timedelta(minutes=SOCIAL_LEAD_MINUTES): slot = yt + dt.timedelta(minutes=SOCIAL_LEAD_MINUTES)
    return slot.astimezone(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def youtube_at(entry):
    """When this episode's YouTube video goes public, from the post the engine already made."""
    for k, p in (entry.get("posts") or {}).items():
        if k.startswith("youtube|") and p.get("clip") == "full":
            return p.get("scheduled") or p.get("published_at")
    return None
PLACEHOLDER = "[ADD YOUTUBE LINK]"
MODE_FILE = os.path.expanduser("~/.config/od/content_engine_mode")   # "test" (default) or "live"; Kevin flips it


def mode():
    """TEST until Kevin says live. Test mode runs the whole chain but keeps it off the public feeds:
    YouTube goes up UNLISTED (so the link exists and the copy fills), the socials are created as
    DRAFTS in the planner for him to open and check. Live mode: public video, scheduled posts."""
    try: m = open(MODE_FILE).read().strip().lower()
    except OSError: return "test"
    return "live" if m == "live" else "test"

# Which clip and which copy field each channel gets. "clip" is the file kind on the edited
# folder; "record" is which of the episode's three records carries the copy. Keys are
# GHL platform names (accounts list); "types" narrows by account type.
CHANNELS = {
    "youtube":   {"types": ("profile", "business", "page"), "stage": 1, "posts": [{"clip": "full", "record": "Long Form Video", "field": "YouTube Copy", "slot": YT_SLOT, "ptype": "post"}]},
    # the Learnings clip is also a YouTube Short, published with the socials the day after the full episode (Kevin, 4 Sep 2026)
    "youtube-short": {"platform": "youtube", "types": ("profile", "business", "page"), "stage": 2, "posts": [
        {"clip": "lfmd", "record": "Learnings From My Diary", "field": "YouTube Reels Copy", "slot": LFMD_SLOT, "ptype": "post", "yt_type": "short"}]},
    "tiktok":    {"types": ("profile", "business"), "stage": 2, "posts": [
        {"clip": "summary", "record": "Short Form Video", "field": "TikTok Copy", "slot": SUMMARY_SLOT, "ptype": "post"},
        {"clip": "lfmd", "record": "Learnings From My Diary", "field": "TikTok Copy", "slot": LFMD_SLOT, "ptype": "post"}]},
    "facebook":  {"types": ("page",), "stage": 2, "posts": [
        {"clip": "summary", "record": "Short Form Video", "field": "Facebook Reels Copy", "slot": SUMMARY_SLOT, "ptype": "reel"},
        {"clip": "lfmd", "record": "Learnings From My Diary", "field": "Facebook Post Copy", "slot": LFMD_SLOT, "ptype": "post"}]},
    "instagram": {"types": ("profile", "business", "page"), "stage": 2, "posts": [
        {"clip": "summary", "record": "Short Form Video", "field": "Instagram Reels Copy", "slot": SUMMARY_SLOT, "ptype": "reel"},
        {"clip": "lfmd", "record": "Learnings From My Diary", "field": "Instagram Post Copy", "slot": LFMD_SLOT, "ptype": "reel"}]},
    "linkedin":  {"types": ("page", "profile"), "stage": 2, "posts": [
        {"clip": "summary", "record": "Short Form Video", "field": "LinkedIn Copy", "slot": SUMMARY_SLOT, "ptype": "post"},
        {"clip": "lfmd", "record": "Learnings From My Diary", "field": "LinkedIn Copy", "slot": LFMD_SLOT, "ptype": "post"}]},
    "threads":   {"types": ("profile", "business", "page"), "stage": 2, "posts": [
        {"clip": "summary", "record": "Short Form Video", "field": "Threads Copy", "slot": SUMMARY_SLOT, "ptype": "post"},
        {"clip": "lfmd", "record": "Learnings From My Diary", "field": "Threads Copy", "slot": LFMD_SLOT, "ptype": "post"}]},
}
# Where each channel's published link lands on the episode record (the team's QC page reads these).
# Both sets: the "Link of ..." fields and the fields Ericamae filled by hand, which the team's QC and
# Ready pages read (YouTube Link, TikTok Link, Facebook Post Link, Instagram Post Link, LinkedIn Link,
# Threads Link). Written on the Full record AND on the clip's own record (Short / Learnings), as she did.
LINK_FIELDS = {("youtube", "full"): ("YouTube Full Link", "Link of Youtube Video", "YouTube Link"), ("youtube", "lfmd"): ("Link of Youtube Shorts",),
               ("tiktok", "summary"): ("Link of Tiktok Video", "TikTok Link"), ("tiktok", "lfmd"): ("TikTok Link",),
               ("facebook", "summary"): ("Link of Facebook Reels", "Facebook Post Link"), ("facebook", "lfmd"): ("Link of Facebook Page Post", "Facebook Post Link"),
               ("instagram", "summary"): ("Link of Instagram Reels", "Instagram Post Link"), ("instagram", "lfmd"): ("Link of Instagram Post", "Instagram Post Link"),
               ("linkedin", "summary"): ("Link of Linkedin Post", "LinkedIn Link"), ("linkedin", "lfmd"): ("LinkedIn Link",),
               ("threads", "summary"): ("Link of Threads Post", "Threads Link"), ("threads", "lfmd"): ("Threads Link",)}
CLIP_RECORD = {"summary": "Short Form Video", "lfmd": "Learnings From My Diary", "full": "Long Form Video"}
CLIP_FILES = {"full": "Episode_%d_Full_Episode.mp4", "lfmd": "Ep%d_LFMD.mp4", "summary": "Ep%d_Summary.mp4", "thumb": "Episode_%d_Thumbnail.png",
              "podcast": "Ep%d_Podcast.mp3",
              # clean YouTube pair (no burnt-in captions) with caption files, for the direct upload route (9 Sep 2026)
              "full_yt": "Episode_%d_Full_Episode_YT.mp4", "full_srt": "Episode_%d_Full_Episode_YT.srt", "lfmd_yt": "Ep%d_LFMD_YT.mp4", "lfmd_srt": "Ep%d_LFMD_YT.srt"}
TIKTOK = {"privacyLevel": "PUBLIC_TO_EVERYONE", "promoteOtherBrand": False, "enableComment": True, "enableDuet": True, "enableStitch": True,
          "videoDisclosure": False, "promoteYourBrand": False}


# ---------- pure (selftested) ----------

def slot_iso(day_london, hm):
    """A London wall-clock slot as the UTC ISO string GHL wants."""
    local = dt.datetime(day_london.year, day_london.month, day_london.day, hm[0], hm[1], tzinfo=LONDON)
    return local.astimezone(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def youtube_parts(youtube_copy, day):
    """The YouTube copy is 'SEO Title: ...', 'Description: ...', 'Hashtags: ...'. Title max 100."""
    text = (youtube_copy or "").strip()
    m = re.search(r"SEO Title:\s*(.+)", text)
    title = (m.group(1).strip() if m else "Diary of a Runpreneur, Day %d" % day)[:100]
    body = re.sub(r"^SEO Title:.*\n?", "", text).strip()
    body = re.sub(r"^Description:\s*", "", body).replace("\nHashtags:", "\n")
    return title, body.strip()


PLACEHOLDER_RE = re.compile(r"\[[A-Z][A-Z /_-]{2,}\]")   # [ADD YOUTUBE LINK], [LINK], [INSERT ...]


def placeholder_left(text):
    """Any bracketed ALL-CAPS token still in the text. Kevin, 8 Sep 2026: copy with an unfilled placeholder
    must never reach a platform, so this is checked on every post and every article before it is created."""
    m = PLACEHOLDER_RE.search(text or "")
    return m.group(0) if m else None


def with_youtube_link(copy, link):
    """Fill the placeholder line, or add the link if the copy never had one. Never leaves the placeholder in a post."""
    text = (copy or "").strip()
    if PLACEHOLDER in text: return text.replace(PLACEHOLDER, link)
    if link and link not in text: return text + "\n\nWatch the full episode: " + link
    return text


def account_map(accounts):
    """Active GHL accounts per channel, X excluded (GHL dropped it Dec 2024). Returns {platform: [account]}."""
    out = {}
    wanted = {cfg.get("platform", k): cfg["types"] for k, cfg in CHANNELS.items()}
    for a in accounts:
        p = a.get("platform")
        if p not in wanted or not a.get("active") or a.get("type") not in wanted[p]: continue
        out.setdefault(p, []).append(a)
    return out


def build_post(platform, account, spec, copy, media_url, thumb_url, schedule_iso, user_id, day, title=None, status="scheduled", privacy="public"):
    """One GHL post body: one account, that platform's copy, the clip, the slot."""
    media = {"url": media_url, "type": "video/mp4"}
    if thumb_url and spec["clip"] == "full": media["thumbnail"] = thumb_url
    body = {"accountIds": [account["id"]], "summary": copy, "media": [media], "type": spec["ptype"], "status": status,
            "userId": user_id, "createdBy": user_id, "tags": []}
    if status == "scheduled": body["scheduleDate"] = schedule_iso
    if platform == "tiktok": body["tiktokPostDetails"] = dict(TIKTOK)
    if platform == "youtube": body["youtubePostDetails"] = {"title": title or ("Diary of a Runpreneur, Day %d" % day), "privacyLevel": privacy, "type": spec.get("yt_type", "video")}
    if platform == "facebook": body["facebookPostDetails"] = {"type": spec["ptype"]}
    if platform == "instagram": body["instagramPostDetails"] = {"type": spec["ptype"], "showOnFeed": True}
    return body


def build_text_post(account, text, schedule_iso, user_id, image_url=None, status="scheduled"):
    """A text post, optionally with one image, for LinkedIn or a Facebook page. No clip, no video."""
    body = {"accountIds": [account["id"]], "summary": text, "type": "post", "status": status, "userId": user_id, "createdBy": user_id, "tags": []}
    if image_url: body["media"] = [{"url": image_url, "type": "image/png"}]
    if status == "scheduled": body["scheduleDate"] = schedule_iso
    if account.get("platform") == "facebook": body["facebookPostDetails"] = {"type": "post"}
    return body


def post_key(platform, account_id, clip):
    return "%s|%s|%s" % (platform, clip, account_id)


def stage_for(entry, youtube_connected):
    """What this episode needs next: 'youtube', 'wait-youtube-account', 'wait-youtube-link', 'socials' or 'done'."""
    posts = entry.get("posts", {})
    yt = [p for k, p in posts.items() if k.startswith("youtube|")]
    if not yt:
        return "youtube" if youtube_connected else "wait-youtube-account"
    if not entry.get("youtube_link"):
        return "wait-youtube-link"
    socials = [k for k in posts if not k.startswith("youtube|")]
    return "done" if socials else "socials"


# ---------- state + GHL ----------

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


# ---------- brands: one publisher, two brand profiles (Kevin's ruling, 2 Sep 2026) ----------
# Brand = the record's Category. Each brand has its own GHL sub-account key and an ALLOWLIST of the
# accounts it may post to; anything not listed is refused by name. Operations Director may reach
# exactly the Operations Director LinkedIn page and the Operations Director Facebook page (once Kevin
# connects it in GHL), never Kevin's profile, never a Runpreneur page, never TikTok. "bridge" is the
# Runpreneur-framed post on Kevin's own profile (Kevin, 3 Sep 2026): Runpreneur brand, profile only.
BRANDS = {
    "Runpreneur": {"key": KEY_FILE, "loc": LOC_FILE, "category": "Runpreneur",
                   "allow": {"episode": None,                                     # None = every active account CHANNELS knows
                             "bridge": [("linkedin", "profile")]}},
    "Operations Director": {"key": os.path.expanduser("~/.config/od/ghl_social_key_od"), "loc": os.path.expanduser("~/.config/od/ghl_location_id_od"),
                            "category": "Operations Director",
                            "allow": {"post": [("linkedin", "page", "Operations Director"), ("facebook", "page", "Operations Director")]}},
}


def brand_of(record_fields):
    """The brand a record belongs to, from its Category. Anything else is refused: a record with no
    brand must never reach a publisher."""
    cat = (record_fields or {}).get("Category")
    for b, cfg in BRANDS.items():
        if cfg["category"] == cat: return b
    raise SystemExit("brand guard: record Category %r is not a brand this publisher knows" % (cat,))


def allowed_accounts(brand, lane, accounts):
    """The active GHL accounts this brand may use for this lane, or a refusal. A (platform, type[, name])
    rule matches an account; an account matching no rule is never returned. Names are compared exactly:
    the OD sub-account also carries the Runpreneur page and Kevin's profile, which OD must never use."""
    rules = BRANDS[brand]["allow"].get(lane)
    if rules is None and lane in BRANDS[brand]["allow"]: return [a for a in accounts if a.get("active")]
    if rules is None: raise SystemExit("brand guard: %s has no lane %r" % (brand, lane))
    out = []
    for a in accounts:
        if not a.get("active"): continue
        for r in rules:
            if a.get("platform") == r[0] and a.get("type") == r[1] and (len(r) < 3 or a.get("name") == r[2]):
                out.append(a); break
    return out


def assert_brand(record_fields, brand):
    """Refuse a cross-brand publish with a named reason (Kevin's ruling: a test must refuse cross-brand output)."""
    got = brand_of(record_fields)
    if got != brand:
        raise SystemExit("brand guard: record %r is %s, refused by the %s publisher" % ((record_fields or {}).get("Content Name"), got, brand))
    return True


def _cfg(brand="Runpreneur"):
    b = BRANDS[brand]
    return open(b["key"]).read().strip(), open(b["loc"]).read().strip(), open(USER_FILE).read().strip()


def ghl(method, path, body=None, brand="Runpreneur"):
    key, _, _ = _cfg(brand)
    req = urllib.request.Request(GHL + path, data=json.dumps(body).encode() if body is not None else None, method=method,
                                 headers={"Authorization": "Bearer " + key, "Version": "2021-07-28", "Accept": "application/json",
                                          "Content-Type": "application/json", "User-Agent": UA})
    try:
        with urllib.request.urlopen(req, timeout=120) as r: return json.load(r)
    except urllib.error.HTTPError as e:
        raise SystemExit("GHL %s %s -> %s: %s" % (method, path, e.code, e.read().decode()[:400]))


def accounts(brand="Runpreneur"):
    _, loc, _ = _cfg(brand)
    return ghl("GET", "/social-media-posting/%s/accounts" % loc, brand=brand)["results"]["accounts"]


def upload_media(path, brand="Runpreneur"):
    """Multipart upload through curl. The key goes in a curl config file (mode 600), never an argument."""
    key, loc, _ = _cfg(brand)
    with tempfile.NamedTemporaryFile("w", delete=False, suffix=".curlrc") as fh:
        os.chmod(fh.name, 0o600)
        fh.write('header = "Authorization: Bearer %s"\nheader = "Version: 2021-07-28"\nuser-agent = "%s"\n' % (key, UA))
        cfg = fh.name
    mime = "image/png" if path.endswith(".png") else ("audio/mpeg" if path.endswith(".mp3") else "video/mp4")
    try:
        r = subprocess.run(["curl", "-s", "-K", cfg, "-F", "file=@%s;type=%s" % (path, mime), "-F", "hosted=false", "-F", "name=" + os.path.basename(path),
                            GHL + "/medias/upload-file?altType=location&altId=" + loc], capture_output=True, text=True, timeout=1800)
    finally:
        os.remove(cfg)
    try: d = json.loads(r.stdout)
    except ValueError: raise SystemExit("media upload failed for %s: %s" % (os.path.basename(path), (r.stdout or r.stderr)[:300]))
    if not d.get("url"): raise SystemExit("media upload returned no url for %s: %s" % (os.path.basename(path), r.stdout[:300]))
    return d["url"]


def episode_files(day):
    folder = os.path.join(EDITED_ROOT, approval_hundreds(day), str(day))
    return {k: os.path.join(folder, name % day) for k, name in CLIP_FILES.items()}


def approval_hundreds(day):
    import render
    return render.hundreds_folder(day)


MEDIA_MAX_BYTES = 450 * 1024 * 1024   # 9 Sep 2026: GoHighLevel's edge answered 413 to a 740 MB episode that would have gone through a week earlier; 449 MB still goes
MEDIA_AUDIO_KBPS = 160


def fit_bitrate_kbps(size_bytes, duration_s, limit=MEDIA_MAX_BYTES, audio_kbps=MEDIA_AUDIO_KBPS, margin=0.92):
    """Video bitrate (kbps) that lands a file of `duration_s` under the upload limit with the audio track kept.
    None when the file already fits."""
    if size_bytes <= limit or duration_s <= 0: return None
    total_kbps = (limit * margin * 8 / 1000.0) / duration_s
    return max(int(total_kbps - audio_kbps), 1500)


def fit_for_upload(path, limit=MEDIA_MAX_BYTES):
    """The file to upload: the original when it fits, otherwise a transcode under the limit in the work folder.
    The Drive archive keeps the full-quality file; YouTube re-encodes whatever it gets anyway."""
    size = os.path.getsize(path)
    if size <= limit or not path.endswith(".mp4"): return path
    dur = float(subprocess.run([FFPROBE, "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", path], capture_output=True, text=True).stdout or 0)
    kbps = fit_bitrate_kbps(size, dur, limit)
    out = os.path.join(watch.WORK, "upload_" + os.path.basename(path))
    subprocess.run([FFMPEG, "-v", "error", "-y", "-i", path, "-c:v", "h264_videotoolbox", "-b:v", "%dk" % kbps, "-maxrate", "%dk" % int(kbps * 1.15), "-bufsize", "%dk" % (kbps * 2),
                    "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "%dk" % MEDIA_AUDIO_KBPS, "-movflags", "+faststart", out], check=True)
    got = os.path.getsize(out)
    if got > limit: raise SystemExit("upload copy of %s is still %d MB after transcoding at %d kbps" % (os.path.basename(path), got // 1048576, kbps))
    print("publish: %s is %d MB, over the %d MB upload limit; uploading a %d MB copy at %d kbps (the Drive file is untouched)" % (os.path.basename(path), size // 1048576, limit // 1048576, got // 1048576, kbps))
    return out


def is_png(path):
    try:
        with open(path, "rb") as fh: return fh.read(8) == b"\x89PNG\r\n\x1a\n"
    except OSError:
        return False


def media_for(day, entry, kinds):
    files = episode_files(day); media = entry.setdefault("media", {})
    for k in kinds:
        if media.get(k): continue
        local = fetch_readable(day, k)
        if not os.path.exists(local):
            if k in ("thumb", "podcast"): continue
            raise SystemExit("episode %d: %s is not in the edited folder (%s)" % (day, k, files[k]))
        if k == "thumb" and not is_png(local):
            # 16 Sep 2026: the Drive folder handed back its sign-in page for 2057's and 2058's thumbnails; it was uploaded
            # and became the blog's header image. A thumbnail is uploaded only when the bytes are really a PNG.
            print("episode %d: thumbnail at %s is not a PNG; not uploaded" % (day, local), file=sys.stderr); continue
        src = fit_for_upload(local)
        media[k] = upload_media(src)
        if src != local and os.path.exists(src): os.remove(src)
        print("episode %d: uploaded %s" % (day, k))
    return media


def bundle(day):
    return {ctype: pc.find_by_name(pc.record_name(day, ctype)) for ctype in pc.TYPES}


def clip_rendered(day, clip):
    """Did the render make this clip? Its recorded Drive link answers; the Drive folder is asked only for episodes
    rendered before links were recorded. 28 Sep 2026: 2074's and 2075's day folders were Drive placeholders a
    scheduled job could not open, os.path.exists said False for every clip, and stage 2 booked nothing (no Short,
    teasers, Learnings, blog, podcast or Facebook share) while the log said only "nothing to schedule"."""
    return bool(output_link(day, clip)) or os.path.exists(episode_files(day)[clip])


def fill_learnings(day, entry, recs, acct_map, stage, ledger, gaps, state, save):
    """A Learnings clip that exists but was never posted (1841 and 2060's rebuilds, 17 Sep 2026: an episode already
    out was "done", so a clip rebuilt afterwards never reached the socials or the YouTube Short). Stage 2 creates only
    the posts that are missing; tried at most REPLACE_ATTEMPTS times, and said each time. Called for a Published
    record as well as a publishable one (21 Sep 2026). Returns True when it scheduled."""
    s_now = section_status(entry)
    lf_missing = bool(output_link(day, "lfmd", ledger)) and "missing" in (s_now["Learnings clips"], s_now["YouTube Short"]) \
        and bool((((recs or {}).get("Learnings From My Diary") or {}).get("fields") or {}).get("TikTok Copy"))    # no copy, no attempt spent
    # the teasers too (24 Sep 2026): 2069's Short copy was never written, so its teaser posts were never made, and a
    # Published record only ever came back here for its Learnings clip
    te_missing = bool(output_link(day, "summary", ledger)) and s_now["Teaser clips"] == "missing" \
        and bool((((recs or {}).get("Short Form Video") or {}).get("fields") or {}).get("TikTok Copy"))   # no copy: nothing to post, no attempt spent
    if not (stage == "done" and entry.get("youtube_link") and (lf_missing or te_missing) and not ahead_of_order(day, gaps, state)
            and int(entry.get("fill_attempts") or 0) < REPLACE_ATTEMPTS):
        return False
    entry["fill_attempts"] = int(entry.get("fill_attempts") or 0) + 1; save()
    n_fill = schedule_stage(day, entry, recs, acct_map, 2, False, index=0, save=save)
    print("episode %d: missing %s posts scheduled (%d), attempt %d" % (day, " and ".join(x for x, y in (("Learnings", lf_missing), ("teaser", te_missing)) if y), n_fill or 0, entry["fill_attempts"]))
    return True


def approved_days():
    st = approval.load_state()
    return sorted(int(d) for d, e in st.items() if e.get("verdict") == "approved")


def create_post(body, brand="Runpreneur"):
    _, loc, _ = _cfg(brand)
    r = ghl("POST", "/social-media-posting/%s/posts" % loc, body, brand=brand)
    post = (r.get("results") or r).get("post") or r
    return post.get("_id") or post.get("id")


def now_utc():
    return dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def definitely_not_created(ex):
    """True only when the platform answered with a refusal (HTTP 4xx): then nothing exists and the post may be
    tried again. A timeout, a dropped connection or a 5xx may have created it, so those are NEVER retried."""
    return isinstance(ex, SystemExit) and bool(re.search(r"-> 4\d\d:", str(ex)))


def schedule_stage(day, entry, recs, acct_map, stage, dry_run=False, index=0, save=None):
    """Posts one stage for one episode, AT MOST ONCE per channel (Kevin, 13 Sep 2026: 2195 went out four times).
    Each post is written to the state as 'creating' and saved BEFORE the call that creates it, then saved again
    with its id. A run that dies half way leaves 'creating' behind, and the next run never posts that channel
    again: it adopts the video it can find, or reports the post as unconfirmed for a human to check."""
    save = save or (lambda: None)
    _, _, user = _cfg()
    full = recs["Long Form Video"]; ff = full["fields"]
    day_london = dt.datetime.now(LONDON).date()
    todo = []; rendered = {}
    for key_name, cfg in CHANNELS.items():
        platform = cfg.get("platform", key_name)
        if cfg["stage"] != stage or platform not in acct_map: continue
        for spec in cfg["posts"]:
            if spec["clip"] != "full":
                if spec["clip"] not in rendered: rendered[spec["clip"]] = clip_rendered(day, spec["clip"])
                if not rendered[spec["clip"]]:
                    continue                               # no Learnings clip this episode (no diary section): nothing to post
            rec = recs.get(spec["record"])
            copy = ((rec or {}).get("fields", {}).get(spec["field"]) or "").strip()
            if not copy:
                print("episode %d: no %s on the %s record, %s skipped" % (day, spec["field"], spec["record"], platform)); continue
            if stage == 2:
                if not entry.get("youtube_link"): raise SystemExit("episode %d: stage 2 without a YouTube link" % day)
                copy = with_youtube_link(copy, entry["youtube_link"])
            if platform == "youtube" and spec.get("yt_type") == "short":
                first, _, rest = copy.partition("\n"); title, body_text = first.strip()[:100], rest.strip()   # the Short's title is the first line
            else:
                title, body_text = youtube_parts(copy, day) if platform == "youtube" else (None, copy)
            for account in acct_map[platform]:
                key = post_key(platform, account["id"], spec["clip"])
                have = entry.get("posts", {}).get(key)
                if have:
                    if have.get("status") in ("creating", "unconfirmed"):
                        adopted = adopt_youtube(entry, key, have) if platform == "youtube" else False
                        if not adopted:
                            have["status"] = "unconfirmed"
                            print("episode %d: %s %s was being created when a run stopped; NOT posting again (check it once)" % (day, spec["clip"], platform), file=sys.stderr)
                    continue
                todo.append((platform, account, spec, body_text, title, key))
    if not todo:
        print("episode %d: nothing to schedule at stage %d" % (day, stage)); return 0
    kinds = sorted({t[2]["clip"] for t in todo}) + (["thumb"] if stage == 1 else [])
    if dry_run:
        for platform, account, spec, text, title, key in todo:
            print("  would schedule %s (%s) <- %s at %s: %s" % (platform, account["name"], spec["clip"], slot_iso(day_london, spec["slot"]), text[:90].replace("\n", " ")))
        return len(todo)
    media = media_for(day, entry, kinds)
    m = mode(); test = m == "test"
    for platform, account, spec, text, title, key in todo:
        left = placeholder_left(text) or placeholder_left(title or "")
        if left:
            print("episode %d: %s %s REFUSED, placeholder %s still in the copy" % (day, spec["clip"], platform, left)); continue
        when = when_for(platform, spec["clip"], index, youtube_at=youtube_at(entry))
        if platform == "youtube" and youtube_direct_ready():
            # Straight to the channel through Google's API (Kevin, 9 Sep 2026): full quality, English, our caption
            # file attached, no burnt-in captions on the YouTube copy, link known at once. GoHighLevel is the fallback.
            entry.setdefault("posts", {})[key] = {"status": "creating", "platform": "youtube", "clip": spec["clip"], "account": account["name"],
                                                  "title": title or "", "started": now_utc(), "route": "api", "mode": m}
            save()
            try:
                post = youtube_direct(day, spec["clip"], title, text, when, test)
            except Exception as ex:
                if adopt_youtube(entry, key, entry["posts"][key]):
                    save(); print("episode %d: the %s upload raised (%s) but the video is on the channel; adopted it" % (day, spec["clip"], str(ex)[-120:]), file=sys.stderr)
                    continue
                entry["posts"].pop(key, None); save()   # nothing is on the channel: safe to try again next run
                # Not just SystemExit (finding 20260911-daily-ops-phase-2-523): a PermissionError reading the Drive
                # file, or youtube_api's own RuntimeError, used to escape here and end the whole run, so no other
                # episode or platform was published that hour. One clip failing is one line, not a traceback.
                why = str(ex)[-200:]
                if isinstance(ex, PermissionError):
                    why = ("macOS refused this scheduled job read access to %s. The launchd python needs Full Disk "
                           "Access for the Google Drive folder (Kevin's call), or the file must be staged locally"
                           % os.path.basename(getattr(ex, "filename", None) or "the Drive file"))
                print("episode %d: direct YouTube upload of %s FAILED (%s); GoHighLevel will carry it" % (day, spec["clip"], why), file=sys.stderr)
            else:
                entry.setdefault("posts", {})[key] = post; save()
                if spec["clip"] == "full" and not entry.get("youtube_link"): entry["youtube_link"] = post["link"]; save()
                print("episode %d [%s]: %s youtube -> channel %s %s (%s)" % (day, m.upper(), spec["clip"], post["status"], when, post["link"]))
                continue
        # Test mode: YouTube still goes up (unlisted, so the link exists) but every social post is a DRAFT.
        status = "scheduled" if (not test or platform == "youtube") else "draft"
        body = build_post(platform, account, spec, text, media[spec["clip"]], media.get("thumb"), when, user, day, title,
                          status=status, privacy="unlisted" if test else "public")
        entry.setdefault("posts", {})[key] = {"status": "creating", "platform": platform, "account": account["name"], "clip": spec["clip"], "started": now_utc(), "mode": m}
        save()
        try:
            pid = create_post(body)
        except Exception as ex:
            if definitely_not_created(ex):
                entry["posts"].pop(key, None); save()
                print("episode %d: %s %s refused by the platform (%s); will try again next run" % (day, spec["clip"], platform, str(ex)[-160:]), file=sys.stderr)
            else:
                entry["posts"][key]["status"] = "unconfirmed"; entry["posts"][key]["error"] = str(ex)[-200:]; save()
                print("episode %d: %s %s may or may not have posted (%s); NOT retrying, check it once" % (day, spec["clip"], platform, str(ex)[-160:]), file=sys.stderr)
            continue
        entry["posts"][key] = {"id": pid, "platform": platform, "account": account["name"], "clip": spec["clip"], "scheduled": when if status == "scheduled" else None,
                               "status": status, "mode": m}
        save()
        print("episode %d [%s]: %s %s -> %s %s %s (post %s)" % (day, m.upper(), spec["clip"], platform, account["name"], status, when if status == "scheduled" else "", pid))
    status = STATUS_YT if stage == 1 else STATUS_SOCIALS
    what = ("full episode to YouTube%s" % (" (UNLISTED, test mode)" if test else "")) if stage == 1 else ("Summary and Learnings clips to the socials%s" % (" as DRAFTS (test mode)" if test else ""))
    fields = {"Record Status": status}
    if stage == 1:
        yt_title = youtube_parts(ff.get("YouTube Copy"), day)[0]
        fields["Video Title"] = yt_title; fields["Target Publish Date"] = day_london.isoformat()
    fields["Notes"] = approval.append_note(full, "%s: %s." % (dt.date.today().isoformat(), what))
    try: watch._airtable("PATCH", watch.API + "/" + full["id"], {"fields": fields})
    except Exception as ex: print("episode %d: record note not written (%s); the posts are saved" % (day, str(ex)[-120:]), file=sys.stderr)
    return len(todo)


def adopt_youtube(entry, key, have):
    """A YouTube post left as 'creating': if the channel already holds a video with that title, record it and
    return True, so the retry never uploads a second copy."""
    try:
        import youtube_api
        broken = {b.get("id") for b in entry.get("broken_uploads", [])}
        ups = [u for u in youtube_api.recent_uploads() if u["id"] not in broken]   # never re-adopt a video already judged broken
        vid = youtube_api.find_upload(have.get("title") or "", ups)
    except Exception as ex:
        print("youtube: could not read the channel to check for a half-finished upload (%s)" % str(ex)[-120:], file=sys.stderr)
        return False
    if not vid: return False
    entry["posts"][key] = dict(have, id=vid, link="https://youtu.be/" + vid, status="scheduled", adopted=now_utc())
    if have.get("clip") == "full" and not entry.get("youtube_link"): entry["youtube_link"] = "https://youtu.be/" + vid
    return True


SPOTIFY_MAX_ATTEMPTS = 3

# A RETRY HELD ON AN UNREADABLE LIST IS NEVER SILENT FOR LONG (finding 20261119-agent-dispatch-1380, task
# recIOxibSoKTGQA0I). A retry the list could not vouch for is held, not tried, so it never adds to upload_attempts and
# the SPOTIFY_MAX_ATTEMPTS hold above never fires: while Spotify stays signed out or blank, the episode stays off
# Spotify and nothing says so (Kevin's no-silent-parking rule, 14 Oct 2026). The first hold stamps held_since; a hold
# still standing SPOTIFY_HOLD_CARD_HOURS later gets a task, and the task's id is kept as held_card. held_card counts
# only while that task is OPEN: closed with the episode still held, it goes on the open hold task or a new one. A list
# that reads again clears held_since and held_card (a later hold starts its own clock and gets its own task).
#
# ONE task for every held episode (review of PR 1076, S2): one Spotify sign-out holds every episode at once, so before
# raising, the publisher looks for an OPEN task under SPOTIFY_HOLD_CARD_NAME (any episode). One open: this episode is
# added to that task's record in SPOTIFY_HOLDS and nothing new is raised. None open: one task naming every held episode.
#
# It is a TASK (Status Today), NOT an approval card: nothing waits on Kevin's yes. Its owner is the Operations Manager
# (--owner task-manager), not the Social Media Manager whose work it is about (review of PR 1076, S5), because the
# Social Media Manager runs on its own schedule and is never handed work (agent-dispatch.py:475-478 dispatch False;
# holder_problem, agent-dispatch.py:536, "runs on its own schedule and is never handed work"), so the gate would leave
# it unplaced (create-agent-task.py settle_owner, line 2769, skips any own-go-signal team), and BINDING RULES "LANE
# FIRST" gives stuck tasks to the Operations Manager.
SPOTIFY_HOLD_CARD_HOURS = 48
SPOTIFY_HOLD_CARD_NAME = "CONTENT: Runpreneur Spotify podcasts held (the Spotify episodes list could not be read)"
SPOTIFY_HOLD_OWNER = "task-manager"
SPOTIFY_HOLDS = os.path.join(os.path.dirname(STATE), "spotify_hold_cards.json")
SPOTIFY_HELD_ERROR = "retry held: the Spotify episodes list could not be read"


def _parse_utc(stamp):
    try: t = dt.datetime.fromisoformat(str(stamp).replace("Z", "+00:00"))
    except (TypeError, ValueError): return None
    return t if t.tzinfo else t.replace(tzinfo=dt.timezone.utc)


def load_spotify_holds(path=None):
    try: d = json.load(open(path or SPOTIFY_HOLDS))
    except FileNotFoundError: return {}
    return d if isinstance(d, dict) else {}


def save_spotify_holds(holds, path=None):
    """Written to a temp file and renamed over the real one, so a reader never sees it half written."""
    path = path or SPOTIFY_HOLDS
    tmp = path + ".tmp"
    with open(tmp, "w") as fh: json.dump(holds, fh, indent=1, sort_keys=True)
    os.replace(tmp, path)


def open_spotify_hold_task():
    """The OPEN task under SPOTIFY_HOLD_CARD_NAME, or None (approval.open_task_named: control and records check)."""
    return approval.open_task_named(SPOTIFY_HOLD_CARD_NAME, "spotify hold card")


# A read of the open hold task that keeps failing must not only log every hour (review of PR 1076, S3). Consecutive
# failures are counted in SPOTIFY_HOLDS under this key; the SPOTIFY_HOLD_READ_ALARM-th in a row is flagged through the
# channel this script already uses for a failure that stands (an ERROR line, once, as the card-close refusal does in
# close_cards), and a good read resets the count.
SPOTIFY_HOLD_READS = "_open_task_reads"
SPOTIFY_HOLD_READ_ALARM = 6
SPOTIFY_HOLD_LAST_RAISE = "_last_raise"
SPOTIFY_HOLD_RERAISE_HOURS = 24


def read_open_hold_task(open_task=None, holds_path=None):
    """open_task() with the consecutive-failure count kept in SPOTIFY_HOLDS. Re-raises a failed read."""
    holds = load_spotify_holds(holds_path)
    seen = holds.get(SPOTIFY_HOLD_READS) if isinstance(holds.get(SPOTIFY_HOLD_READS), dict) else {}
    try:
        tid = (open_task or open_spotify_hold_task)()
    except (Exception, SystemExit) as ex:
        n = int(seen.get("failed") or 0) + 1
        holds[SPOTIFY_HOLD_READS] = {"failed": n, "since": seen.get("since") or now_utc(), "last": str(ex)[-200:]}
        save_spotify_holds(holds, holds_path)
        if n == SPOTIFY_HOLD_READ_ALARM:
            print("ERROR: the Spotify hold task could not be read %d hourly runs in a row since %s, so no held episode can "
                  "get its task: %s" % (n, holds[SPOTIFY_HOLD_READS]["since"], str(ex)[-200:]))
        raise
    if seen:
        holds.pop(SPOTIFY_HOLD_READS, None); save_spotify_holds(holds, holds_path)
    return tid


def held_episodes(state=None):
    """Every episode whose Spotify retry is held on an unreadable list now, from publishing.json."""
    state = load_state() if state is None else state
    return sorted(int(d) for d, v in state.items() if str(d).isdigit() and isinstance(v, dict)
                  and (v.get("podcast") or {}).get("status") == "failed" and (v.get("podcast") or {}).get("error") == SPOTIFY_HELD_ERROR)


def spotify_hold_card_text(days, since, why, earlier=None):
    names = ", ".join("Episode %d" % d for d in days)
    return ("The Spotify podcast of Runpreneur %s may not have gone out. Every hourly publish run since %s has held it, "
            "because the Spotify episodes list could not be read (%s), so the publisher could not prove the episode is not "
            "already there, and a blind upload makes a duplicate. The likely cause is the robot's Spotify sign-in: a "
            "signed-out session shows a blank or sign-in page instead of the list. An unreadable list also happens while "
            "signed in, when the search results run over one page, so check the list before signing in again. Once the "
            "list reads, the next hourly run uploads each one, or records it if it is already on Spotify. More episodes may "
            "follow: while this task is open, each one is added to its record (publishing data, spotify_hold_cards.json) "
            "and no second task is raised. %sThis is a task, not an approval: nothing waits on a yes."
            % (names, since, why or "no reason recorded",
               ("An earlier task for this, %s, was closed while the episodes were still held, so this one replaces it. " % earlier) if earlier else ""))


def raise_spotify_hold_card(days, since, why, earlier=None):
    """ONE task through the sanctioned gate (create-agent-task.py, as approval.raise_card uses it), owned by the
    Operations Manager. Returns its task id; raises SystemExit when the gate refuses."""
    today = dt.date.today().isoformat()
    fields = {approval.TF["name"]: SPOTIFY_HOLD_CARD_NAME, approval.TF["desc"]: spotify_hold_card_text(days, since, why, earlier),
              approval.TF["status"]: "Today", approval.TF["priority"]: "Medium", approval.TF["due"]: today,
              approval.TF["business"]: [approval.BUSINESS_PERSONAL],
              approval.TF["notes"]: "Raised by the Content Engine publisher %s (finding 20261119-agent-dispatch-1380). Created with --force: "
                                    "the open-task check above it is the duplicate guard, and later held episodes are added to "
                                    "this task's record, not raised again." % today}
    r = subprocess.run([sys.executable, approval.GATE, "create", "--force", "--owner", SPOTIFY_HOLD_OWNER, "--fields-json", json.dumps(fields)],
                       capture_output=True, text=True)
    if r.returncode != 0: raise SystemExit("spotify hold card: task gate failed: " + (r.stderr or r.stdout)[-400:])
    return json.loads(r.stdout.strip().splitlines()[-1])["taskId"]


def spotify_hold_check(day, pod, now=None, raise_card=None, open_task=None, held=None, holds_path=None):
    """Called on every held retry. Stamps held_since on the first. Past SPOTIFY_HOLD_CARD_HOURS: joins the OPEN hold task
    when there is one (returns None, nothing raised), else raises one naming every held episode and returns its id."""
    now = now or dt.datetime.now(dt.timezone.utc)
    since = _parse_utc(pod.get("held_since"))
    if since is None:
        pod["held_since"] = now.strftime("%Y-%m-%dT%H:%M:%SZ"); return None     # first hold, or an unreadable stamp: the clock starts now
    if now - since < dt.timedelta(hours=SPOTIFY_HOLD_CARD_HOURS): return None
    # held_card is live only while THAT task is open (review of PR 1076, MUST FIX): a task closed while the list is still
    # unreadable left the episode with no task for ever. Judged by the same open-task read, every held hour.
    tid = read_open_hold_task(open_task, holds_path)
    if tid and pod.get("held_card") == tid: return None
    holds = load_spotify_holds(holds_path)
    if tid:
        rec = holds.setdefault(tid, {"days": [], "raised": None})
        if day not in rec["days"]: rec["days"] = sorted(rec["days"] + [day])
        save_spotify_holds(holds, holds_path)
        pod["held_card"] = tid
        return None
    # A task closed while the episode is still held (review of PR 1076): the next one names it, and after a close a new
    # one is raised at most once in SPOTIFY_HOLD_RERAISE_HOURS, so a task closed every hour does not mint one an hour.
    # Inside that window the episode stays on the closed task's record and nothing is raised.
    earlier = pod.get("held_card")
    last = _parse_utc(holds.get(SPOTIFY_HOLD_LAST_RAISE))
    if earlier and last and now - last < dt.timedelta(hours=SPOTIFY_HOLD_RERAISE_HOURS):
        rec = holds.setdefault(earlier, {"days": [], "raised": None})
        if day not in rec["days"]: rec["days"] = sorted(rec["days"] + [day])
        save_spotify_holds(holds, holds_path)
        return None
    days = sorted(set((held if held is not None else held_episodes()) + [day]))
    if earlier: tid = (raise_card or raise_spotify_hold_card)(days, pod["held_since"], pod.get("held_why"), earlier=earlier)
    else: tid = (raise_card or raise_spotify_hold_card)(days, pod["held_since"], pod.get("held_why"))
    if not tid: return None
    holds[SPOTIFY_HOLD_LAST_RAISE] = now.strftime("%Y-%m-%dT%H:%M:%SZ")
    holds[tid] = {"days": days, "raised": now.strftime("%Y-%m-%dT%H:%M:%SZ"), "replaces": earlier}
    save_spotify_holds(holds, holds_path)
    pod["held_card"] = tid
    return tid


def finish_extras(day, entry, recs, test, save):
    """The blog article, the podcast audio and Spotify, once each, after the socials. Each has its own status and is
    marked BEFORE the call that publishes it, so a run that dies never repeats it (13 Sep 2026: 2195's blog went out
    four times), and a failure in one is recorded and retried next hour without touching anything else."""
    full = recs["Long Form Video"]; ff = full["fields"]; m = mode(); done = []
    if not entry.get("youtube_link"): return done
    b = entry.setdefault("blog", {})
    if not (b.get("url") or b.get("id")) and b.get("status") not in ("creating", "unconfirmed"):
        b.update({"status": "creating", "started": now_utc()}); save()
        try:
            import blog
            media = media_for(day, entry, ["thumb"])
            pid, url = blog.publish_blog(day, full, entry, media.get("thumb"), entry["youtube_link"], test)
            entry["blog"].update({"status": "DRAFT" if test else "PUBLISHED"}); save()
            done.append("blog article %s" % url)
            print("episode %d [%s]: blog %s -> %s" % (day, m.upper(), "draft" if test else "published", url))
            try: watch._airtable("PATCH", watch.API + "/" + full["id"], {"fields": {"Blog Link": url}})
            except Exception as ex: print("episode %d: Blog Link not written (%s)" % (day, str(ex)[-100:]), file=sys.stderr)
        except Exception as ex:
            if definitely_not_created(ex) or "has no Blog Copy" in str(ex) or "REFUSED" in str(ex):
                entry["blog"] = {"status": "failed", "error": str(ex)[-200:]}
            else:
                entry["blog"].update({"status": "unconfirmed", "error": str(ex)[-200:]})
            save(); print("episode %d: blog not published (%s)" % (day, str(ex)[-160:]), file=sys.stderr)
    elif b.get("status") == "failed":
        entry["blog"] = {}; save()                    # a refused article is tried again next hour
    try:
        import blog
        if blog.ensure_reading_time(entry): print("episode %d: blog reading time set (%s min)" % (day, entry["blog"]["read_time"]))
        save()
    except (Exception, SystemExit) as ex:
        print("episode %d: blog reading time not set yet (%s); tried next run" % (day, str(ex)[-120:]), file=sys.stderr)
    try:
        media = media_for(day, entry, ["podcast"])
        if media.get("podcast"): entry.setdefault("podcast", {})["audio_url"] = media["podcast"]; save()
    except (Exception, SystemExit) as ex:
        # upload_media raises SystemExit, which `except Exception` never catches: on 15 Sep 2026 1841's mp3 upload
        # killed the whole hourly run before 2057 could be reached. The mp3 is not what Spotify gets (PODCAST_FORMAT
        # is video), so a failed upload is noted on the entry and the run carries on.
        entry.setdefault("podcast", {})["audio_error"] = "%s (%s)" % (str(ex)[-160:], now_utc()); save()
        print("episode %d: podcast audio not uploaded (%s)" % (day, str(ex)[-120:]), file=sys.stderr)
    pod = entry.setdefault("podcast", {})
    if pod.get("status") == "failed" and int(pod.get("upload_attempts") or 0) >= SPOTIFY_MAX_ATTEMPTS:
        # 23-24 Sep 2026: 2070 failed hourly for a day and every attempt left an "Untitled" draft on Spotify. A person looks
        # after three; to try again set status to "failed" AND upload_attempts to 0 (the note says so).
        pod.update({"status": "held", "note": "held after %d failed uploads (each leaves an Untitled draft on Spotify): %s. To retry: status failed and upload_attempts 0"
                    % (SPOTIFY_MAX_ATTEMPTS, pod.get("error", ""))}); save()
        print("episode %d: podcast HELD after %d failed Spotify uploads; a person looks before the next" % (day, SPOTIFY_MAX_ATTEMPTS), file=sys.stderr)
    if pod.get("status") in (None, "", "failed"):
        try:
            import spotify
            files = episode_files(day)
            upload = fetch_readable(day, "podcast") if spotify.PODCAST_FORMAT == "audio" else fetch_readable(day, "full")
            if not os.path.exists(upload): upload = full_from_drive(day) or upload
            thumb_local = fetch_readable(day, "thumb")
            if os.path.exists(upload) and not is_png(thumb_local):
                # every episode on Spotify carries its thumbnail (Kevin, 17 Sep 2026): no PNG, no upload; tried next run
                print("episode %d: podcast held, the thumbnail is not a readable PNG yet" % day, file=sys.stderr)
                return done
            if os.path.exists(upload):
                tried_before = os.path.exists(os.path.join(os.path.dirname(STATE), "spotify_plan_%d.json" % day))
                plan_path, ptitle = spotify.write_plan(day, upload, ff.get("Podcast Copy"), entry["youtube_link"], test, os.path.dirname(STATE), thumb=thumb_local)
                if tried_before and not test:
                    # an earlier attempt left its plan (2056 crashed mid-run on 11 Sep 2026 and its state was rebuilt
                    # without the podcast): look at Spotify before uploading, so a retry never publishes a second copy
                    seen, why = spotify.verify_published(ptitle, tries=1)
                    if seen in ("published", "processing"):
                        for k in ("held_since", "held_card", "held_why"): pod.pop(k, None)   # the hold is over
                        pod.update({"plan": plan_path, "title": ptitle, "status": seen, "note": "found on Spotify before a retry",
                                    "started": now_utc()}); save()   # starts the three days the sync asks for its link (review, 21 Sep 2026)
                        print("episode %d: already on Spotify (%s); not uploaded again" % (day, seen)); return done
                    if "not readable" in str(why):
                        # an unreadable list (signed out, blank page) is not proof of absence: wait for the next hour
                        pod.update({"status": "failed", "error": SPOTIFY_HELD_ERROR, "title": ptitle, "held_why": str(why)[-200:]}); save()
                        print("episode %d: Spotify list unreadable, podcast retry held until next run" % day, file=sys.stderr)
                        try:
                            tid = spotify_hold_check(day, pod); save()
                            if tid: print("ERROR: episode %d: Spotify podcast held %d hours on an unreadable episodes list; task %s raised"
                                          % (day, SPOTIFY_HOLD_CARD_HOURS, tid))
                            elif pod.get("held_card"): print("episode %d: Spotify podcast held; added to the open hold task %s" % (day, pod["held_card"]))
                        except (Exception, SystemExit) as ex:
                            # no card this hour: held_card stays unset, so the next held hour tries again
                            print("episode %d: Spotify hold card not raised (%s); tried next run" % (day, str(ex)[-160:]), file=sys.stderr)
                        return done
                    # the list read: the hold is over, the upload goes ahead. held_card goes too, so a later hold (a failed
                    # upload, then the list unreadable again) gets a task of its own (review of PR 1076, MUST FIX)
                    for k in ("held_since", "held_card", "held_why"): pod.pop(k, None)
                pod.update({"plan": plan_path, "title": ptitle, "status": "uploading", "started": now_utc(),
                            "upload_attempts": int(pod.get("upload_attempts") or 0) + (0 if test else 1)}); save()
                done.append(run_spotify(day, card_task(day, full), plan_path, ptitle, test, pod)); save()
        except (Exception, SystemExit) as ex:
            pod.update({"status": "failed", "error": str(ex)[-200:]}); save()
            print("episode %d: Spotify step failed (%s); retried next run" % (day, str(ex)[-160:]), file=sys.stderr)
    elif pod.get("status") == "uploading":
        # a run died during the upload: look before trying again, so a published episode is never uploaded twice
        try:
            import spotify
            status, _ = spotify.verify_published(pod.get("title") or "", tries=1)
            pod["status"] = status if status in ("published", "processing") else "failed"; save()
        except (Exception, SystemExit) as ex:
            print("episode %d: could not check Spotify after a stopped upload (%s)" % (day, str(ex)[-120:]), file=sys.stderr)
    return done


# Resolved from watch.CE_DIR, so CONTENT_ENGINE_DIR moves it with every other state file
# (finding 20261203-phase-3-1559, round 2). Bound at import from the live folder, a test that
# redirected the state still wrote the real one.
PUBLISH_CACHE = os.path.join(watch.CE_DIR, "publish-cache")


def readable(path, timeout=30):
    """The file really reads here, not merely listed. The Drive mount lists an upload minutes to hours before it can
    deliver the bytes, and a launchd job can be refused the folder outright (finding 20260911-daily-ops-phase-2-523)."""
    if not path or not os.path.exists(path) or os.path.getsize(path) == 0: return False
    try:
        r = subprocess.run(["head", "-c", "65536", path], capture_output=True, timeout=timeout)
        return r.returncode == 0 and len(r.stdout) > 0
    except (subprocess.TimeoutExpired, OSError):
        return False


def output_entry(day, kind, ledger=None):
    """The ledger entry whose render made this episode's `kind` output, or None."""
    ledger = ledger if ledger is not None else watch.load_ledger()
    role = "teaser" if kind == "summary" else "episode"
    for v in ledger.values():
        if v.get("episode") == day and v.get("role") == role and (v.get("outputs") or {}).get(kind):
            return v
    return None


def output_link(day, kind, ledger=None):
    v = output_entry(day, kind, ledger)
    return v["outputs"][kind] if v else None


def fetch_readable(day, kind, ledger=None, download=None):
    """A local path to this episode's `kind` output. When the render recorded a Drive link, the file is fetched ONCE by
    the Drive API and that copy is used: the Drive FOLDER is never read by a scheduled job for these files. 16-17 Sep
    2026: the podcast copy, the thumbnail and the output gate all failed through the folder, and a quick read test is
    not enough (2057's full read its first 64 KB and then failed to copy, hourly, all day). Episodes rendered before
    the render recorded links still use the folder."""
    path = episode_files(day)[kind]
    m = re.search(r"/d/([\w-]+)", output_link(day, kind, ledger) or "")   # output_link stays the way in: selftests stub it
    if not m: return path
    if ledger is None: ledger = watch.load_ledger()                        # one read, so the id and the stamp agree
    ent = output_entry(day, kind, ledger) or {}
    m = re.search(r"/d/([\w-]+)", (ent.get("outputs") or {}).get(kind) or "") or m
    dest = os.path.join(PUBLISH_CACHE, str(day), os.path.basename(path))
    # THE COPY IS KEYED ON THE RENDER THAT MADE IT, NOT THE NAME (findings 20261003-agent-dispatch-735 and -737). A
    # re-render uploads a NEW Drive file and records its new link, but the copy kept the same name, so it was never
    # fetched again: on 3 Oct 2026 episode 2081 published the 179 s Learnings clip Kevin had sent back instead of the
    # 128 s re-cut. The key is the Drive file id plus the render's stamp (a render that fell back to the mounted folder
    # may keep the id; a Learnings-only redo stamps lfmd_redone and refreshes only the Learnings files). The key of the
    # copy sits beside it, and of a half copy beside that; a copy with no key on record is fetched again once.
    fid = m.group(1)
    made = max(ent.get("rendered") or "", ent.get("lfmd_redone") or "") if kind.startswith("lfmd") else (ent.get("rendered") or "")
    key, src, part = (fid + " " + made).strip(), dest + ".driveid", dest + ".part"
    def _read(p):
        try:
            with open(p) as fh: return fh.read().strip()
        except OSError:
            return None
    def _write(p, text):
        with open(p + ".tmp", "w") as fh: fh.write(text)
        os.replace(p + ".tmp", p)
    had = _read(src)
    if not (os.path.exists(dest) and os.path.getsize(dest) > 0 and had == key):
        os.makedirs(os.path.dirname(dest), exist_ok=True)
        if download is None:
            import drive_api; download = drive_api.download
        if os.path.exists(part) and _read(part + ".driveid") != key:
            os.remove(part)                               # a half copy of another render must never be resumed into this one
        _write(part + ".driveid", key)                    # an interrupted fetch of THIS render resumes next time
        download(fid, part)
        os.replace(part, dest)                            # only a whole file gets the real name
        os.replace(part + ".driveid", src)
        print("episode %d: %s fetched from Drive (%.0f MB)%s" % (day, kind, os.path.getsize(dest) / 1e6,
              "; replaces the copy of an earlier render" if had and had != key else ""))
    return dest


def full_from_drive(day, work=None):
    """The full episode fetched from Drive by the API when the mounted folder does not show it (1841, 15 Sep 2026:
    the render uploaded it on 10 Sep, the mount listed Ericamae's files only, so the podcast never went out).
    Returns the local path, or None when the ledger holds no Drive link for the day."""
    import drive_api
    link = next((v["outputs"]["full"] for v in watch.load_ledger().values()
                 if v.get("episode") == day and v.get("role") == "episode" and (v.get("outputs") or {}).get("full")), None)
    m = re.search(r"/d/([\w-]+)", link or "")
    if not m: return None
    dest = os.path.join(work or watch.WORK, "Episode_%d_Full_Episode_drive.mp4" % day)   # its own name: a redo render writes the plain one
    if not os.path.exists(dest):
        os.makedirs(os.path.dirname(dest), exist_ok=True)
        drive_api.download(m.group(1), dest + ".part")            # resumes a stopped copy; only a whole file gets the real name
        os.replace(dest + ".part", dest)
        print("episode %d: full episode fetched from Drive for the podcast (%.0f MB)" % (day, os.path.getsize(dest) / 1e6))
    return dest


def youtube_direct_ready():
    """The API route exists once Kevin's consent token and the app's client file are on disk (10 Sep 2026)."""
    import youtube_api
    return os.path.exists(youtube_api.TOKEN_FILE) and os.path.exists(youtube_api.CLIENT_FILE)


def youtube_direct(day, clip, title, text, when, test):
    """Upload the clean render (no burnt-in captions) with its caption file and the thumbnail. Live: private now,
    public at the slot (YouTube's own scheduler). Test: unlisted at once. Returns the post record for the state."""
    import youtube_api
    path = fetch_readable(day, clip + "_yt")
    if not os.path.exists(path): path = fetch_readable(day, clip)
    srt = fetch_readable(day, clip + "_srt"); srt = srt if os.path.exists(srt) else None
    thumb = fetch_readable(day, "thumb") if clip == "full" else None
    thumb = thumb if thumb and os.path.exists(thumb) else None
    vid = youtube_api.upload(path, title or ("Diary of a Runpreneur, Day %d" % day), text, privacy="unlisted" if test else "private",
                             publish_at=None if test else when, thumbnail=None, srt=None)
    link = "https://youtu.be/" + vid
    # After the video exists, a failed thumbnail or caption call must never lose it (it used to raise out of upload()
    # with the video on the channel and no id recorded). Each is recorded, and sync retries a missing thumbnail.
    extras = {"thumb": False, "captions": False}
    if thumb:
        try: youtube_api.set_thumbnail(vid, thumb); extras["thumb"] = True
        except Exception as ex: extras["thumb_error"] = str(ex)[-200:]; print("episode %d: thumbnail not set on %s (%s); retried by sync" % (day, vid, str(ex)[-120:]), file=sys.stderr)
    if srt:
        try: youtube_api.add_captions(vid, srt); extras["captions"] = True
        except Exception as ex: extras["captions_error"] = str(ex)[-200:]; print("episode %d: captions not added on %s (%s)" % (day, vid, str(ex)[-120:]), file=sys.stderr)
    return dict({"id": vid, "platform": "youtube", "route": "api", "account": "Runpreneur", "clip": clip, "scheduled": None if test else when,
                 "status": "published" if test else "scheduled", "link": link, "mode": mode(), "file": os.path.basename(path)}, **extras)


def card_task(day, full):
    """The APPROVAL CARD's task id for this episode, which is what the browser lane checks before it presses
    Publish. Until 14 Sep 2026 this passed the Content Machine record id instead, so agent-dispatch read no
    Approval Outcome on it and every automatic Spotify publish was refused ("task ... is not approved"):
    2054 went out by hand, 2195, 2194 and 2196 all failed the same way while their cards sat Approved."""
    e = approval.load_state().get(str(day)) or {}
    tid = e.get("task")
    if not tid:
        print("episode %d: no approval card on record, so Spotify cannot prove Kevin's yes; using the episode record and expecting a refusal" % day, file=sys.stderr)
        return full["id"]
    return tid


def run_spotify(day, task_id, plan_path, title, test, pod):
    """Runs the Spotify plan through the browser lane right after the socials (9 Sep 2026, first automatic
    episode was 2054 by hand). Live: `commit`, which re-reads the approval itself, presses Publish and
    then checks the episodes list; a video shows as Draft for a few minutes while Spotify processes it,
    so 'processing' is recorded and the public link is filled in by sync. Test: `prepare` stops at Review."""
    import spotify
    shot = os.path.join(os.path.dirname(STATE), "spotify_%d_%s.png" % (day, "review" if test else "published"))
    try:
        spotify.run_plan(plan_path, task_id, test, shot)
    except Exception as ex:          # not just SystemExit: a missing node or a timeout ended whole runs (10 Sep 2026)
        pod["status"] = "failed"; pod["error"] = str(ex)[-300:]
        print("episode %d: Spotify upload FAILED: %s" % (day, str(ex)[-300:]), file=sys.stderr)
        return "Spotify upload FAILED (%s)" % str(ex)[-120:]
    pod["shot"] = shot
    if test:
        pod["status"] = "reviewed"; return "Spotify episode filled to the Review step (test mode, not published)"
    status, snippet = spotify.verify_published(title)
    if status == "missing":
        # Publish was pressed and its proof appeared (run_plan returns only then), so 'missing' here is Spotify lagging, not
        # absence: 2070 went live at 20:20 on 24 Sep 2026 and was recorded "missing", so nothing asked for its link again.
        # (The check read the plain list's first page until 19 Nov 2026; it reads the title search now.) Processing: sync
        # reads the public page for the link, as for any new episode.
        status, snippet = "processing", "not found by the title search after a confirmed Publish (%s)" % snippet
    pod["status"] = status; pod["list_snippet"] = snippet
    link = spotify.public_link(title) if status == "published" else ""
    if link: pod["link"] = link
    print("episode %d: Spotify %s%s" % (day, status, (" " + link) if link else ""))
    return "Spotify episode %s%s" % ("published" if status == "published" else "uploaded and processing", (" " + link) if link else "")


MONETISE_RECHECK_HOURS = 6
GHL_SLOT_GRACE_MIN = 60   # a GHL post still 'scheduled' this long after its slot, with no failure, went out
# THE STUDIO SWEEP IS BOUNDED (18 Nov 2026). Every published YouTube video not yet earning was re-read in Studio every
# six hours, ALL of them in one sync, one robot-browser visit each. Studio has not answered a read since 16 Oct 2026, so
# each visit waits its full 60 s for the earn heading: 121 videos at about 71 s held the daytime publisher, and with it
# the whole job queue, for 2 to 2.6 hours four times a day, and the 07:30 rent check gave up behind it on 18 Nov. The
# list grows by two videos an episode. So one sync visits at most MONETISE_PER_RUN posts, never-read first, then the
# longest since its last read, and stops after MONETISE_UNREADABLE_STOP unreadable pages in a row. The rest wait for a
# later run, in turn; none is dropped (the morning report lists every video not On).
MONETISE_PER_RUN = 6
MONETISE_UNREADABLE_STOP = 3
# Signed out, every page is: one visit says so and the sweep stops (16 Oct to 18 Nov 2026, the robot's Google sign-in had
# lapsed and three 71 s visits a run found it again). The sign-in is the one thing that fixes it, so the line names it.
STUDIO_SIGNED_OUT = "Studio is signed out. SIGN-IN NEEDED: studio.youtube.com (https://studio.youtube.com/), with the Robot sign-in app"
_studio = None    # this sync's Studio visits: set by sync() from studio_plan(); no plan means no visit


def budget_left(now=None):
    """Seconds left before the daytime publisher's deadline, or None when the run has none.

    content-engine-publish.sh sets CE_PUBLISH_DEADLINE (epoch seconds) 30 minutes after it starts, because the job holds
    the whole job queue while it runs. Past it no new piece of work starts: a Studio visit, a Facebook share, the next
    episode. The piece in hand finishes. The night job and a hand run set none. An unreadable value counts as none:
    the queue's own ceiling (maxRuntimeMinutes in job-schedule.json) still stops the run."""
    raw = os.environ.get("CE_PUBLISH_DEADLINE")
    if not raw: return None
    try: return float(raw) - (time.time() if now is None else now)
    except ValueError: return None


def out_of_time(now=None):
    left = budget_left(now)
    return left is not None and left <= 0


def youtube_posts(entry):
    """The episode's published YouTube uploads that earn: the long episode and the Short."""
    return [(k, p) for k, p in (entry.get("posts") or {}).items()
            if k.startswith("youtube|") and p.get("clip") in ("full", "lfmd") and p.get("status") == "published"]


def studio_wants(p):
    """The Studio visit this post needs now: "switch" until the master switch reads On, then "midroll" for the long
    episode until its mid-roll is settled, else None. One rule for studio_plan and monetise_long_video, so a post the
    plan never counts can never be the one the sweep waits for."""
    if p.get("monetisation") not in MONETISED:
        return "switch" if _recheck_due(p.get("monetisation_checked")) else None
    if p.get("clip") == "full" and p.get("midroll") not in MIDROLL_SETTLED and _recheck_due(p.get("midroll_checked")):
        return "midroll"
    return None


def studio_plan(state, limit=MONETISE_PER_RUN):
    """The posts this sync may visit in Studio: at most `limit`, never-read first, then the longest since read."""
    due = []
    for day, entry in state.items():
        if not str(day).isdecimal() or not isinstance(entry, dict): continue
        for key, p in youtube_posts(entry):
            want = studio_wants(p)
            if not want or not youtube_ads.video_id(entry, p): continue
            due.append((p.get("monetisation_checked" if want == "switch" else "midroll_checked") or "", int(day), str(day), key))
    due.sort()
    rank = {}
    for _, _n, d, _k in due[:limit]: rank.setdefault(d, len(rank))
    return {"allowed": {(d, k) for _, _n, d, k in due[:limit]}, "rank": rank, "due": len(due), "visits": 0,
            "visited": set(), "unreadable": 0, "stopped": None}


def studio_refusal(day, key, now=None):
    """Why this Studio visit may not happen in this sync, or None when it may."""
    run = _studio
    if run is None: return "no Studio plan for this run"
    if run["stopped"]: return run["stopped"]
    if out_of_time(now): run["stopped"] = "the run's time budget is used"; return run["stopped"]
    if (str(day), key) not in run["allowed"]: return "waits its turn"
    return None


def studio_visited(day, key, readable):
    """Count one Studio visit; enough unreadable pages in a row stop the sweep for this run."""
    run = _studio
    run["visits"] += 1; run["visited"].add((str(day), key))
    run["unreadable"] = 0 if readable else run["unreadable"] + 1
    if run["unreadable"] >= MONETISE_UNREADABLE_STOP:
        run["stopped"] = "%d Studio pages in a row could not be read" % run["unreadable"]


def studio_summary(run):
    if not run or not run["due"]: return ""
    return "studio: %d visit(s) this run, %d video(s) wait for a later run%s" % (
        run["visits"], max(run["due"] - len(run["visited"]), 0), (" (stopped: %s)" % run["stopped"]) if run["stopped"] else "")


def slot_passed(p, now=None, minutes=0):
    """True when post p had a scheduled slot and `now` is at least `minutes` past it. One rule for the hourly sync and
    the ten-minute report check (content_report.live_overlay, 29 Sep 2026), so the two can never disagree."""
    if not p.get("scheduled"): return False
    when = dt.datetime.fromisoformat(p["scheduled"].replace("Z", "+00:00"))   # a slot that is set but unreadable raises, as sync always has
    return (now or dt.datetime.now(dt.timezone.utc)) >= when + dt.timedelta(minutes=minutes)


MONETISED = ("On", "Sharing")     # Sharing: ads run, revenue split with a copyright claimant; nothing more to switch
MIDROLL_SETTLED = ("on", "not-eligible")   # not-eligible is an answer: under 8 minutes YouTube allows no mid-roll
NO_VIDEO_ID = "no-video-id"


def _recheck_due(stamp):
    if not stamp: return True
    try: return dt.datetime.now(dt.timezone.utc) - dt.datetime.fromisoformat(stamp.replace("Z", "+00:00")) >= dt.timedelta(hours=MONETISE_RECHECK_HOURS)
    except ValueError: return True


def monetise_long_video(day, entry):
    """EVERY YouTube upload of the episode switched to earn: the long episode's "Watch page ads" and the Short's
    "Shorts Feed ads" (Kevin, 17 Sep 2026: "all of my YouTube videos, full length and Shorts, monetised ... as standard
    for everything we publish on YouTube"; the channel's earnings go to the fundraising). Long episodes went out Off
    before 13 Sep (Ericamae). The first switch asks for YouTube's content rating, which is Kevin's declaration: answered
    only for an approved card, otherwise recorded as 'needs-rating' and listed in the morning report.

    Then the ad in the MIDDLE. Kevin, 20 Sep 2026: the master switch read On everywhere and the channel still earned
    almost nothing on the episodes, because mid-roll ads were off on 817 of the 888 videos over 8 minutes. The master
    switch alone buys a pre-roll; mid-roll is the bulk of long-form revenue, so it is set here as part of publishing,
    never as a thing to remember afterwards.

    The post is matched by its VIDEO ID, not by its upload route. The old `route == "api"` filter silently stepped
    over every GoHighLevel upload, so 2054's episode, 2054's Short and 2195's episode were never checked once.

    Every Studio visit is one this sync's plan allows (studio_plan, 18 Nov 2026): a capped number per run, oldest read
    first, so the sweep can never again hold the job queue for hours."""
    changed = False
    for key, p in youtube_posts(entry):
        what = "Short" if p.get("clip") == "lfmd" else "episode"
        vid = youtube_ads.video_id(entry, p)
        if not vid:
            # never skipped in silence: it shows in the morning report until the link appears or Kevin looks
            if p.get("monetisation") != NO_VIDEO_ID:
                p["monetisation"] = NO_VIDEO_ID; p["monetisation_checked"] = now_utc(); changed = True
                print("episode %s: YouTube %s has no video id to check (uploaded through GoHighLevel, no link recorded)" % (day, what), file=sys.stderr)
            continue
        if studio_wants(p) == "switch" and not studio_refusal(day, key):
            import youtube_studio           # "Checking" (YouTube reviewing the rating) is re-read until it says On
            approved = (approval.load_state().get(str(day)) or {}).get("verdict") == "approved"
            try:
                res = youtube_studio.monetise(vid, certify_none=approved)   # approving the card is Kevin's content rating (13 Sep 2026)
            except (Exception, SystemExit) as ex:
                # Stamped like any other read, so a video Studio cannot answer goes to the back of the queue instead of
                # taking the first slot of every run (2113 and 2150 raised on every sweep in Nov 2026).
                res = {"status": p.get("monetisation") or "unknown", "error": str(ex)[-200:], "raised": True}
            p["monetisation"] = res.get("status") or "unknown"; p["monetisation_checked"] = now_utc(); changed = True
            if res.get("error"): p["monetisation_error"] = res["error"][-200:]
            else: p.pop("monetisation_error", None)
            studio_visited(day, key, not res.get("raised") and p["monetisation"] != "unknown")
            if res.get("signed_out"): _studio["stopped"] = STUDIO_SIGNED_OUT
            print("episode %s: YouTube %s monetisation %s%s" % (day, what, p["monetisation"],
                                                               " (%s)" % STUDIO_SIGNED_OUT if res.get("signed_out") else ""))
        # mid-roll only once the master switch is On: the checkbox does nothing on a video that is not earning
        if p.get("clip") == "full" and p.get("monetisation") in MONETISED \
                and studio_wants(p) == "midroll" and not studio_refusal(day, key):
            try:
                res = youtube_ads.midroll([vid])
            except (Exception, SystemExit) as ex:     # stamped like a read that raises, or it would hold slot 1 every run
                res = {}; p["midroll_error"] = str(ex)[-200:]
            p["midroll"] = res.get(vid) or "failed"; p["midroll_checked"] = now_utc(); changed = True
            studio_visited(day, key, p["midroll"] != "failed")
            print("episode %s: YouTube episode mid-roll ads %s" % (day, p["midroll"]))
    return changed


# The Runpreneur page gets TWO posts per episode and Kevin's profile was only ever given one of them
# (Kevin, 20 Sep 2026: "you haven't been sharing the posts from the Runpreneur Facebook page to my personal
# profile"). Nothing was wrong with the finder: share_to_facebook_profile simply only ever looked at the
# summary clip. Both posts publish as reels on the page (GoHighLevel sends the Learnings clip as a "post",
# but Facebook renders a vertical video as a reel, checked on the live page 20 Sep 2026), so both are found
# on the same /reels list. Each share keeps its own state, and the summary keeps the original key so the
# twelve shares already on record are not re-pressed.
FB_SHARES = {
    "summary": {"key": "facebook_share", "record": "Short Form Video", "field": "Facebook Reels Copy"},
    "lfmd": {"key": "facebook_share_lfmd", "record": "Learnings From My Diary", "field": "Facebook Post Copy"},
}
# Catching up is PACED. When the second share was switched on, twelve past episodes were missing their
# Learnings share; pressing all twelve in one hourly run would put twelve posts on Kevin's personal
# profile in a few minutes, which reads as a dump and costs reach on the new ones (his call, 20 Sep 2026).
# Today's episode is never held. Anything older than a day and a half waits its turn.
FB_CATCHUP_PER_DAY = 2
FB_CATCHUP_AFTER_HOURS = 36


def catchups_pressed_today(state, now=None):
    """How many CATCH-UP shares the robot has pressed today, across every episode and both clips.

    Counting every share instead was a bug that would have frozen the queue for good (found by Kevin,
    20 Sep 2026): today's episode presses two shares of its own, which filled a budget of two, so a
    catch-up could never have fired again and the ten waiting Learnings posts would have sat there
    for ever. Only a share that was itself a catch-up spends the catch-up budget."""
    today = (now or dt.datetime.now(dt.timezone.utc)).astimezone(LONDON).date()
    n = 0
    for e in state.values():
        if not isinstance(e, dict): continue
        for spec in FB_SHARES.values():
            fb = e.get(spec["key"]) or {}
            if not fb.get("catchup"): continue
            at = fb.get("shared_at")
            if not at: continue
            try:
                if dt.datetime.fromisoformat(at.replace("Z", "+00:00")).astimezone(LONDON).date() == today: n += 1
            except ValueError: pass
    return n


def is_catchup(post, now=None):
    """A page post old enough that sharing it is catching up, not publishing today's episode."""
    mins = minutes_since(post.get("published_at") or post.get("scheduled"), now or dt.datetime.now(dt.timezone.utc))
    return mins is not None and mins > FB_CATCHUP_AFTER_HOURS * 60


def reels_already_shared(state, day, clip):
    """The post ids of every page reel a profile share has already taken, this share excepted. A reel goes to Kevin's
    profile once. 2 Oct 2026: both of 2083's captions opened "Three months after breaking my foot," and the finder
    matches on six words; both clips went up at the same moment, so the Learnings share matched the Summary reel and
    shared it a second time (2056 the same way, 22 Sep). Nothing asked whether that reel had been shared already."""
    import facebook_share
    used = set()
    for d, e in state.items():
        if not str(d).isdigit() or not isinstance(e, dict): continue
        for c, spec in FB_SHARES.items():
            if str(d) == str(day) and c == clip: continue
            pid = facebook_share.post_id((e.get(spec["key"]) or {}).get("post_url"))
            if pid: used.add(pid)
    return used


# How many DAYS a share gets when the Share control never appears, before it is written off. Three is
# two nights: long enough for a Facebook layout wobble to pass, short enough that a control that has
# genuinely gone stops asking (finding 20261102-phase-3-1164).
# Days, not runs (18 Nov 2026). From 2 Nov this counted RUNS, and the publisher runs hourly from 07:15,
# so "two nights" was in fact three hours: a renamed Share control would have written off every share
# of the day by lunchtime, Share never once pressed, exactly the backlog of 14 to 24 Oct 2026 (37 shares,
# every reel still reading "Share, 0 shares" on 18 Nov). So a missing control is looked for once a day,
# and written off on the third separate London day. The nightly content run shares too (about 02:00), so
# at the shortest that is a miss late one evening and two early-morning misses: about 30 hours, not 3.
FB_SHARE_CONTROL_TRIES = 3


def london_day(now=None):
    """Today's date in London, the day every publishing run belongs to (the hourly 07:15 to 20:15 runs and
    the nightly content run alike)."""
    return (now or dt.datetime.now(dt.timezone.utc)).astimezone(LONDON).date().isoformat()


def retry_share(day=0):
    """Clear a FAILED Facebook profile share so the next publish run presses Share once more. The only door back:
    a failed share is never retried on its own, because the robot must not press Share a third time by accident
    (review, 15 Sep 2026). `day` 0 clears every failed share. A share already 'shared' or 'reviewed' is untouched,
    and so is its post_url, so the finder does not go looking for the page post again."""
    state = load_state()
    done = []
    for d, e in state.items():
        if not str(d).isdigit() or not isinstance(e, dict): continue
        if day and str(d) != str(day): continue
        for clip, spec in FB_SHARES.items():
            fb = e.get(spec["key"]) or {}
            if fb.get("status") != "failed": continue
            fb["was"] = {"status": "failed", "error": fb.get("error"), "at": now_utc()}
            fb["status"] = "page-post-not-found"; fb.pop("error", None); fb.pop("reshared_at", None)
            # a retry gets its full three days: left in place, a written-off count fails the first new miss
            fb.pop("control_tries", None); fb.pop("control_missed_on", None)
            done.append("%s %s" % (d, clip))
    if not done:
        print("retry-share: no failed Facebook share to retry%s" % (" for day %d" % day if day else "")); return
    save_state(state)
    print("retry-share: %d share(s) set to try again on the next publish run: %s" % (len(done), ", ".join(done)))


def share_error_text(ex, limit=300):
    """A readable reason from a share failure. The FIRST line carries it (node and Python both put the message
    first and the stack after), so that line is kept whole and the rest only fills what is left."""
    text = " ".join(str(ex).split("\n")[0].split())
    rest = " ".join(str(ex).split())[len(text):].strip()
    out = text if len(text) >= limit else (text + (" | " + rest if rest else ""))
    return out[:limit].strip() or "no reason recorded"


def share_to_facebook_profile(day, entry, state, clip="summary"):
    """Kevin's own profile gets the PAGE's post, shared (Kevin, 10 Sep 2026: "it should just be shared from the
    Facebook page to the Facebook profile"), once that page post is live. The page post URL is read off the page
    itself, because GoHighLevel never returns one. Signed out, or the post not up yet: recorded, retried hourly."""
    import facebook_share
    spec = FB_SHARES[clip]
    fb = entry.setdefault(spec["key"], {})
    if fb.get("status") in ("shared", "reviewed"): return False
    if fb.get("status") == "failed":
        # failed is still final for SHARING: pressed twice, never a third time (review, 15 Sep 2026). It is no longer
        # final for SAYING SO. Until 19 Oct 2026 this returned False without a word, so nine episodes read
        # "Facebook share missing" on the report with no post and no error anywhere: 1799, 2097, 2099 and 2115 to
        # 2120, every one of them a browser failure nobody could see (finding 20261019-phase-3-986). A retry is a
        # decision, so it has its own door: publish.py retry-share --day N.
        # WHEN it failed, every time (finding 20261102-phase-3-1164). Without the date this line reprints
        # each run and reads as today's outage: on 2 Nov 2026 it was read as "the Facebook share still fails
        # for every episode" when every share since 25 Oct had in fact succeeded and these were the backlog.
        when = fb.get("failed_at") or fb.get("started") or ""
        print("episode %s: the %s Facebook share FAILED%s and will not be pressed again: %s. Retry it with "
              "publish.py retry-share --day %s" % (day, clip, (" on " + when[:10]) if when else "",
                                                   fb.get("error") or "no reason recorded", day), file=sys.stderr)
        return False
    if fb.get("status") == "unconfirmed" and fb.get("post_url"):
        # 15 Sep 2026: 'unconfirmed' was final, so a share the checker missed stayed missing for ever. Look again;
        # a share that is truly absent is pressed once more, and only once.
        if facebook_share.verify_shared(fb["post_url"]):
            fb["status"] = "shared"; print("episode %s: the %s profile share is there after all" % (day, clip)); return True
        if fb.get("reshared_at"):
            fb["status"] = "failed"; fb["error"] = "shared twice by the robot and still not on the profile"; return True
        fb["status"] = "page-post-not-found"; fb["reshared_at"] = now_utc()      # falls through to one more share below
        print("episode %s: the %s profile share is not on the profile; sharing once more" % (day, clip), file=sys.stderr)
    if fb.get("status") == "sharing":
        # a run died while pressing Share: check the profile before ever sharing again
        fb["status"] = "shared" if fb.get("post_url") and facebook_share.verify_shared(fb["post_url"]) else "unconfirmed"
        return True
    if fb.get("status") == "share-control-not-found" and fb.get("control_missed_on") == london_day():
        # One look a day (18 Nov 2026): the count below is in DAYS, so a second look today would only spend
        # the run's time. Share was never pressed, so tomorrow's look is safe.
        print("episode %s: the %s share looks for its Share control again tomorrow (missing today, day %s of %d)"
              % (day, clip, fb.get("control_tries") or 1, FB_SHARE_CONTROL_TRIES), file=sys.stderr)
        return False
    page = [p for k, p in (entry.get("posts") or {}).items() if p.get("platform") == "facebook" and p.get("clip") == clip]
    if not page: return False
    post = page[0]
    if post.get("status") not in ("published", "scheduled"): return False
    if post.get("scheduled"):
        try:
            due = dt.datetime.fromisoformat(post["scheduled"].replace("Z", "+00:00"))
            if dt.datetime.now(dt.timezone.utc) < due + dt.timedelta(minutes=10): return False   # the page post is not out yet
        except ValueError: pass
    if not facebook_share.signed_in():
        fb["status"] = "signin-needed"
        print("episode %s: Facebook profile share waits: SIGN-IN NEEDED www.facebook.com (Robot sign-in app)" % day, file=sys.stderr)
        return True
    recs = bundle(int(day))
    copy = ((recs.get(spec["record"]) or {}).get("fields", {}).get(spec["field"]) or "").strip()
    if pc.session_text_in(copy):
        fb["status"] = "copy-blocked"
        print("episode %s: Facebook profile share NOT made: session text in %s (remove it: platform_copy.py clean --day %s)" % (day, spec["field"], day), file=sys.stderr)
        return True
    # a catch-up looks further down the reels list: 2054, 2055, 2056 and 2195 sat beyond a week of
    # two-posts-a-day and read "not on the page yet" every run (20 Sep 2026)
    depth = facebook_share.SCAN_POSTS_CATCHUP if is_catchup(post) else facebook_share.SCAN_POSTS
    used = reels_already_shared(state, day, clip)
    url = fb.get("post_url")
    if url and facebook_share.post_id(url) in used:
        print("episode %s: the %s share held a reel already shared to Kevin's profile (%s); looking for its own post" % (day, clip, url), file=sys.stderr)
        fb.pop("post_url", None); url = None
    url = url or facebook_share.find_page_post(copy, day=int(day), scan=depth, skip=used)
    if url and facebook_share.post_id(url) in used:      # the hard stop: Share is never pressed on a reel the profile already has
        print("episode %s: the %s page post matched a reel already shared (%s); it is never shared twice" % (day, clip, url), file=sys.stderr)
        url = None
    if not url:
        fb["status"] = "page-post-not-found"
        print("episode %s: the %s page post is not on the Facebook page yet; looking again next run" % (day, clip))
        return True
    fb["post_url"] = url
    catchup = is_catchup(post)
    if catchup:
        pressed = catchups_pressed_today(state)
        if pressed >= FB_CATCHUP_PER_DAY:
            fb["status"] = "queued"      # listed as pending, never hidden; it goes out tomorrow
            print("episode %s: the %s share waits its turn (%d catch-up share(s) already today)" % (day, clip, pressed))
            return True
    fb["catchup"] = catchup              # only a catch-up spends the catch-up budget
    test = mode() == "test"
    plan_path, text = facebook_share.write_plan(int(day), url, copy, entry.get("youtube_link", ""), test, os.path.dirname(STATE), clip=clip)
    shot = os.path.join(os.path.dirname(STATE), "facebook_share_%s%s.png" % (day, "" if clip == "summary" else "_" + clip))
    task = (approval.load_state().get(str(day)) or {}).get("task", "")
    fb.update({"plan": plan_path, "text": text, "status": "sharing", "started": now_utc()})
    save_state(state)                                  # on disk BEFORE Share is pressed, so a dead run never shares twice
    try:
        facebook_share.run_plan(plan_path, task, test, shot)
    # SystemExit too (15 Oct 2026): facebook_share.run_plan and _browser signal a lane failure by
    # RAISING SystemExit, which is a BaseException, so `except Exception` let it straight past. An
    # unreachable Share control on episode 2099 killed the whole 03:54 content run, and the same
    # control killed both publish runs on 14 Oct, leaving only exit 1 and node's stack trace.
    except (Exception, SystemExit) as ex:
        # The HEAD of the message, not the tail (19 Oct 2026). str(ex)[-300:] kept the last 300 characters, which on a
        # node failure is the stack trace and never the reason: all nine stuck episodes recorded
        # "403:13\n at async withPage (agent-browser.js:1024:12)" and the actual message was cut off the front.
        why = share_error_text(ex)
        # A run that died WAITING for the Share control never clicked it, so there is no second press to
        # guard against and the share is not finished with (finding 20261102-phase-3-1164). It gets
        # FB_SHARE_CONTROL_TRIES goes before it is written off, so a stale selector cannot turn into a
        # permanent gap on every episode, and a control that is simply gone still stops asking.
        # one try a DAY counts (18 Nov 2026): three hourly runs used to be the whole allowance. A count with no
        # day beside it was made by the hourly rule, so it is not days and starts again from nothing.
        today = london_day()
        before = int(fb.get("control_tries") or 0) if fb.get("control_missed_on") else 0
        tries = before + (0 if fb.get("control_missed_on") == today else 1)
        if facebook_share.share_control_never_pressed(why) and tries < FB_SHARE_CONTROL_TRIES:
            fb.update({"status": "share-control-not-found", "error": why, "control_tries": tries, "control_missed_on": today})
            fb.pop("started", None)
            print("episode %s: the %s share never found its Share control, so Share was NOT pressed (day %d of %d); "
                  "looking again tomorrow: %s" % (day, clip, tries, FB_SHARE_CONTROL_TRIES, why), file=sys.stderr)
            return True
        fb["status"] = "failed"; fb["error"] = why; fb["failed_at"] = now_utc()
        print("episode %s: Facebook %s profile share FAILED: %s" % (day, clip, fb["error"]), file=sys.stderr)
        return True
    fb.update({"status": "reviewed" if test else "shared", "shot": shot,
               "shared_at": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")})
    fb.pop("control_tries", None); fb.pop("control_missed_on", None)
    if not test and not facebook_share.verify_shared(url):
        fb["status"] = "unconfirmed"
        print("episode %s: pressed Share on the %s post but it is not on the profile yet" % (day, clip), file=sys.stderr)
    else:
        print("episode %s: the %s page post is shared to Kevin's profile (%s)" % (day, clip, url))
    return True


CURSOR_KEY = "_cursor"


def cursor(state):
    """The highest day number the publisher has put on YouTube. Starts one below Kevin's takeover day (2053 when
    start_day is 2054). Since 2 Oct 2026 a lower day can still be waiting: see ready_to_publish."""
    if CURSOR_KEY in state: return int(state[CURSOR_KEY])
    sd = watch.start_day()
    return (sd - 1) if sd else 0


def ready_to_publish(state, approved):
    """Approved days with nothing on YouTube yet, lowest day first: the order the publisher takes them in.

    Kevin, 2 Oct 2026: "Anything that is sent back for editing goes to the back of the queue... it doesn't block any
    new episodes going out." From 8 Sep 2026 only the day after the cursor could go, so ONE day that was not ready
    held every approved day behind it: 2081 was sent back on 1 Oct and 2082 and 2083, approved the next morning, sat
    unpublished. The same rule had held the queue behind a failed render (2057, 2061), a re-render (2071) and a
    question nobody owned (2072: 25 episodes, two days). An approved episode never waits for another day now. The
    day left behind goes out when its own card is approved, late and out of number order; the Publishing report
    names it (content_report.left_behind)."""
    return sorted(d for d in approved if stage_for(state.get(str(d)) or {}, True) == "youtube")


def moves_cursor(day, gaps):
    return day not in gaps


def note_refusal(entry, why, save):
    """An approved day the run could not put on YouTube says why on its own entry. Nothing waits behind such a day
    any more, so the stalled queue that used to give it away is gone: the report reads this instead of promising the
    day every hour (review, 2 Oct 2026). Cleared the moment its YouTube post exists."""
    if (entry.get("not_published") or {}).get("why") != why:
        entry["not_published"] = {"why": why, "since": now_utc()}; save()


HOLD_FILE = os.path.expanduser("~/.config/od/content_engine_hold_days")


def held_days(path=None):
    """Approved days that must not publish yet, one day number per line with an optional reason after it (Kevin, 17 Sep
    2026: 2060 approved but its Learnings clip was missed; "reinstate that prior to publishing"). A held day holds
    only itself (2 Oct 2026). The Learnings rebuild removes the day when the clip exists."""
    out = {}
    try:
        for line in open(path or HOLD_FILE):
            m = re.match(r"\s*(\d{3,4})\b\s*(.*)", line)
            if m: out[int(m.group(1))] = m.group(2).strip()
    except OSError:
        pass
    return out


def ahead_of_order(day, gaps, state):
    """A day on YouTube that this publisher did not put there (15 Sep 2026: 2194 and 2196 had YouTube posts booked
    before the takeover reached them; GoHighLevel published them on its own and the socials, blog and podcast
    followed). Its later stages wait until the run reaches it. A day the publisher itself puts on YouTube is never
    ahead: the cursor moves to it as it goes."""
    return day not in gaps and day > cursor(state)


def section_status(entry):
    """The seven sections of one episode (Kevin, 15 Sep 2026: "I don't want any of the sections missed"), each
    'done', 'pending' (booked, not out yet) or 'missing'. A share nobody has confirmed on the profile is not done."""
    posts = (entry.get("posts") or {}).values()
    def clips(platform_yt, clip):
        mine = [p for p in posts if (p.get("platform") == "youtube") == platform_yt and p.get("clip") == clip]
        if not mine: return "missing"
        return "done" if all(p.get("status") == "published" for p in mine) else "pending"
    pod = (entry.get("podcast") or {}).get("status")
    # BOTH page posts, not just the summary (Kevin, 20 Sep 2026). The section is only done when every
    # share is on the profile; the worst of the two decides it, so a missing Learnings share still shows.
    # Only clips the page ACTUALLY carries are counted: episode 1841 has no Learnings post, so counting
    # one would have read "Facebook share missing" on a finished episode for ever (20 Sep 2026).
    shares = [(entry.get(spec["key"]) or {}).get("status") for clip, spec in FB_SHARES.items()
              if any(p.get("platform") == "facebook" and p.get("clip") == clip for p in posts)]
    fb = "missing" if not shares else \
         ("done" if all(s == "shared" for s in shares) else
          ("pending" if any(s in ("sharing", "unconfirmed", "page-post-not-found", "share-control-not-found",
                                          "signin-needed", "queued") for s in shares) else "missing"))
    return {"YouTube episode": clips(True, "full"), "YouTube Short": clips(True, "lfmd"),
            "Teaser clips": clips(False, "summary"), "Learnings clips": clips(False, "lfmd"),
            "Blog": "done" if (entry.get("blog") or {}).get("url") else ("pending" if (entry.get("blog") or {}).get("status") in ("creating", "unconfirmed") else "missing"),
            "Podcast": "done" if pod == "published" else ("pending" if pod in ("processing", "uploading") else "missing"),
            "Facebook share": fb}


def extras_done(entry):
    s = section_status(entry)
    return s["Blog"] == "done" and s["Podcast"] == "done"


def run(dry_run=False, limit=3):
    state = load_state(); days = approved_days()
    hold = held_days()
    for d in sorted(set(days) & set(hold)): print("publish: episode %d HELD, not published (%s)" % (d, hold[d] or "see content_engine_hold_days"))
    days = [d for d in days if d not in hold]
    if not days: print("publish: no approved episodes to publish"); return
    acct_map = account_map(accounts()); yt_ok = "youtube" in acct_map
    ledger = watch.load_ledger()
    done = 0; per_stage = {1: 0, 2: 0}
    save = (lambda: None) if dry_run else (lambda: save_state(state))
    gaps = watch.gap_days()   # Kevin's catch-up days (8 Sep 2026): they fill old holes, so they never move the cursor
    ahead = [d for d in days if ahead_of_order(d, gaps, state) and stage_for(state.get(str(d)) or {}, yt_ok) != "youtube"]
    if ahead: print("publish: on YouTube ahead of the run, later stages wait until it reaches them: %s" % ", ".join(str(d) for d in ahead))
    failed = []
    for day in days:
        if out_of_time():
            # 18 Nov 2026: this job holds the whole job queue, so no new episode starts once its budget is used. The one
            # in hand has finished; the rest go out on the next hourly run, in the same order.
            print("publish: the run's time budget is used; episode %d and the ones after it wait for the next hourly run" % day)
            break
        try:
            entry = state.setdefault(str(day), {})
            recs = bundle(day)
            full = recs["Long Form Video"]
            stage = stage_for(entry, yt_ok)
            unposted = stage in ("youtube", "wait-youtube-account") and not dry_run   # approved, nothing on YouTube: a skip is said
            if not full:
                if unposted: note_refusal(entry, "it has no Long Form Video record", save)
                continue
            leak = pc.session_leak(recs)
            if leak:
                # 24 Sep 2026: a session's close-out block rode on the copy of 2066-2071 onto YouTube and Spotify. The writer now
                # runs with no hooks and cuts such text; this is the last stop before anything is posted, for every stage.
                print("episode %d: NOT published: session text in %s (remove it: platform_copy.py clean --day %d)"
                      % (day, ", ".join("%s %s" % (c, f) for c, f, _ in leak), day), file=sys.stderr)
                if unposted: note_refusal(entry, "session text is in its copy", save)
                continue
            # The last stop before anything is posted: a record holding another episode's files publishes nothing
            # (16 Nov 2026, crossed records; the same check refuses the card in approval.output_gate). The day's
            # Learnings and Short records are read too: their clips go to the socials and the Short (PR 953 review, F4).
            import qa
            crossed = qa.crossed_records(day, recs, ledger)
            if crossed:
                print("episode %d: NOT published: the record holds another episode's files: %s" % (day, "; ".join(crossed)), file=sys.stderr)
                if unposted: note_refusal(entry, "its record holds another episode's files", save)
                continue
            test = mode() == "test"
            if full["fields"].get("Record Status") not in PUBLISHABLE:
                if unposted: note_refusal(entry, "its record status is %r, not one the publisher takes" % full["fields"].get("Record Status"), save)
                # 15 Sep 2026: 2056 and 1841 were marked Published while their podcast had been refused, and this line
                # skipped Published records before the retry, so the podcast never went out. Only the extras run here.
                if full["fields"].get("Record Status") == STATUS_PUBLISHED and stage == "done" and not ahead_of_order(day, gaps, state) and not dry_run:
                    # 21 Sep 2026: 1841's Learnings clip was rebuilt after its record went Published, and this branch
                    # skipped the fill below, so the clip could never reach the socials or the Short. It runs here too.
                    fill_learnings(day, entry, recs, acct_map, stage, ledger, gaps, state, save)
                    if not extras_done(entry): finish_extras(day, entry, recs, test, save)
                    save()
                continue
            # No order check at the YouTube stage (Kevin, 2 Oct 2026): an approved day goes, lowest first, whatever
            # the days before it are doing. See ready_to_publish.
            if stage == "wait-youtube-account":            # before the order check, or a day above the cursor is skipped unsaid
                if unposted: note_refusal(entry, "no YouTube account is connected", save)
                print("episode %d: approved, waiting for a YouTube account in GoHighLevel (Kevin's click: publish.py youtube-link)" % day); continue
            if stage != "youtube" and ahead_of_order(day, gaps, state):
                continue                                   # named once in the 'ahead of the run' line above
            if stage == "wait-youtube-link":
                print("episode %d: YouTube post scheduled, waiting for it to publish before the socials go out" % day); continue
            if not dry_run: fill_learnings(day, entry, recs, acct_map, stage, ledger, gaps, state, save)
            redo = [b for b in entry.get("broken_uploads", []) if not b.get("replaced") and int(b.get("attempts") or 0) < REPLACE_ATTEMPTS]
            if redo and not dry_run and entry.get("youtube_link") and not ahead_of_order(day, gaps, state):
                for st_no in sorted({1 if b["clip"] == "full" else 2 for b in redo}):
                    schedule_stage(day, entry, recs, acct_map, st_no, dry_run, index=0, save=save)
                for b in redo:
                    b["attempts"] = int(b.get("attempts") or 0) + 1
                    new = [q for k, q in (entry.get("posts") or {}).items() if k.startswith("youtube|") and q.get("clip") == b["clip"] and q.get("id") and q["id"] != b["id"]]
                    if new: b["replaced"] = now_utc(); b["by"] = new[0]["id"]
                    else: print("episode %d: replacement YouTube %s not on the channel yet (attempt %d of %d)" % (day, b["clip"], b["attempts"], REPLACE_ATTEMPTS), file=sys.stderr)
                save()
            if stage == "done":
                if not dry_run: finish_extras(day, entry, recs, test, save)     # a blog or Spotify that failed last hour
                continue
            if done >= limit: break
            st_no = 1 if stage == "youtube" else 2
            n = schedule_stage(day, entry, recs, acct_map, st_no, dry_run, index=per_stage[st_no], save=save)
            if st_no == 1 and not dry_run:
                # Stage 1 can come back truthy with nothing posted (a placeholder refused, an upload GoHighLevel turned
                # down). Such a day is tried again every run now, so it must not use up the run's limit or move the
                # cursor: three refused days would keep every later episode off YouTube (review, 2 Oct 2026).
                if stage_for(entry, yt_ok) == "youtube":
                    note_refusal(entry, "its YouTube post was refused or had nothing to post (the publisher's log says which)", save); n = 0
                elif entry.pop("not_published", None): save()
            if n: per_stage[st_no] += 1
            if n and st_no == 1 and not dry_run and moves_cursor(day, gaps): state[CURSOR_KEY] = max(cursor(state), day); save()   # a late day never pulls it back
            done += 1 if n else 0
            # Same day, not the day after (Kevin, 10 Sep 2026). The direct upload hands back the YouTube link at
            # once, so the socials, the blog, the podcast and Spotify go out this afternoon instead of tomorrow.
            # Past the run's budget the socials and extras wait an hour: the next run takes them at the "socials" or
            # "done" stage (18 Nov 2026), so the queue is not held for uploads that can go next hour.
            if st_no == 1 and n and stage_for(entry, yt_ok) == "socials" and not out_of_time():
                if schedule_stage(day, entry, recs, acct_map, 2, dry_run, index=per_stage[2], save=save):
                    per_stage[2] += 1
            if stage_for(entry, yt_ok) == "done" and not dry_run and not out_of_time():
                finish_extras(day, entry, recs, test, save)
            save()
        except (Exception, SystemExit) as ex:
            # 29 Sep 2026 review: a clip whose recorded Drive link no longer downloads raised out of here and ended the
            # whole hourly run, so every later episode waited too. One episode failing is one line, and the rest go on.
            print("episode %d: publishing stopped for this episode this run (%s); the other episodes carry on" % (day, str(ex)[-200:]), file=sys.stderr)
            import traceback; traceback.print_exc()
            ent = state.setdefault(str(day), {})
            if not dry_run and stage_for(ent, yt_ok) == "youtube": note_refusal(ent, "it stopped on an error: %s" % str(ex)[-160:], lambda: None)
            failed.append(day); save()
    if failed:
        raise SystemExit("publish: %d episode(s) stopped on an error this run: %s" % (len(failed), ", ".join(map(str, failed))))   # still a failed run


YTDLP = os.path.expanduser("~/Library/Python/3.9/bin/yt-dlp")
CHANNEL_URL = "https://www.youtube.com/@runpreneur/videos"
SHORTS_URL = "https://www.youtube.com/@runpreneur/shorts"
YT_GRACE_MINUTES = 20


def title_is_episode(title, day):
    """The channel title names the day: 'Episode 2054', 'Ep2054', 'Ep 2054/5000', 'Day 2,054'."""
    t = title or ""
    return bool(re.search(r"\b(?:Episode|Ep\.?)\s?%d\b" % day, t, re.I) or re.search(r"\bDay\s?%s\b" % "{:,}".format(day), t, re.I) or re.search(r"\bDay\s?%d\b" % day, t, re.I))


def youtube_link_from_channel(day, scheduled_iso, now=None, listing=None, url=CHANNEL_URL):
    """https://youtu.be/<id> for the day's video on the channel, once the slot is YT_GRACE_MINUTES past; else None.
    `url` is the Shorts tab for a Short (15 Sep 2026: 2054's Short read 'scheduled' in GoHighLevel for six days
    while it was live as WUTZvEoLDbQ, because only the full episode was ever looked up on the channel)."""
    now = now or dt.datetime.now(dt.timezone.utc)
    try: due = dt.datetime.strptime(scheduled_iso, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=dt.timezone.utc)
    except (TypeError, ValueError): return None
    if now < due + dt.timedelta(minutes=YT_GRACE_MINUTES): return None
    if listing is None:
        try:
            r = subprocess.run([YTDLP, "--flat-playlist", "-j", "--no-warnings", "--playlist-end", "12", url], capture_output=True, text=True, timeout=120)
            listing = [json.loads(l) for l in r.stdout.splitlines() if l.strip()]
        except Exception as ex:
            print("youtube: channel listing failed (%s)" % str(ex)[:80], file=sys.stderr); return None
    for item in listing:
        if item.get("id") and title_is_episode(item.get("title"), day): return "https://youtu.be/" + item["id"]
    return None


BROKEN_UPLOAD_MINUTES = 90
REPLACE_ATTEMPTS = 3
CACHE_KEEP_DAYS = 3
THUMB_TRIES = 6


SPOTIFY_LINK_DAYS = 3


def spotify_link_due(pod, now=None):
    """Ask Spotify's public page for the episode link this run? Until 21 Sep 2026 only a 'processing' episode was asked,
    and the publish step asks once, straight after Publish, before the public page has caught up. So an episode the
    episodes list already called 'published' kept an empty link for good: 2055 to 2196, eleven in a row, and the
    Publishing page showed no Spotify link. The public page lists only the newest episode, so the link must be read
    while the episode is newest: asked every hourly run for SPOTIFY_LINK_DAYS after the upload started, then left."""
    if not pod.get("title") or pod.get("link") or pod.get("status") not in ("processing", "published"): return False
    age = minutes_since(pod.get("started"), now)
    if age is None: return pod.get("status") == "processing"          # no start time: 'processing' keeps its old retry
    return age <= SPOTIFY_LINK_DAYS * 24 * 60                        # older than that, a newer episode has taken the page


def minutes_since(iso, now=None):
    try: t = dt.datetime.strptime((iso or "")[:19], "%Y-%m-%dT%H:%M:%S").replace(tzinfo=dt.timezone.utc)
    except ValueError: return None
    return ((now or dt.datetime.now(dt.timezone.utc)) - t).total_seconds() / 60


def youtube_verdict(p, s, now=None):
    """What YouTube itself says about one of our API posts: 'published', 'broken', or None (leave it).
    A video public and processed is out, whatever our record says (16 Sep 2026: 2057 and 2058 were public for a day
    while the records said 'scheduled', because an interrupted upload was adopted with no publish time). A video still
    'uploaded' with no length 90 minutes after its upload began never finished arriving (2058's Short)."""
    if not s: return None
    if s.get("privacy") == "public" and s.get("upload") == "processed": return "published"
    age = minutes_since(p.get("started") or p.get("adopted"), now)
    if s.get("upload") == "uploaded" and not s.get("seconds") and age is not None and age >= BROKEN_UPLOAD_MINUTES: return "broken"
    return None


def youtube_truth(state):
    """One call for every API post that is not yet confirmed, or published without our thumbnail."""
    ids = [p.get("id") for d, e in state.items() if str(d).isdigit() and isinstance(e, dict)
           for p in (e.get("posts") or {}).values()
           if p.get("route") == "api" and p.get("id") and (p.get("status") != "published" or
               (p.get("clip") == "full" and (p.get("thumb") is False or (p.get("adopted") and "thumb" not in p))))]
    if not ids: return {}
    try:
        import youtube_api
        return youtube_api.video_states(ids)
    except (Exception, SystemExit) as ex:
        print("youtube: could not read the channel to confirm uploads (%s)" % str(ex)[-120:], file=sys.stderr); return {}


def prune_publish_cache(state, now=None, root=None):
    """A day's local copies go once all seven sections are out, or CACHE_KEEP_DAYS after its YouTube episode went out."""
    import shutil
    root = root or PUBLISH_CACHE
    if not os.path.isdir(root): return []
    gone = []
    for d in os.listdir(root):
        e = state.get(d)
        if not isinstance(e, dict): continue
        yt_full = next((p for k, p in (e.get("posts") or {}).items() if k.startswith("youtube|") and p.get("clip") == "full"), {})
        age = minutes_since(yt_full.get("published_at"), now)
        if all(v == "done" for v in section_status(e).values()) or (age is not None and age > CACHE_KEEP_DAYS * 1440):
            shutil.rmtree(os.path.join(root, d), ignore_errors=True); gone.append(d)
    return gone


def sync():
    """GHL post statuses -> links on the record; the YouTube link unlocks stage 2; all published -> Published."""
    global _studio
    state = load_state(); _, loc, _ = _cfg()
    yt = youtube_truth(state)
    for d in prune_publish_cache(state): print("episode %s: local publish copies removed" % d)
    # The Studio pass first, in the plan's order (18 Nov 2026): the episodes holding the longest-unread videos lead, so a
    # sweep that stops early stops on the right ones, and every episode is still passed (a missing video id is noted).
    _studio = studio_plan(state)
    episodes = [d for d, e in state.items() if str(d).isdigit() and isinstance(e, dict)]   # _cursor, _skipped_days, held_posts live beside the episodes (9 Sep 2026: the first live cursor crashed sync)
    for day in sorted(episodes, key=lambda d: _studio["rank"].get(str(d), len(_studio["rank"]))):
        entry = state[day]
        try:
            if monetise_long_video(day, entry): save_state(state)
        except (Exception, SystemExit) as ex:
            print("episode %s: monetisation check skipped this run (%s)" % (day, str(ex)[-160:]), file=sys.stderr)
    shares_left = []
    for day, entry in state.items():
        if not str(day).isdigit() or not isinstance(entry, dict): continue
        for clip in FB_SHARES:            # both page posts reach Kevin's profile, not just the summary (20 Sep 2026)
            if out_of_time():             # a share drives the robot browser: none starts once the run's budget is used
                shares_left.append(day); break
            try:
                if share_to_facebook_profile(day, entry, state, clip=clip): save_state(state)
            # a page read timed out on 11 Sep 2026 and ended the whole hourly run; SystemExit added
            # 15 Oct 2026, the lane's own failure signal, which `except Exception` does not catch
            except (Exception, SystemExit) as ex:
                print("episode %s: Facebook %s profile share skipped this run (%s)" % (day, clip, str(ex)[-160:]), file=sys.stderr)
        pod = entry.get("podcast") or {}
        if spotify_link_due(pod) and not out_of_time():
            # the public link arrives once Spotify has processed the video (a few minutes after Publish)
            import spotify
            link = spotify.public_link(pod["title"])
            if link:
                pod["status"] = "published"; pod["link"] = link; save_state(state)
                print("episode %s: Spotify episode is live %s" % (day, link))
                try:
                    full = pc.find_by_name(pc.record_name(int(day), "Long Form Video"))
                    if full: watch._airtable("PATCH", watch.API + "/" + full["id"], {"fields": {"Notes": approval.append_note(
                        full, "%s: Spotify episode live %s" % (dt.date.today().isoformat(), link))}})
                except Exception as ex: print("episode %s: could not note the Spotify link (%s)" % (day, str(ex)[:120]))
        posts = entry.get("posts", {})
        if not posts: continue
        changed = False; links = {}; clip_links = {}; drop = []
        for key, p in posts.items():
            if p.get("route") == "api" and p.get("clip") == "full" and p.get("status") == "published" \
                    and (p.get("thumb") is False or (p.get("adopted") and "thumb" not in p)) \
                    and (yt.get(p.get("id")) or {}).get("upload") == "processed" and int(p.get("thumb_tries") or 0) < THUMB_TRIES:
                # our thumbnail on every long video (Kevin, 17 Sep 2026: "the thumbnails haven't come through")
                p["thumb_tries"] = int(p.get("thumb_tries") or 0) + 1; changed = True
                try:
                    import youtube_api
                    png = fetch_readable(int(day), "thumb")
                    if os.path.exists(png):
                        youtube_api.set_thumbnail(p["id"], png); p["thumb"] = True
                        print("episode %s: thumbnail set on %s" % (day, p["id"]))
                except (Exception, SystemExit) as ex:
                    p["thumb_error"] = str(ex)[-200:]
                    print("episode %s: thumbnail not set on %s (%s)" % (day, p["id"], str(ex)[-120:]), file=sys.stderr)
            if p.get("status") in ("published", "draft"): continue     # a draft (test mode) never moves on its own
            if p.get("route") == "api":                                # uploaded straight to YouTube: the slot passing is the publish
                if slot_passed(p):
                    p["status"] = "published"; p.setdefault("published_at", p["scheduled"]); changed = True
                    for f in LINK_FIELDS.get(("youtube", p["clip"]), ()): links.setdefault(f, p["link"])
                    if p["clip"] == "full" and not entry.get("youtube_link"): entry["youtube_link"] = p["link"]
                elif not p.get("scheduled"):
                    verdict = youtube_verdict(p, yt.get(p.get("id")))
                    if verdict == "published":
                        s = yt[p["id"]]
                        p["status"] = "published"; p["published_at"] = s.get("published") or now_utc(); p["confirmed"] = "on the channel"; changed = True
                        for f in LINK_FIELDS.get(("youtube", p["clip"]), ()): links.setdefault(f, p["link"])
                        if p["clip"] == "full" and not entry.get("youtube_link"): entry["youtube_link"] = p["link"]
                        print("episode %s: YouTube %s confirmed live on the channel (%s)" % (day, p["clip"], p["link"]))
                    elif verdict == "broken":
                        # never deleted by the engine: made private (reversible) and replaced by a fresh upload
                        try:
                            import youtube_api; youtube_api.set_privacy(p["id"], "private"); hidden = True
                        except (Exception, SystemExit) as ex:
                            hidden = False; p["hide_error"] = str(ex)[-200:]; changed = True
                            print("episode %s: could not hide the broken upload %s (%s); tried again next run, NOT replaced while it is public" % (day, p["id"], str(ex)[-120:]), file=sys.stderr)
                        if hidden:
                            entry.setdefault("broken_uploads", []).append({"clip": p["clip"], "id": p["id"], "found": now_utc(), "hidden": True})
                            drop.append(key); changed = True
                            print("episode %s: YouTube %s %s never finished uploading; hidden (private) and queued for a fresh upload" % (day, p["clip"], p["id"]))
                continue
            try:
                g = ghl("GET", "/social-media-posting/%s/posts/%s" % (loc, p["id"]))
            except SystemExit as ex:
                print("episode %s: cannot read post %s (%s)" % (day, p["id"], str(ex)[:120])); continue
            post = (g.get("results") or g).get("post") or g
            st = post.get("status"); link = post.get("previewLink") or ""
            if st != p.get("status"): p["status"] = st; changed = True
            if st == "failed": p["error"] = str(post.get("error"))[:200]; print("episode %s: %s post FAILED: %s" % (day, p["platform"], p["error"]))
            if st == "scheduled" and p["platform"] == "youtube" and p["clip"] in ("full", "lfmd") and not link:
                # 9 Sep 2026: episode 2054 was live on YouTube at 15:24 and GoHighLevel never flipped its own post from
                # 'scheduled' (no error either). Twenty minutes past the slot, the channel itself is the source of truth.
                # The Short is looked up on the Shorts tab (15 Sep 2026).
                found = youtube_link_from_channel(int(day), p.get("scheduled"), url=SHORTS_URL if p["clip"] == "lfmd" else CHANNEL_URL)
                if found: st, link = "published", found; p["status"] = st; p["note"] = "link read from the channel listing; GHL never updated its post"; print("episode %s: YouTube live as %s (GHL post still says scheduled)" % (day, found))
            if st == "scheduled" and not link and p["platform"] != "youtube" and slot_passed(p, minutes=GHL_SLOT_GRACE_MIN):
                # 14 Sep 2026: GoHighLevel never flips a social post from 'scheduled' (no previewLink, no publishedAt,
                # no error) — 51 posts from 9-11 Sep still read 'scheduled' three days on while the posts were live.
                # An hour past its slot with no failure recorded, the post went out; the record and the Estate status
                # board otherwise show a dash for a live post for ever. No public link is available from GHL for it.
                # YouTube is excluded: its channel lookup above keeps retrying until the video appears (review, 14 Sep 2026).
                st = "published"; p["status"] = st; p.setdefault("published_at", p["scheduled"]); changed = True
                p["note"] = "slot passed with no failure; GoHighLevel never updated its post status, no link available"
            if st == "published" and link:
                p["link"] = link; p.setdefault("published_at", dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")); changed = True
                if p["platform"] == "youtube" and not entry.get("youtube_link"): entry["youtube_link"] = link
                for f in LINK_FIELDS.get((p["platform"], p["clip"]), ()):
                    links.setdefault(f, link)                      # first account wins (the Runpreneur page before the profile)
                    clip_links.setdefault(p["clip"], {}).setdefault(f, link)
        complete = all(p.get("status") == "published" for p in posts.values()) and any(not k.startswith("youtube|") for k in posts) \
            and extras_done(entry)                         # the blog and podcast count too: 2056's record said Published with no podcast
        if links or (complete and not entry.get("record_published")):
            full = pc.find_by_name(pc.record_name(int(day), "Long Form Video"))
            fields = dict(links)
            if entry.get("youtube_link") and not full["fields"].get("Date Published (YT)"): fields["Date Published (YT)"] = dt.date.today().isoformat()
            if complete and full["fields"].get("Record Status") != STATUS_PUBLISHED:
                fields["Record Status"] = STATUS_PUBLISHED; fields["Date Published (Other)"] = dt.date.today().isoformat()
            if complete: entry["record_published"] = dt.date.today().isoformat(); changed = True
            if fields: watch._airtable("PATCH", watch.API + "/" + full["id"], {"fields": fields})
            for clip, cl in clip_links.items():
                if clip == "full": continue
                rec = pc.find_by_name(pc.record_name(int(day), CLIP_RECORD[clip]))
                if rec: watch._airtable("PATCH", watch.API + "/" + rec["id"], {"fields": {k: v for k, v in cl.items() if not k.startswith("Link of")}})
            if fields: print("episode %s: %s" % (day, ", ".join(sorted(fields))))
        for key in drop: posts.pop(key, None)
        if changed: save_state(state)
    said = studio_summary(_studio); _studio = None
    if said: print(said)
    if shares_left: print("publish sync: the run's time budget is used; the Facebook share check for %d episode(s) waits for the next run" % len(shares_left))


CHANNEL_NAMES = {("youtube", "full"): "YouTube full episode", ("youtube", "lfmd"): "YouTube Short",
                 ("facebook", "summary"): "Facebook page (teaser)", ("facebook", "lfmd"): "Facebook page (Learnings)",
                 ("instagram", "summary"): "Instagram (teaser)", ("instagram", "lfmd"): "Instagram (Learnings)",
                 ("threads", "summary"): "Threads (teaser)", ("threads", "lfmd"): "Threads (Learnings)",
                 ("linkedin", "summary"): "LinkedIn (teaser)", ("linkedin", "lfmd"): "LinkedIn (Learnings)",
                 ("tiktok", "summary"): "TikTok (teaser)", ("tiktok", "lfmd"): "TikTok (Learnings)"}


def published_rows(day, entry):
    """One row per destination for an episode: channel, account, state, when, link. The spine of the
    publishing report Kevin asked for (10 Sep 2026), built from what the engine actually did."""
    rows = []
    for key, p in sorted((entry.get("posts") or {}).items()):
        name = CHANNEL_NAMES.get((p.get("platform"), p.get("clip")), "%s (%s)" % (p.get("platform"), p.get("clip")))
        rows.append({"channel": name, "account": p.get("account", ""), "status": p.get("status", "?"),
                     "when": p.get("published_at") or p.get("scheduled") or "", "link": p.get("link") or "",
                     "route": p.get("route", "ghl")})
    blog = entry.get("blog") or {}
    if blog.get("url") or entry.get("blog_url"): rows.append({"channel": "Blog article", "account": "runpreneur.org.uk", "status": "published", "when": blog.get("at", ""), "link": blog.get("url") or entry.get("blog_url", ""), "route": "ghl"})
    pod = entry.get("podcast") or {}
    if pod: rows.append({"channel": "Spotify podcast", "account": "Runpreneur", "status": pod.get("status", "?"), "when": pod.get("shared_at", ""), "link": pod.get("link", ""), "route": "browser"})
    fb = entry.get("facebook_share") or {}
    if fb: rows.append({"channel": "Facebook profile (shared)", "account": "Kevin Brittain", "status": fb.get("status", "?"), "when": fb.get("shared_at", ""), "link": fb.get("post_url", ""), "route": "browser"})
    return rows


def published(day=0):
    state = load_state()
    days = [str(day)] if day else sorted([d for d in state if str(d).isdigit()], key=int)[-3:]
    for d in days:
        entry = state.get(d) or {}
        rows = published_rows(d, entry)
        print("episode %s: %d destination%s" % (d, len(rows), "" if len(rows) == 1 else "s"))
        for r in rows:
            print("  %-28s %-18s %-11s %-20s %s" % (r["channel"][:28], r["account"][:18], r["status"], r["when"], r["link"][:60]))


# THE CARD CLOSES WHEN THE EPISODE IS OUT (30 Sep 2026). Until 16 Sep the hand-back poll closed each approved episode
# card after "carrying it out". It was then stopped from touching episode cards (agent-dispatch own_go_signal: a
# headless run had broken two uploads) and nothing took over the close. Cards 2059-2077 sat open at "Today" for up to
# two weeks while every episode was live, and on 29 Sep the Task Manager read them as "approved but unpublished" and
# put 2059 back in Kevin's queue to approve again. The engine now closes its own card, once, when all seven sections
# are done, through agent-dispatch's `complete` so its gates (approval, blocker) still apply.
CARD_CLOSED_STATUSES = ("Completed", "Cancelled")     # agent-dispatch's two closed statuses (CLOSED_KEEPER_STATUSES)

# A REFUSAL SAYS WHAT IS WRONG ON ITS FIRST LINE (finding 20261013-phase-3-849). The close refusal was stored as
# out[-300:] and the report printed the last 120 characters of that, so a dispatch refusal — whose first line is the
# reason and whose remaining lines tell the AGENT what to run — reached every reader as a fragment of the instructions:
# on 11 Oct 2026 the publishing report read "content cards not closed: 2107 (since 2026-10-11:  --output-file <file>",
# which is the tail of a usage example and says nothing about why the card is open. Same lesson as the share-error
# head/tail fix of 19 Oct 2026 (see _share one above): take the HEAD of the message, never the tail.
_REFUSAL_NOISE_RE = re.compile(r"^(usage:|positional arguments|optional arguments|options:|[-{\[]|\w+\.py\s)", re.I)
_REFUSAL_PREFIX_RE = re.compile(r"^(?:[\w.\-/]+\.py\s*:\s*error\s*:\s*|(?:ERROR|REFUSED|FATAL)\s*[:—-]\s*)+", re.I)


def refusal_reason(out, limit=200):
    """The reason a refusal gives — its first real line, with the ERROR/usage scaffolding off."""
    for line in str(out or "").replace("\r", "\n").split("\n"):
        line = " ".join(line.split())
        if not line or _REFUSAL_NOISE_RE.match(line):
            continue
        line = _REFUSAL_PREFIX_RE.sub("", line).strip()
        if line:
            return line[:limit]
    return (" ".join(str(out or "").split()) or "no reason given")[:limit]
# A clip section with nothing in it is owed only when that clip was made: an episode with no diary section has no
# Learnings clip, so its Learnings, Short and share sections read "missing" for good (review, 30 Sep 2026).
CLIP_SECTIONS = {"YouTube Short": ("lfmd",), "Learnings clips": ("lfmd",), "Teaser clips": ("summary",), "Facebook share": ("summary", "lfmd")}


def owed_sections(entry, made):
    """section_status, with a clip section the episode never had read 'none' (not in this episode) instead of 'missing'.
    A clip was made when the render recorded its Drive link (`made(clip)`) or any post of it exists: 2054 and 2056
    were posted before links were recorded (review, 30 Sep 2026). One rule for the card closer, the hourly line and the
    Publishing page: on 2 Oct 2026 day 2082 had no diary section, the output gate said "no diary phrase spoken in this
    recording, so no clip (by design)", the card closer counted it finished, and the page still read "3 of 7
    sections, missing: YouTube Short, Learnings clips"."""
    posts = (entry.get("posts") or {}).values()
    was_made = lambda clip: made(clip) or any(p.get("clip") == clip for p in posts)
    s = section_status(entry)
    for section, clips in CLIP_SECTIONS.items():
        if s.get(section) == "missing" and not any(was_made(c) for c in clips): s[section] = "none"
    return s


def clip_made(day, clip, ledger):
    """Did the render make this clip, for the report's 'not in this episode'? A day the render ledger holds nothing
    for (or no ledger at all) is unknown, and unknown counts as made: a gap is never hidden (review, 3 Oct 2026)."""
    if not any(v.get("episode") == day for v in ledger.values()): return True
    return bool(output_link(day, clip, ledger))


def episode_finished(entry, made):
    """Out on every section it owes."""
    return all(v in ("done", "none") for v in owed_sections(entry, made).values())


def cards_to_close(state, cards, made=None):
    """(day, task) for every finished episode whose approved card is not closed yet."""
    if made is None:
        ledger = watch.load_ledger(); made = lambda day, clip: bool(output_link(day, clip, ledger))
    out = []
    for d, e in state.items():
        if not str(d).isdigit() or not isinstance(e, dict) or e.get("card_closed") or not e.get("posts"): continue
        c = cards.get(str(d)) or {}
        if c.get("verdict") != "approved" or not c.get("task"): continue
        if episode_finished(e, lambda clip, day=int(d): made(day, clip)): out.append((int(d), c["task"]))
    return sorted(out)


def card_status(task):
    s = watch._airtable("GET", approval.TASKS_API + "/" + task + "?returnFieldsByFieldId=true")["fields"].get(approval.TF["status"])
    return s.get("name") if isinstance(s, dict) else s


def dispatch(*args):
    r = subprocess.run([sys.executable, approval.DISPATCH] + list(args), capture_output=True, text=True, timeout=120)
    return r.returncode, (r.stdout + r.stderr).strip()


def mark_card(day, **keys):
    """Re-read the state, set only these keys on one episode, save. The loop is slow (two dispatch calls a card), so
    saving the copy read at the start could undo whatever another writer saved meanwhile (review, 30 Sep 2026)."""
    st = load_state(); e = st.setdefault(str(day), {})
    for k, v in keys.items():
        if v is None: e.pop(k, None)
        else: e[k] = v
    save_state(st)


def close_cards(dry_run=False, status_of=card_status, run=dispatch, made=None):
    state = load_state(); closed = 0
    for day, task in cards_to_close(state, approval.load_state(), made):
        entry = state[str(day)]
        try:
            status = status_of(task)
            if status in CARD_CLOSED_STATUSES:
                if not dry_run: mark_card(day, card_closed="already", card_close_refused=None)   # closed by hand: its date stays
                continue
            if dry_run:
                print("episode %d: card %s would close (out on every section it owes)" % (day, task)); continue
            code, out = run("complete", task)
            if code:
                # A refusal (approved with edits and no EDITS APPLIED mark, an open blocker, an escalation that wiped
                # the verdict) is tried every hour, flagged as an ERROR once, and named in the report until it clears.
                first = not entry.get("card_close_refused")
                mark_card(day, card_close_refused={"since": (entry.get("card_close_refused") or {}).get("since") or now_utc(), "why": refusal_reason(out, 300)})
                if first: print("ERROR: episode %d: card %s not closed (status %s): %s" % (day, task, status, refusal_reason(out, 300)))
                else: print("episode %d: card %s still not closed: %s" % (day, task, refusal_reason(out)), file=sys.stderr)
                continue
            mark_card(day, card_closed=now_utc(), card_close_refused=None); closed += 1
            print("episode %d: card %s closed" % (day, task))
        except (Exception, SystemExit) as ex:
            print("episode %d: card %s not checked this run (%s)" % (day, task, str(ex)[-200:]), file=sys.stderr); continue
        try:
            code, out = run("annotate", task, "--note", "Content Engine: episode %d is out on every section it owes (YouTube %s), so its card is closed."
                            % (day, entry.get("youtube_link") or "link not recorded"))
            if code: print("episode %d: card %s closed, but its note was not written: %s" % (day, task, out[-200:]), file=sys.stderr)
        except (Exception, SystemExit) as ex:
            print("episode %d: card %s closed, but its note was not written (%s)" % (day, task, str(ex)[-200:]), file=sys.stderr)
    print("card close: %d closed" % closed)

def report():
    days = approved_days()
    state = {k: v for k, v in load_state().items() if str(k).isdigit() and isinstance(v, dict)}   # episodes only: _cursor and held_posts live beside them
    print("content publishing mode: %s%s" % (mode().upper(), " (YouTube unlisted, socials as drafts; write 'live' to ~/.config/od/content_engine_mode to go live)" if mode() == "test" else ""))
    waiting = [d for d in days if not state.get(str(d), {}).get("posts")]
    scheduled = sum(1 for e in state.values() for p in e.get("posts", {}).values() if p.get("status") == "scheduled")
    failed = sum(1 for e in state.values() for p in e.get("posts", {}).values() if p.get("status") == "failed")
    ledger = watch.load_ledger()
    sections = {d: owed_sections(e, lambda clip, day=int(d): clip_made(day, clip, ledger)) for d, e in state.items() if e.get("posts")}
    complete = [d for d, s in sections.items() if all(v in ("done", "none") for v in s.values())]
    print("content publishing: %d approved episode%s not yet scheduled, %d posts scheduled, %d failed, %d of %d episodes complete (every section the episode has)" % (
        len(waiting), "" if len(waiting) == 1 else "s", scheduled, failed, len(complete), len(sections)))
    gaps = ["%s: %s" % (d, ", ".join("%s %s" % (k, v) for k, v in s.items() if v not in ("done", "none"))) for d, s in sorted(sections.items(), key=lambda x: int(x[0])) if d not in complete]
    print("content sections not done: %s" % ("none" if not gaps else "; ".join(gaps)))
    # No route filter here either: the old one hid every GoHighLevel upload from this line as well, so the
    # report read "every YouTube episode and Short On" while three of them had never been looked at (20 Sep 2026).
    waiting = []
    for d, e in state.items():
        if not str(d).isdigit() or not isinstance(e, dict): continue
        for k, p in (e.get("posts") or {}).items():
            if not (k.startswith("youtube|") and p.get("clip") in ("full", "lfmd") and p.get("status") == "published"): continue
            what = "Short" if p["clip"] == "lfmd" else "episode"
            if p.get("monetisation") not in MONETISED:
                waiting.append("%s %s (%s)" % (d, what, p.get("monetisation") or "not checked yet"))
            elif p["clip"] == "full" and p.get("midroll") not in MIDROLL_SETTLED:
                waiting.append("%s episode mid-roll (%s)" % (d, p.get("midroll") or "not checked yet"))
    unconfirmed = ["%s %s %s" % (d, p.get("platform"), p.get("clip")) for d, e in state.items() if str(d).isdigit() and isinstance(e, dict)
                   for p in (e.get("posts") or {}).values() if p.get("status") in ("creating", "unconfirmed")]
    print("content monetisation: %s" % ("every YouTube episode and Short On" if not waiting else "NOT On yet for " + ", ".join(sorted(waiting))))
    print("content posts to check once: %s" % ("none" if not unconfirmed else ", ".join(unconfirmed)))
    refused = ["%s (since %s: %s)" % (d, (e.get("card_close_refused") or {}).get("since", "")[:10], refusal_reason((e.get("card_close_refused") or {}).get("why", ""), 120))
               for d, e in sorted(state.items(), key=lambda x: int(x[0])) if e.get("card_close_refused") and not e.get("card_closed")]
    print("content cards not closed: %s" % ("none" if not refused else "; ".join(refused)))


def youtube_link():
    key, loc, user = _cfg()
    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, *a, **k): return None
    req = urllib.request.Request(GHL + "/social-media-posting/oauth/youtube/start?locationId=%s&userId=%s&reconnect=false" % (loc, user),
                                 headers={"Authorization": "Bearer " + key, "Version": "2021-07-28", "User-Agent": UA})
    try: r = urllib.request.build_opener(NoRedirect).open(req); print(r.headers.get("Location"))
    except urllib.error.HTTPError as e: print(e.headers.get("Location") or e.read().decode()[:300])


def _selftest_once_only():
    import contextlib
    with contextlib.redirect_stdout(sys.stderr):      # the test's own posting lines must not land in the JSON the suite reads
        return _selftest_once_only_body()


def _selftest_once_only_body():
    """A run killed half way through posting must never post a channel twice (Kevin, 13 Sep 2026). Runs the real
    schedule_stage and finish_extras against fakes: the first run is killed after two posts, the second run must
    create only the channels that were never started, the blog exactly once, and Spotify exactly once."""
    import copy as _copy, tempfile as _tf, types as _types
    g = globals(); saved = {k: g[k] for k in ("_cfg", "episode_files", "media_for", "mode", "youtube_direct_ready", "create_post", "approval", "watch", "run_spotify", "output_link", "is_png")}
    tmp = _tf.mkdtemp()
    def fake_files(day):
        out = {}
        for k, name in CLIP_FILES.items():
            path = os.path.join(tmp, name % day); open(path, "w").write("x"); out[k] = path
        return out
    class Killed(BaseException): pass          # what a SIGKILL or a lost Mac looks like to Python: nothing catches it
    calls = {"post": 0, "blog": 0, "spotify": 0}; kill_after = {"n": 2}
    def fake_create(body, brand="Runpreneur"):
        if kill_after["n"] is not None and calls["post"] >= kill_after["n"]: raise Killed()
        calls["post"] += 1; return "p%d" % calls["post"]
    state = {}
    disk = {"state": None}
    def save(): disk["state"] = _copy.deepcopy(state)
    try:
        g.update({"_cfg": lambda brand="Runpreneur": ("k", "loc", "user"), "episode_files": fake_files,
                  "output_link": lambda day, kind, ledger=None: None,       # never the real ledger or Drive in a selftest
                  "is_png": lambda path: True,                               # the fake thumbnail stands in for a real PNG
                  "media_for": lambda day, entry, kinds: {k: "https://cdn/%s" % k for k in kinds},
                  "mode": lambda: "live", "youtube_direct_ready": lambda: False, "create_post": fake_create,
                  "approval": _types.SimpleNamespace(append_note=lambda rec, line: line, load_state=lambda: {}),
                  "watch": _types.SimpleNamespace(_airtable=lambda *a, **k: {}, API="x"),
                  "run_spotify": lambda day, tid, plan, title, test, pod: (calls.__setitem__("spotify", calls["spotify"] + 1), pod.update(status="published"), "Spotify published")[2]})
        accts = {"facebook": [{"id": "fb", "name": "Runpreneur"}], "linkedin": [{"id": "lp", "name": "Runpreneur"}, {"id": "lk", "name": "Kevin Brittain"}],
                 "threads": [{"id": "th", "name": "runpreneur"}]}
        recs = {"Long Form Video": {"id": "recF", "fields": {"YouTube Copy": "Title: T\nDescription: D", "Blog Copy": "b", "Podcast Copy": "Title: P"}},
                "Short Form Video": {"id": "recS", "fields": {"Facebook Reels Copy": "fb", "LinkedIn Copy": "li", "Threads Copy": "th"}},
                "Learnings From My Diary": {"id": "recL", "fields": {"Facebook Post Copy": "fb2", "LinkedIn Copy": "li2", "Threads Copy": "th2"}}}
        entry = state.setdefault("9", {"youtube_link": "https://youtu.be/x"})
        try:
            schedule_stage(9, entry, recs, accts, 2, index=0, save=save)
            raise AssertionError("the first run should have been killed")
        except Killed:
            pass
        after_kill = disk["state"]["9"]["posts"]
        made_first = calls["post"]
        assert made_first == 2 and sum(1 for p in after_kill.values() if p.get("id")) == 2, after_kill
        creating = [k for k, p in after_kill.items() if p.get("status") == "creating"]
        assert len(creating) == 1, "the post in flight when the run died is on disk as creating: %s" % after_kill
        # second run, from what was on disk, with a working platform
        state.clear(); state.update(_copy.deepcopy(disk["state"])); entry = state["9"]; kill_after["n"] = None
        n = schedule_stage(9, entry, recs, accts, 2, index=0, save=save)
        total_channels = 2 * 4          # summary + lfmd on 4 accounts
        assert calls["post"] == total_channels - 1, "every channel posted once, the half-made one never again: %d posts" % calls["post"]
        assert entry["posts"][creating[0]]["status"] == "unconfirmed", "the half-made post is reported, not repeated"
        n2 = schedule_stage(9, entry, recs, accts, 2, index=0, save=save)
        assert n2 == 0 and calls["post"] == total_channels - 1, "a third run posts nothing"
        # extras: blog and Spotify once each, even when the run is repeated
        import blog as _blog
        bsaved = _blog.publish_blog
        # ensure_reading_time is stubbed too, and it is not decoration. The fake blog
        # marks the article PUBLISHED with a url and no read_time, which is exactly the
        # state that sends the REAL ensure_reading_time to GHL: post_id_for_slug pages
        # /blogs/posts/all over the network with the selftest's fake key. It failed
        # with a 404 and finish_extras swallowed it, so the selftest passed while
        # spending ~5s on three live HTTP calls — and failed the whole fixer gate
        # whenever the network or GHL misbehaved (finding 20260919-queue-fixer-555).
        # A selftest makes no network calls. Returning False is the honest stand-in:
        # the real call returns False whenever the reading time is not set yet.
        rtsaved = _blog.ensure_reading_time
        _blog.ensure_reading_time = lambda entry: False
        def fake_blog(day, full, e, thumb, link, test):
            calls["blog"] += 1; e["blog"] = {"id": "", "url": "https://runpreneur.org.uk/blog/b/t-day-9", "status": "PUBLISHED"}; return "", e["blog"]["url"]
        _blog.publish_blog = fake_blog
        try:
            import spotify as _sp
            wsaved = _sp.write_plan; _sp.write_plan = lambda *a, **k: ("/tmp/plan.json", "Episode 9 - P")
            try:
                for _ in range(3): finish_extras(9, entry, recs, False, save)
            finally:
                _sp.write_plan = wsaved
        finally:
            _blog.publish_blog = bsaved
        assert calls["blog"] == 1 and calls["spotify"] == 1, "blog and Spotify once each across three runs: %s" % calls
        # a run killed while the blog was being published leaves 'creating': the next run does not publish again
        e2 = {"youtube_link": "https://youtu.be/x", "blog": {"status": "creating"}, "podcast": {"status": "published"}}
        _blog.publish_blog = fake_blog
        try: finish_extras(9, e2, recs, False, lambda: None)
        finally: _blog.publish_blog = bsaved; _blog.ensure_reading_time = rtsaved
        assert calls["blog"] == 1, "a blog left creating by a killed run is never published a second time"
        assert definitely_not_created(SystemExit("GHL POST /x -> 422: bad")) and not definitely_not_created(SystemExit("GHL POST /x -> 502: gateway")) and not definitely_not_created(TimeoutError())
    finally:
        g.update(saved)
    return 1


def _selftest_placeholder_folder():
    """2074 and 2075 (28 Sep 2026): the render recorded every clip's Drive link, the day folder on this Mac was a Drive
    placeholder, and stage 2 booked nothing. Runs the real schedule_stage with no file in the folder: a clip with a
    recorded link is posted, a clip with neither link nor file (no diary section) is not."""
    import tempfile as _tf, contextlib as _cl, io as _io, types as _types, shutil
    g = globals(); names = ("_cfg", "episode_files", "output_link", "media_for", "mode", "create_post", "approval", "watch")
    saved = {k: g[k] for k in names}
    tmp = _tf.mkdtemp(); made = []
    links = {"summary": "https://drive.google.com/file/d/S/view", "lfmd": "https://drive.google.com/file/d/L/view"}
    try:
        g.update({"_cfg": lambda brand="Runpreneur": ("k", "loc", "user"),
                  "episode_files": lambda day: {k: os.path.join(tmp, name % day) for k, name in CLIP_FILES.items()},   # nothing on disk
                  "output_link": lambda day, kind, ledger=None: links.get(kind),
                  "media_for": lambda day, entry, kinds: {k: "https://cdn/%s" % k for k in kinds},
                  "mode": lambda: "live", "create_post": lambda body, brand="Runpreneur": made.append(body) or "p%d" % len(made),
                  "approval": _types.SimpleNamespace(append_note=lambda rec, line: line),                   # never the real record
                  "watch": _types.SimpleNamespace(_airtable=lambda *a, **k: {}, API="x")})
        accts = {"facebook": [{"id": "fb", "name": "Runpreneur"}]}
        recs = {"Long Form Video": {"id": "recF", "fields": {}},
                "Short Form Video": {"id": "recS", "fields": {"Facebook Reels Copy": "fb"}},
                "Learnings From My Diary": {"id": "recL", "fields": {"Facebook Post Copy": "fb2"}}}
        entry = {"youtube_link": "https://youtu.be/x"}
        with _cl.redirect_stdout(_io.StringIO()): n = schedule_stage(2074, entry, recs, accts, 2, index=0)
        assert n == 2 and sorted(p["clip"] for p in entry["posts"].values()) == ["lfmd", "summary"], \
            "a clip the render recorded is posted even when the Drive folder shows nothing: %s" % entry.get("posts")
        del links["lfmd"]; del made[:]; entry = {"youtube_link": "https://youtu.be/x"}
        with _cl.redirect_stdout(_io.StringIO()): n = schedule_stage(2074, entry, recs, accts, 2, index=0)
        assert n == 1 and [p["clip"] for p in entry["posts"].values()] == ["summary"], "no link and no file: no Learnings post"
    finally:
        g.update(saved); shutil.rmtree(tmp, ignore_errors=True)


def _selftest_one_episode_fails():
    """One episode's error does not stop the others (review, 29 Sep 2026): 2074 raises, 2076 is still worked, and the
    run still ends as a failure so the job reports it."""
    import types as _types, io as _io, contextlib as _cl
    g = globals()
    names = ("approved_days", "held_days", "accounts", "account_map", "load_state", "save_state", "bundle", "stage_for", "watch",
             "finish_extras", "extras_done", "mode", "fill_learnings")
    saved = {k: g[k] for k in names}
    worked = []
    def bundle_(day):
        if day == 2074: raise RuntimeError("Drive download failed: 404")
        return {"Long Form Video": {"id": "recF", "fields": {"Record Status": STATUS_APPROVED}}, "Short Form Video": None, "Learnings From My Diary": None}
    try:
        g.update({"approved_days": lambda: [2074, 2076], "held_days": lambda path=None: {}, "accounts": lambda brand="Runpreneur": [],
                  "account_map": lambda a: {"youtube": [{"id": "yt"}]}, "load_state": lambda: {"_cursor": 2076}, "save_state": lambda st: None,
                  "bundle": bundle_, "stage_for": lambda e, yt: "done", "watch": _types.SimpleNamespace(load_ledger=lambda: {}, gap_days=lambda path=None: set()),
                  "finish_extras": lambda day, *a, **k: worked.append(day), "extras_done": lambda e: False, "mode": lambda: "live",
                  "fill_learnings": lambda *a, **k: False})
        try:
            with _cl.redirect_stdout(_io.StringIO()), _cl.redirect_stderr(_io.StringIO()): run()
            raise AssertionError("a run with a failed episode must still end as a failure")
        except SystemExit as ex:
            assert "2074" in str(ex), ex
        assert worked == [2076], "the episode after the failed one is still worked: %s" % worked
    finally:
        g.update(saved)


def _selftest_never_waits():
    """2 Oct 2026, the real records: the cursor at 2080, 2081 sent back on 1 Oct, 2082 and 2083 approved the next
    morning and held behind it all day. Drives the real run() against fakes and proves both go to YouTube in number
    order, that 2081 goes once its own card is approved without pulling the cursor back, that an episode whose
    upload fails does not hold the one after it, and that a held day holds only itself. Nothing reaches Airtable,
    Drive, YouTube or GoHighLevel."""
    import types as _types, io as _io, contextlib as _cl
    g = globals()
    names = ("approved_days", "held_days", "accounts", "account_map", "load_state", "save_state", "bundle", "watch",
             "schedule_stage", "finish_extras", "mode", "fill_learnings")
    saved = {k: g[k] for k in names}
    booked, state = [], {CURSOR_KEY: 2080, "2080": {"youtube_link": "https://youtu.be/2080", "posts": {"youtube|full|yt": {}, "tiktok|summary|tt": {}}}}
    fails = set()
    def schedule_(day, entry, recs, am, st_no, dry_run=False, index=0, save=None):
        if day in fails and st_no == 1: raise RuntimeError("Drive download failed: 404")
        booked.append((day, st_no))
        if st_no == 1: entry.setdefault("posts", {})["youtube|full|yt"] = {"platform": "youtube", "clip": "full"}; entry["youtube_link"] = "https://youtu.be/%d" % day
        else: entry["posts"]["tiktok|summary|tt"] = {"platform": "tiktok", "clip": "summary"}
        return 1
    def go(approved, hold=None):
        del booked[:]
        g.update({"approved_days": lambda: sorted(approved), "held_days": lambda path=None: hold or {}})
        try:
            with _cl.redirect_stdout(_io.StringIO()), _cl.redirect_stderr(_io.StringIO()): run()
        except SystemExit:
            pass                                             # a run with a failed episode still ends as a failure
        return [d for d, st_no in booked if st_no == 1]
    try:
        g.update({"accounts": lambda brand="Runpreneur": [], "account_map": lambda a: {"youtube": [{"id": "yt"}]},
                  "load_state": lambda: state, "save_state": lambda st: None, "mode": lambda: "live",
                  "bundle": lambda day: {"Long Form Video": {"id": "recF", "fields": {"Record Status": STATUS_APPROVED}}, "Short Form Video": None, "Learnings From My Diary": None},
                  "watch": _types.SimpleNamespace(load_ledger=lambda: {"a": {"episode": 2081, "status": "rendered"}}, gap_days=lambda path=None: set()),
                  "schedule_stage": schedule_, "finish_extras": lambda *a, **k: [], "fill_learnings": lambda *a, **k: False})
        assert go({2080, 2082, 2083}) == [2082, 2083], "2082 and 2083 go while 2081 is sent back: %s" % booked
        assert booked == [(2082, 1), (2082, 2), (2083, 1), (2083, 2)] and state[CURSOR_KEY] == 2083, (booked, state[CURSOR_KEY])
        assert go({2080, 2081, 2082, 2083}) == [2081] and state[CURSOR_KEY] == 2083, "2081 goes once approved; a late day never pulls the cursor back: %s" % booked
        assert go({2080, 2081, 2082, 2083}) == [], "nothing goes to YouTube twice"
        fails.add(2084)
        assert go({2084, 2085}) == [2085] and state[CURSOR_KEY] == 2085, "an episode that fails to upload does not hold the next: %s" % booked
        assert "Drive download failed" in state["2084"]["not_published"]["why"], "the day that stopped says why on its own entry: %s" % state["2084"]
        fails.clear()
        assert go({2084, 2086, 2087}, hold={2086: "reinstate the clip"}) == [2084, 2087], "a held day holds only itself: %s" % booked
        assert "not_published" not in state["2084"], "the note goes the moment the day is on YouTube"
        # a gap day (Kevin's catch-up list) goes and never moves the cursor; a day already on YouTube above the cursor
        # (2194: posted before the run reached it) is neither uploaded again nor worked ahead of the run
        g["watch"] = _types.SimpleNamespace(load_ledger=lambda: {}, gap_days=lambda path=None: {1799})
        state["2194"] = {"youtube_link": "https://youtu.be/2194", "posts": {"youtube|full|yt": {}}}
        assert go({1799, 2194}) == [1799] and booked == [(1799, 1), (1799, 2)] and state[CURSOR_KEY] == 2087, (booked, state[CURSOR_KEY])
        # three days whose YouTube post is refused each run (stage 1 comes back truthy, nothing posted) must not use up
        # the run's limit: the day after them still goes, and each refused day says why
        g["watch"] = _types.SimpleNamespace(load_ledger=lambda: {}, gap_days=lambda path=None: set())
        real_schedule = g["schedule_stage"]
        g["schedule_stage"] = lambda day, entry, recs, am, st_no, dry_run=False, index=0, save=None: 1 if day in (2088, 2089, 2090) else real_schedule(day, entry, recs, am, st_no, dry_run, index, save)
        assert go({2088, 2089, 2090, 2091}) == [2091] and state[CURSOR_KEY] == 2091, "refused days do not starve the limit or move the cursor: %s %s" % (booked, state[CURSOR_KEY])
        assert all("refused" in state[str(d)]["not_published"]["why"] for d in (2088, 2089, 2090)), "each refused day says why"
        # with no YouTube account connected, a day above the cursor says so too (second review: it was skipped unsaid)
        g["schedule_stage"] = real_schedule; g["account_map"] = lambda a: {}
        assert go({2092}) == [] and state["2092"]["not_published"]["why"] == "no YouTube account is connected", state.get("2092")
    finally:
        g.update(saved)


def _selftest_time_budget():
    """18 Nov 2026: the daytime publisher held the job queue from 07:15 to past 10:00 and the 07:30 rent check gave up
    behind it. Each sync re-read every video not yet earning in YouTube Studio (121, about 71 s each, Studio unreadable).
    Drives the real sync() and run() against fakes (invented days and video ids, nothing reaches Studio, Airtable,
    Drive, YouTube or GoHighLevel) and proves: one sync makes at most MONETISE_PER_RUN Studio visits, never-read first,
    then the longest since read; it stops after MONETISE_UNREADABLE_STOP unreadable pages in a row; a read that raises
    is stamped so it cannot take the first slot of every run; consecutive runs reach every video in turn; and once the
    run's deadline has passed no Studio visit, Facebook share or new episode starts, while the episode in hand finishes."""
    import types as _types, io as _io, contextlib as _cl
    g = globals()
    names = ("load_state", "save_state", "_cfg", "youtube_truth", "prune_publish_cache", "share_to_facebook_profile",
             "spotify_link_due", "approved_days", "held_days", "accounts", "account_map", "bundle", "watch",
             "schedule_stage", "finish_extras", "mode", "fill_learnings")
    saved = {k: g[k] for k in names}
    saved_env = os.environ.pop("CE_PUBLISH_DEADLINE", None)
    saved_mod = sys.modules.get("youtube_studio")
    saved_approval, saved_midroll = approval.load_state, youtube_ads.midroll
    calls, shares, out = [], [], _io.StringIO()
    answer = {"res": {"status": "unknown", "error": "locator.waitFor: Timeout 60000ms exceeded."}}

    mids = []

    def monetise_(vid, certify_none=False):
        calls.append(vid)
        res = answer["seq"].pop(0) if answer.get("seq") else answer["res"]
        if answer.get("deadline_after") and len(calls) >= answer["deadline_after"]:
            os.environ["CE_PUBLISH_DEADLINE"] = str(time.time() - 1)     # the budget runs out during this visit
        if isinstance(res, BaseException): raise res
        return dict(res)

    def midroll_(ids):
        mids.extend(ids)
        if isinstance(answer.get("mid"), BaseException): raise answer["mid"]
        return {i: "on" for i in ids}

    def fresh():
        # 20 invented episodes, a long video and a Short each: 40 posts not earning. 3020 and 3019 were never read.
        st = {}
        for i, day in enumerate(range(3001, 3021)):
            posts = {}
            for clip in ("full", "lfmd"):
                p = {"platform": "youtube", "clip": clip, "route": "api", "status": "published",
                     "id": "v%s%09d" % ("f" if clip == "full" else "s", day), "monetisation": "unknown"}
                if day < 3019: p["monetisation_checked"] = "2026-11-%02dT%02d:00:00Z" % (1 + i // 12, (i * 2 + (clip == "lfmd")) % 24)
                posts["youtube|%s|yt" % clip] = p
            st[str(day)] = {"youtube_link": "https://youtu.be/vf%09d" % day, "posts": posts}
        return st

    def sync_(st):
        g["load_state"] = lambda: st
        del calls[:]; del shares[:]; del mids[:]
        with _cl.redirect_stdout(out), _cl.redirect_stderr(_io.StringIO()): sync()
        return list(calls)

    try:
        sys.modules["youtube_studio"] = _types.SimpleNamespace(monetise=monetise_)
        approval.load_state = lambda: {}
        youtube_ads.midroll = midroll_
        g.update({"save_state": lambda st: None, "_cfg": lambda brand="Runpreneur": ("k", "loc", "user"),
                  "youtube_truth": lambda st: {}, "prune_publish_cache": lambda st, now=None, root=None: [],
                  "share_to_facebook_profile": lambda day, entry, st, clip="summary": shares.append((day, clip)) and False,
                  "spotify_link_due": lambda pod, now=None: False})

        # Studio answers nothing (18 Nov 2026): three unreadable pages, then the sweep stops; never-read go first
        st = fresh(); seen = sync_(st)
        assert seen == ["vf000003019", "vs000003019", "vf000003020"], "3 visits, never-read first, then stop: %s" % seen
        assert "stopped: 3 Studio pages in a row could not be read" in out.getvalue(), out.getvalue()[-300:]
        assert len(shares) == 40, "the Facebook share check still runs for every episode inside the budget"

        # Studio signed out (16 Oct to 18 Nov 2026): the first page names the sign-in, and no second visit is made
        answer["res"] = {"status": "unknown", "signed_out": True,
                         "error": "SIGN-IN NEEDED studio.youtube.com: Studio sent the robot to Google sign-in (/v3/signin/confirmidentifier)"}
        st = fresh(); seen = sync_(st)
        assert seen == ["vf000003019"], "one visit, then stop: %s" % seen
        assert "(stopped: %s)" % STUDIO_SIGNED_OUT in out.getvalue() and "monetisation unknown (%s)" % STUDIO_SIGNED_OUT in out.getvalue(), out.getvalue()[-400:]
        assert "SIGN-IN NEEDED" in st["3019"]["posts"]["youtube|full|yt"].get("monetisation_error", ""), "the reason is on the post"

        # Studio readable but every video still 'Checking': six posts a run, oldest first, and seven runs reach all 40
        answer["res"] = {"status": "Checking"}
        st = fresh(); reached = []
        for n in range(7):
            seen = sync_(st)
            assert len(seen) == min(MONETISE_PER_RUN, 40 - len(reached)), "run %d visited %d: %s" % (n + 1, len(seen), seen)
            reached += seen
        assert len(reached) == 40 and len(set(reached)) == 40, "every video gets a turn, none twice: %d %d" % (len(reached), len(set(reached)))
        assert reached[:6] == ["vf000003019", "vs000003019", "vf000003020", "vs000003020", "vf000003001", "vs000003001"], reached[:6]
        assert reached[6:8] == ["vf000003002", "vs000003002"], "then the longest since read: %s" % reached[6:8]
        assert sync_(st) == [], "nothing is read again inside the six-hour recheck"

        # a read that raises is stamped and counted as unreadable, so it cannot hold the first slot of every run
        answer["res"] = SystemExit("studio read failed: Extra data: line 2 column 1 (char 197)")
        st = fresh(); seen = sync_(st)
        assert len(seen) == MONETISE_UNREADABLE_STOP, seen
        p = st["3019"]["posts"]["youtube|full|yt"]
        assert p.get("monetisation_checked") and "Extra data" in p.get("monetisation_error", ""), p

        # unreadable pages count IN A ROW: a readable one between them resets the count
        answer["seq"] = [{"status": "unknown"}, {"status": "unknown"}, {"status": "Checking"},
                         {"status": "unknown"}, {"status": "unknown"}, {"status": "unknown"}]
        st = fresh(); seen = sync_(st)
        assert len(seen) == MONETISE_PER_RUN, "two unreadable, one readable, three unreadable: all six visits made: %s" % seen
        answer.pop("seq", None)

        # the deadline passes during the Studio pass: no visit starts after it
        answer["res"] = {"status": "Checking"}; answer["deadline_after"] = 2
        st = fresh(); seen = sync_(st)
        assert len(seen) == 2, "the visit in hand finishes, no new one starts: %s" % seen
        answer.pop("deadline_after", None); os.environ.pop("CE_PUBLISH_DEADLINE", None)

        # a switch read that comes back On is followed by its mid-roll in the same slot, Shorts have none
        answer["res"] = {"status": "On"}
        st = fresh(); seen = sync_(st)
        assert len(seen) == MONETISE_PER_RUN and mids == ["vf000003019", "vf000003020", "vf000003001"], (seen, mids)
        # videos already earning with mid-roll unsettled: the mid-roll visits are capped by the plan too
        st = fresh()
        for day in range(3001, 3011):
            st[str(day)]["posts"]["youtube|full|yt"].update({"monetisation": "On", "monetisation_checked": "2026-11-17T00:00:00Z"})
            st[str(day)]["posts"]["youtube|lfmd|yt"].update({"monetisation": "On", "monetisation_checked": "2026-11-17T00:00:00Z"})
        for day in range(3011, 3021): del st[str(day)]
        seen = sync_(st)
        assert seen == [] and len(mids) == MONETISE_PER_RUN, "ten mid-rolls due, six this run: %s" % mids
        # a mid-roll call that raises is stamped and counted as unreadable, so the next run moves on to others
        answer["mid"] = SystemExit("mid-roll run failed: watchdog")
        st = fresh()
        for day in range(3001, 3021):
            st[str(day)]["posts"]["youtube|full|yt"].update({"monetisation": "On", "monetisation_checked": "2026-11-17T00:00:00Z"})
            st[str(day)]["posts"]["youtube|lfmd|yt"].update({"monetisation": "On", "monetisation_checked": "2026-11-17T00:00:00Z"})
        first = sync_(st) or list(mids)
        assert len(first) == MONETISE_UNREADABLE_STOP, first
        assert all(st[str(int(v[2:]))]["posts"]["youtube|full|yt"].get("midroll_checked") for v in first), "each failed mid-roll is stamped"
        second = sync_(st) or list(mids)
        assert len(second) == MONETISE_UNREADABLE_STOP and not set(first) & set(second), "the next run reaches other videos: %s %s" % (first, second)
        answer.pop("mid", None)

        # no plan means no visit: monetise_long_video called outside sync() never opens Studio
        answer["res"] = {"status": "On"}
        st = fresh(); del calls[:]
        assert g["_studio"] is None, "sync() clears its plan when it ends"
        monetise_long_video("3019", st["3019"]); assert calls == [], calls

        # the deadline has passed: no Studio visit and no Facebook share starts
        os.environ["CE_PUBLISH_DEADLINE"] = str(time.time() - 1)
        st = fresh(); assert sync_(st) == [] and shares == [], (calls, shares)
        assert "time budget is used" in out.getvalue()
        os.environ["CE_PUBLISH_DEADLINE"] = "not a number"
        assert budget_left() is None and not out_of_time(), "an unreadable deadline is no deadline; the queue ceiling still holds"
        os.environ.pop("CE_PUBLISH_DEADLINE", None)

        # run(): the budget runs out while the first episode is being published. It finishes; the second never starts.
        booked = []
        def schedule_(day, entry, recs, am, st_no, dry_run=False, index=0, save=None):
            booked.append((day, st_no))
            if st_no == 1:
                entry.setdefault("posts", {})["youtube|full|yt"] = {"platform": "youtube", "clip": "full"}
                entry["youtube_link"] = "https://youtu.be/%d" % day
                os.environ["CE_PUBLISH_DEADLINE"] = str(time.time() - 1)     # the budget is used up during this upload
            else:
                entry["posts"]["tiktok|summary|tt"] = {"platform": "tiktok", "clip": "summary"}
            return 1
        rstate = {CURSOR_KEY: 3000}
        g.update({"approved_days": lambda: [3001, 3002, 3003], "held_days": lambda path=None: {},
                  "accounts": lambda brand="Runpreneur": [], "account_map": lambda a: {"youtube": [{"id": "yt"}]},
                  "load_state": lambda: rstate, "mode": lambda: "live",
                  "bundle": lambda day: {"Long Form Video": {"id": "recF", "fields": {"Record Status": STATUS_APPROVED}}, "Short Form Video": None, "Learnings From My Diary": None},
                  "watch": _types.SimpleNamespace(load_ledger=lambda: {}, gap_days=lambda path=None: set()),
                  "schedule_stage": schedule_, "finish_extras": lambda *a, **k: [], "fill_learnings": lambda *a, **k: False})
        with _cl.redirect_stdout(out), _cl.redirect_stderr(_io.StringIO()): run()
        assert booked == [(3001, 1)], "the upload in hand finishes; its socials and the next episode wait: %s" % booked
        assert "episode 3002 and the ones after it wait for the next hourly run" in out.getvalue(), out.getvalue()[-300:]
        os.environ["CE_PUBLISH_DEADLINE"] = str(time.time() + 1800)
        del booked[:]
        with _cl.redirect_stdout(out), _cl.redirect_stderr(_io.StringIO()): run()
        assert booked == [(3001, 2), (3002, 1)], "the next run takes 3001's socials first, then 3002, in order: %s" % booked
    finally:
        g.update(saved); g["_studio"] = None
        approval.load_state, youtube_ads.midroll = saved_approval, saved_midroll
        if saved_mod is None: sys.modules.pop("youtube_studio", None)
        else: sys.modules["youtube_studio"] = saved_mod
        os.environ.pop("CE_PUBLISH_DEADLINE", None)
        if saved_env is not None: os.environ["CE_PUBLISH_DEADLINE"] = saved_env


# The refusal agent-dispatch's MINOR-EDITS GATE really prints, word for word, and the one that held 2107's card open
# since 11 Oct 2026. Its first line is the reason; everything under it tells the AGENT what to run.
REAL_EDITS_REFUSAL = (
    "ERROR: refusing to complete rec2061 \u2014 Kevin approved it WITH EDITS and no edit was applied.\n"
    "       He asked for: Still need to work a little bit on the stabilisation of the editing, but this is just "
    "about passable, so we'll let this one through. We just need to check this again in future.\n"
    "       Apply it to the Agent Output, then run:\n"
    "         python3 scripts/agent-dispatch.py revise rec2061 --output-file <file>\n"
    "       and carry out the REVISED text. Completing without it sends the version he asked to change.")


def _selftest_refusal_reason():
    """Back-test of finding 20261013-phase-3-849: the tail of this refusal is a fragment of a usage example."""
    assert REAL_EDITS_REFUSAL[-300:][-120:].strip().startswith("--output-file"), "the old tail really did land here"
    r = refusal_reason(REAL_EDITS_REFUSAL)
    assert r == "refusing to complete rec2061 \u2014 Kevin approved it WITH EDITS and no edit was applied.", r
    assert refusal_reason("usage: agent-dispatch.py [-h] {add,close}\n  -h, --help\nagent-dispatch.py: error: invalid choice: 'nope'") \
        == "invalid choice: 'nope'", "argparse's usage block is not a reason"
    assert refusal_reason("REFUSED: an open BLOCKER sits on this task") == "an open BLOCKER sits on this task"
    assert refusal_reason("") == "no reason given" and refusal_reason(None) == "no reason given"
    assert refusal_reason("  \n\n  HTTP 422 Unprocessable Entity  ") == "HTTP 422 Unprocessable Entity"
    assert len(refusal_reason("x" * 500, 120)) == 120, "a long single-line reason is cut from the front"


def _selftest_close_cards():
    """30 Sep 2026: 2059-2077 were live on all seven sections and their approved cards sat open at "Today" for up to
    two weeks, so the Task Manager asked Kevin to approve 2059 again. Drives close_cards end to end on fakes."""
    import types as _types, io as _io, contextlib as _cl, copy as _copy
    def out_everywhere(diary=True):
        posts = {"youtube|full|yt": {"platform": "youtube", "clip": "full", "status": "published"},
                 "facebook|summary|fb": {"platform": "facebook", "clip": "summary", "status": "published"}}
        e = {"posts": posts, "youtube_link": "https://youtu.be/x", "blog": {"url": "https://b"}, "podcast": {"status": "published"},
             "facebook_share": {"status": "shared"}}
        if diary:
            posts.update({"youtube|lfmd|yt": {"platform": "youtube", "clip": "lfmd", "status": "published"},
                          "facebook|lfmd|fb": {"platform": "facebook", "clip": "lfmd", "status": "published"}})
            e["facebook_share_lfmd"] = {"status": "shared"}
        return e
    part = out_everywhere(); part["posts"]["facebook|lfmd|fb"]["status"] = "scheduled"          # a Learnings post not out yet
    old = out_everywhere(); del old["posts"]["youtube|lfmd|yt"]                    # 2054's shape: Learnings posted, no link recorded, Short missing
    disk = {"_cursor": 2079, "2059": out_everywhere(), "2060": out_everywhere(), "2061": out_everywhere(), "2078": part,
            "2062": out_everywhere(), "2063": out_everywhere(), "2064": dict(out_everywhere(), card_closed="2026-09-29T10:00:00Z"),
            "2065": out_everywhere(diary=False), "2066": out_everywhere(diary=False), "2067": out_everywhere(), "2068": out_everywhere(),
            "2054": old}
    cards = {str(d): {"task": "rec%d" % d, "verdict": "approved"} for d in range(2059, 2069)}
    cards["2078"] = {"task": "rec2078", "verdict": "approved"}; cards["2062"]["verdict"] = "changes"; cards["2054"] = {"task": "rec2054", "verdict": "approved"}
    made = lambda day, clip: not ((day == 2065 and clip == "lfmd") or day == 2054)   # 2065: no diary section; 2066's clip made, never posted
    assert cards_to_close(disk, cards, made) == [(d, "rec%d" % d) for d in (2059, 2060, 2061, 2063, 2065, 2067, 2068)], cards_to_close(disk, cards, made)
    status = {"rec2059": "Today", "rec2060": "Completed", "rec2061": "Approval", "rec2063": "Today", "rec2065": "Today", "rec2067": "Cancelled", "rec2068": "Today"}
    calls = []
    def run_(*args):
        calls.append(args)
        if args[:2] == ("complete", "rec2063"): disk["2078"]["fill_attempts"] = 1   # another writer, mid-run
        if args[:2] == ("complete", "rec2061"): return 1, REAL_EDITS_REFUSAL
        if args[:2] == ("annotate", "rec2068"): return 1, "HTTP 422"
        return 0, "{}"
    g = globals(); saved = {k: g[k] for k in ("load_state", "save_state", "approval")}
    saves = []
    def quiet(**kw):
        o, e = _io.StringIO(), _io.StringIO()
        with _cl.redirect_stdout(o), _cl.redirect_stderr(e): close_cards(made=made, run=run_, **kw)
        return o.getvalue(), e.getvalue()
    try:
        # Separate copies, as on disk: a save of the copy read at the start would undo the writer above.
        def save_(st): saves.append(1); disk.clear(); disk.update(_copy.deepcopy(st))
        g.update({"load_state": lambda: _copy.deepcopy(disk), "save_state": save_,
                  "approval": _types.SimpleNamespace(load_state=lambda: cards)})
        quiet(dry_run=True, status_of=status.get)
        assert calls == [] and saves == [] and not any("card_closed" in disk[d] for d in ("2059", "2060", "2067")), "a dry run closes nothing and saves nothing"
        out, err = quiet(status_of=status.get)
        completes = [a[1] for a in calls if a[0] == "complete"]
        assert completes == ["rec2059", "rec2061", "rec2063", "rec2065", "rec2068"], "only open cards of finished, approved episodes are completed: %s" % completes
        assert saves, "each close is saved"
        assert disk["2060"]["card_closed"] == "already" and disk["2067"]["card_closed"] == "already", "a Completed or Cancelled card keeps its own status and date"
        assert disk["2065"]["card_closed"].endswith("Z"), "an episode with no diary section closes on the sections it has"
        assert "card_closed" not in disk["2066"], "a Learnings clip that was made but never posted keeps the card open"
        assert "card_closed" not in disk["2061"] and "WITH EDITS" in disk["2061"]["card_close_refused"]["why"], "a refused close is recorded, never as closed"
        why = disk["2061"]["card_close_refused"]["why"]
        assert why.startswith("refusing to complete rec2061") and "--output-file" not in why, \
            "the REASON is stored, never the tail of the instructions under it: %r" % why
        assert "--output-file" not in out and "WITH EDITS" in out, "the ERROR line says why, not how to run revise: %s" % out
        assert out.count("ERROR: episode 2061") == 1, "a refusal is flagged as an ERROR the first time: %s" % out
        assert "2068" in err and "note was not written" in err and disk["2068"]["card_closed"].endswith("Z"), "a failed note is said, and the card still counts as closed"
        assert "card_closed" not in disk["2078"] and "card_closed" not in disk["2062"], "an episode not out everywhere, or not approved, stays open"
        assert "card_closed" not in disk["2054"], "a clip posted before links were recorded is still owed its Short"
        assert disk["2078"].get("fill_attempts") == 1, "a close never undoes what another writer saved meanwhile"
        disk["2061"]["card_close_refused"]["since"] = since = "2026-09-29T08:00:00Z"
        notes = [a for a in calls if a[0] == "annotate"]
        assert [a[1] for a in notes] == ["rec2059", "rec2063", "rec2065", "rec2068"] and "https://youtu.be/x" in notes[0][3], notes
        calls.clear()
        out, err = quiet(status_of=status.get)
        assert [a[1] for a in calls if a[0] == "complete"] == ["rec2061"], "a closed card is never completed twice: %s" % calls
        assert "ERROR:" not in out and "still not closed" in err, "a standing refusal is flagged once, then named each hour without a new alarm"
        assert disk["2061"]["card_close_refused"]["since"] == since, "a standing refusal keeps the time it started"
        def boom_first(task):
            if task == "rec2059": raise RuntimeError("Airtable 503")
            return "Today"
        disk["2059"].pop("card_closed"); calls.clear()
        out, err = quiet(status_of=boom_first)
        assert "card_closed" not in disk["2059"] and "not checked this run" in err, "an unreadable card is left for next hour"
        assert [a[1] for a in calls if a[0] == "complete"] == ["rec2061"], "the card after an unreadable one is still worked: %s" % calls
    finally:
        g.update(saved)


def _selftest_spotify_hold_card():
    """finding 20261119-agent-dispatch-1380: a podcast retry held on an unreadable Spotify list never counted as an
    attempt, so no card ever came. Drives the REAL finish_extras on fakes (no Spotify, Drive, GoHighLevel or Airtable):
    a hold under 48 h raises nothing, a hold at 48 h raises exactly one task, a later hold raises no second, a list that
    reads again clears held_since, and (review of PR 1076, S2) a second episode held while that task is open joins it
    instead of raising another. Returns what it saw, for tests/content-engine-spotify-hold-card.test.js."""
    import types as _types, io as _io, contextlib as _cl, tempfile as _tf, blog as _blog
    g = globals()
    names = ("STATE", "SPOTIFY_HOLDS", "media_for", "episode_files", "fetch_readable", "full_from_drive", "is_png", "run_spotify",
             "card_task", "raise_spotify_hold_card", "open_spotify_hold_task", "held_episodes")
    saved = {k: g[k] for k in names}
    saved_rt, saved_sp = _blog.ensure_reading_time, sys.modules.get("spotify")
    tmp = _tf.mkdtemp(); media = os.path.join(tmp, "full.mp4"); open(media, "w").write("x")
    for d in (2300, 2301, 2302, 2303): open(os.path.join(tmp, "spotify_plan_%d.json" % d), "w").write("{}")   # an earlier attempt left its plan: the retry looks first
    listing = {"seen": ("missing", "the episodes list is not readable (signed out)")}
    cards, uploads, board = [], [], {"open": None}
    def fake_raise(days, since, why, earlier=None):
        cards.append({"days": list(days), "why": why, "earlier": earlier}); board["open"] = "recFAKEHOLD%d" % len(cards); return board["open"]
    sp = _types.SimpleNamespace(PODCAST_FORMAT="video", verify_published=lambda title, tries=1: listing["seen"],
                                write_plan=lambda day, up, copy, link, test, d, thumb=None: (os.path.join(d, "spotify_plan_%d.json" % day), "Episode %d - T" % day))
    g.update({"STATE": os.path.join(tmp, "publishing.json"), "SPOTIFY_HOLDS": os.path.join(tmp, "spotify_hold_cards.json"),
              "media_for": lambda day, entry, kinds: {},
              "episode_files": lambda day: {"full": media, "podcast": media, "thumb": media},
              "fetch_readable": lambda day, kind, ledger=None, download=None: media, "full_from_drive": lambda day, work=None: None,
              "is_png": lambda p: True, "card_task": lambda day, full: "recFAKECARD",
              "run_spotify": lambda *a, **k: uploads.append(a[0]) or "spotify upload",
              "raise_spotify_hold_card": fake_raise, "open_spotify_hold_task": lambda: board["open"],
              "held_episodes": lambda state=None: [2300, 2301]})
    _blog.ensure_reading_time = lambda entry: False; sys.modules["spotify"] = sp
    seen = {}
    def hold_run(entry, day=2300):
        with _cl.redirect_stdout(_io.StringIO()) as out, _cl.redirect_stderr(_io.StringIO()):
            finish_extras(day, entry, {"Long Form Video": {"id": "recX", "fields": {"Podcast Copy": "c"}}}, False, lambda: None)
        return out.getvalue()
    def ago(h): return (dt.datetime.now(dt.timezone.utc) - dt.timedelta(hours=h)).strftime("%Y-%m-%dT%H:%M:%SZ")
    try:
        e = {"youtube_link": "https://youtu.be/x", "blog": {"url": "u"}, "podcast": {"status": "failed", "upload_attempts": 1}}
        hold_run(e); pod = e["podcast"]
        seen["first_hold"] = {"status": pod["status"], "held_since": bool(_parse_utc(pod.get("held_since"))), "cards": len(cards), "attempts": pod["upload_attempts"]}
        pod["held_since"] = ago(47); hold_run(e)
        seen["under_48h_cards"] = len(cards)
        pod["held_since"] = ago(48.1); out = hold_run(e)
        seen["at_48h"] = {"cards": len(cards), "held_card": pod.get("held_card"), "says": "ERROR: episode 2300" in out,
                          "names": cards[0]["days"] if cards else None, "why": (cards[0]["why"] if cards else None)}
        pod["held_since"] = ago(200); hold_run(e)
        seen["second_hold_cards"] = len(cards)
        # S2: a second episode held 49 h while the task is still open joins it; no second task
        e3 = {"youtube_link": "https://youtu.be/x", "blog": {"url": "u"}, "podcast": {"status": "failed", "upload_attempts": 1, "held_since": ago(49)}}
        hold_run(e3, 2301)
        seen["second_episode"] = {"cards": len(cards), "held_card": e3["podcast"].get("held_card"),
                                  "record": load_spotify_holds(g["SPOTIFY_HOLDS"]).get("recFAKEHOLD1", {}).get("days")}
        seen["uploads_while_held"] = len(uploads)
        listing["seen"] = ("missing", "title not in the first page of episodes")            # the list reads again
        pod["status"] = "failed"; hold_run(e)
        seen["after_read"] = {"held_since": "held_since" in pod, "held_card": "held_card" in pod, "uploads": len(uploads)}
        listing["seen"] = ("missing", "the episodes list is not readable (signed out)")
        # the task was closed: a new hold past 48 h raises a new one
        board["open"] = None
        e4 = {"youtube_link": "https://youtu.be/x", "blog": {"url": "u"}, "podcast": {"status": "failed", "upload_attempts": 1, "held_since": ago(60)}}
        hold_run(e4, 2301)
        seen["after_close"] = {"cards": len(cards), "held_card": e4["podcast"].get("held_card")}
        # MUST FIX case A: the task the episode is on is CLOSED while the list is still unreadable: a new one
        e5 = {"youtube_link": "https://youtu.be/x", "blog": {"url": "u"}, "podcast": {"status": "failed", "upload_attempts": 1,
                                                                                     "held_since": ago(80), "held_card": "recFAKEHOLD2"}}
        hold_run(e5, 2302)
        seen["control_still_open"] = {"cards": len(cards), "held_card": e5["podcast"]["held_card"]}      # recFAKEHOLD2 open: nothing new
        board["open"] = None
        hp = g["SPOTIFY_HOLDS"]; h = load_spotify_holds(hp); h[SPOTIFY_HOLD_LAST_RAISE] = ago(25); save_spotify_holds(h, hp)   # the last raise a day ago
        hold_run(e5, 2302)
        seen["closed_still_held"] = {"cards": len(cards), "held_card": e5["podcast"]["held_card"], "names_closed": cards[-1]["earlier"]}
        # A task closed EVERY HOUR for 10 hours: one new task, naming the closed one; 25 hours on, the next (review of PR 1076)
        t0 = dt.datetime.now(dt.timezone.utc); hp2 = os.path.join(tmp, "holds_hourly.json"); before = len(cards)
        save_spotify_holds({SPOTIFY_HOLD_LAST_RAISE: ago(30)}, hp2)
        p7 = {"held_since": ago(60), "held_card": "recCLOSED0"}
        for hr in range(10):
            board["open"] = None                                      # whatever task it is on was closed this hour
            spotify_hold_check(2304, p7, t0 + dt.timedelta(hours=hr), fake_raise, lambda: board["open"], [2304], hp2)
        ten = {"cards": len(cards) - before, "names_closed": cards[-1]["earlier"], "on_record": 2304 in load_spotify_holds(hp2)[p7["held_card"]]["days"]}
        board["open"] = None
        spotify_hold_check(2304, p7, t0 + dt.timedelta(hours=25), fake_raise, lambda: board["open"], [2304], hp2)
        seen["closed_hourly"] = dict(ten, after_24h=len(cards) - before, next_names=cards[-1]["earlier"])
        # MUST FIX case B: the list reads (the upload goes ahead and fails), then reads unreadable again past 48 h
        listing["seen"] = ("missing", "title not in the first page of episodes")
        hold_run(e5, 2302)
        seen["read_clears"] = {k: k in e5["podcast"] for k in ("held_since", "held_card")}
        listing["seen"] = ("missing", "the episodes list is not readable (signed out)")
        e5["podcast"].update({"status": "failed", "held_since": ago(50)})
        board["open"] = None
        hold_run(e5, 2302)
        seen["held_again"] = {"cards": len(cards), "held_card": e5["podcast"].get("held_card")}
        # S3: the open-task read fails six hours in a row: ONE ERROR line at the sixth; a good read resets the count
        g["open_spotify_hold_task"] = lambda: (_ for _ in ()).throw(SystemExit("task read CONTROL failed"))
        e6 = {"youtube_link": "https://youtu.be/x", "blog": {"url": "u"}, "podcast": {"status": "failed", "upload_attempts": 1, "held_since": ago(60)}}
        alarms = [hold_run(e6, 2303).count("ERROR: the Spotify hold task could not be read") for _ in range(8)]
        reads = load_spotify_holds(g["SPOTIFY_HOLDS"]).get(SPOTIFY_HOLD_READS, {}).get("failed")
        g["open_spotify_hold_task"] = lambda: board["open"]
        hold_run(e6, 2303)
        seen["read_alarm"] = {"alarms": alarms, "count": reads, "reset": SPOTIFY_HOLD_READS not in load_spotify_holds(g["SPOTIFY_HOLDS"]),
                              "cards": len(cards), "held_card": e6["podcast"].get("held_card")}
        e2 = {"youtube_link": "https://youtu.be/x", "blog": {"url": "u"}, "podcast": {"status": "failed", "upload_attempts": 1, "held_since": ago(60)}}
        board["open"] = None
        g["raise_spotify_hold_card"] = lambda days, since, why, earlier=None: (_ for _ in ()).throw(SystemExit("gate down"))
        hold_run(e2)
        seen["gate_down"] = {"held_card": e2["podcast"].get("held_card"), "status": e2["podcast"]["status"]}
    finally:
        g.update(saved); _blog.ensure_reading_time = saved_rt
        if saved_sp is not None: sys.modules["spotify"] = saved_sp
        else: sys.modules.pop("spotify", None)
    assert seen["first_hold"] == {"status": "failed", "held_since": True, "cards": 0, "attempts": 1}, seen
    assert seen["under_48h_cards"] == 0, seen
    assert seen["at_48h"] == {"cards": 1, "held_card": "recFAKEHOLD1", "says": True, "names": [2300, 2301],
                              "why": "the episodes list is not readable (signed out)"}, seen
    assert seen["second_hold_cards"] == 1 and seen["uploads_while_held"] == 0, seen
    assert seen["second_episode"] == {"cards": 1, "held_card": "recFAKEHOLD1", "record": [2300, 2301]}, "one sign-out, one task: %s" % seen
    assert seen["after_read"] == {"held_since": False, "held_card": False, "uploads": 1}, "a list that reads ends the hold and its task link: %s" % seen
    assert seen["after_close"] == {"cards": 2, "held_card": "recFAKEHOLD2"}, seen
    assert seen["control_still_open"] == {"cards": 2, "held_card": "recFAKEHOLD2"}, "its task still open: no second task: %s" % seen
    assert seen["closed_still_held"] == {"cards": 3, "held_card": "recFAKEHOLD3", "names_closed": "recFAKEHOLD2"}, "task closed, still held: a new task naming it: %s" % seen
    assert seen["closed_hourly"] == {"cards": 1, "names_closed": "recCLOSED0", "on_record": True, "after_24h": 2, "next_names": "recFAKEHOLD4"}, \
        "closed every hour: one new task in 24 hours, then the next: %s" % seen
    assert seen["read_clears"] == {"held_since": False, "held_card": False}, seen
    assert seen["held_again"] == {"cards": 6, "held_card": "recFAKEHOLD6"}, "held again after a read: its own task: %s" % seen
    assert seen["read_alarm"] == {"alarms": [0, 0, 0, 0, 0, 1, 0, 0], "count": 8, "reset": True, "cards": 6, "held_card": "recFAKEHOLD6"}, seen
    assert seen["gate_down"] == {"held_card": None, "status": "failed"}, "a refused gate is retried next hour, never recorded as raised: %s" % seen
    return seen


def _selftest_fill_learnings():
    """A rebuilt Learnings clip reaches the socials and the Short once it exists, for a Published record too (21 Sep
    2026: 1841's record was Published, run() skipped it before the fill, so its rebuilt clip could never go out).
    Drives the real run() and fill_learnings against fakes; nothing reaches Airtable, Drive or GoHighLevel."""
    import types as _types, io as _io, contextlib as _cl
    g = globals()
    names = ("approved_days", "held_days", "accounts", "account_map", "load_state", "save_state", "bundle", "stage_for", "watch",
             "output_link", "schedule_stage", "finish_extras", "extras_done", "mode")
    saved = {k: g[k] for k in names}
    sched, extras = [], []
    teaser = [False, False]          # [teaser clip rendered, teaser copy written]
    def run_once(status, entry):
        state = {"_cursor": 2061, "1841": entry}
        g.update({"approved_days": lambda: [1841], "held_days": lambda path=None: {}, "accounts": lambda brand="Runpreneur": [],
                  "account_map": lambda a: {"youtube": [{"id": "yt"}]}, "load_state": lambda: state, "save_state": lambda st: None,
                  "bundle": lambda day: {"Long Form Video": {"id": "recF", "fields": {"Record Status": status}},
                                         "Short Form Video": {"fields": {"TikTok Copy": "t"}} if teaser[1] else None,
                                         "Learnings From My Diary": {"fields": {"TikTok Copy": "y"}}},
                  "stage_for": lambda e, yt: "done", "watch": _types.SimpleNamespace(load_ledger=lambda: {}, gap_days=lambda path=None: {1841}),
                  "output_link": lambda day, kind, ledger=None: None if kind == "summary" and not teaser[0] else "https://drive/%s" % kind,
                  "schedule_stage": lambda day, e, recs, am, st_no, dry_run=False, index=0, save=None: sched.append((day, st_no)) or 2,
                  "finish_extras": lambda *a, **k: extras.append(a[0]), "extras_done": lambda e: True, "mode": lambda: "live"})
        with _cl.redirect_stdout(_io.StringIO()): run()
        return state["1841"]
    try:
        e = run_once(STATUS_PUBLISHED, {"youtube_link": "https://youtu.be/x"})
        assert sched == [(1841, 2)] and e["fill_attempts"] == 1, (sched, e)
        for _ in range(4): run_once(STATUS_PUBLISHED, e)
        assert len(sched) == REPLACE_ATTEMPTS and e["fill_attempts"] == REPLACE_ATTEMPTS, "tried at most REPLACE_ATTEMPTS times, then left"
        del sched[:]
        run_once(STATUS_APPROVED, {"youtube_link": "https://youtu.be/x"})
        assert sched == [(1841, 2)], "the publishable path fills the same way"
        del sched[:]
        run_once(STATUS_PUBLISHED, {"youtube_link": "https://youtu.be/x", "posts": {"youtube|lfmd|a": {"platform": "youtube", "clip": "lfmd", "status": "published"},
                 "facebook|lfmd|b": {"platform": "facebook", "clip": "lfmd", "status": "published"}}})
        assert sched == [], "nothing missing: nothing scheduled"
        teaser[0] = True             # 2069 (24 Sep 2026): the teaser rendered, its posts were never made, the record is Published
        run_once(STATUS_PUBLISHED, {"youtube_link": "https://youtu.be/x", "posts": {"youtube|lfmd|a": {"platform": "youtube", "clip": "lfmd", "status": "published"},
                 "facebook|lfmd|b": {"platform": "facebook", "clip": "lfmd", "status": "published"}}})
        assert sched == [], "a rendered teaser with no copy: nothing to post, no attempt spent (2069, 24 Sep 2026)"
        teaser[1] = True
        run_once(STATUS_PUBLISHED, {"youtube_link": "https://youtu.be/x", "posts": {"youtube|lfmd|a": {"platform": "youtube", "clip": "lfmd", "status": "published"},
                 "facebook|lfmd|b": {"platform": "facebook", "clip": "lfmd", "status": "published"}}})
        assert sched == [(1841, 2)], "a rendered teaser with copy and no posts is filled on a Published record"
        del sched[:]; teaser[0] = teaser[1] = False
        g["output_link"] = lambda day, kind, ledger=None: None
        assert not fill_learnings(1841, {"youtube_link": "y"}, {}, {}, "done", {}, {1841}, {"_cursor": 2061}, lambda: None), "no rebuilt clip yet: nothing to post"
        # 24 Sep 2026: copy holding a session's close-out block is never posted, on any path (the 2070 podcast was
        # being retried hourly with "CLOSE-OUT ... Safe to close? Yes" in its Spotify description)
        del sched[:]; del extras[:]
        leaked = {"Long Form Video": {"id": "recF", "fields": {"Record Status": STATUS_PUBLISHED, "Podcast Copy": "Day 2070.\n\n---\n\nCLOSE-OUT\nSafe to close? Yes"}},
                  "Short Form Video": None, "Learnings From My Diary": None}
        for status in (STATUS_PUBLISHED, STATUS_APPROVED):
            leaked["Long Form Video"]["fields"]["Record Status"] = status
            g["bundle"] = lambda day: leaked
            g["extras_done"] = lambda e: False
            with _cl.redirect_stderr(_io.StringIO()) as err, _cl.redirect_stdout(_io.StringIO()): run()
            assert sched == [] and extras == [], (status, sched, extras)
            assert "NOT published: session text in Long Form Video Podcast Copy" in err.getvalue(), err.getvalue()
    finally:
        g.update(saved)


def selftest():
    os.environ.pop("CE_PUBLISH_DEADLINE", None)     # a deadline left in the caller's shell would stop the run() checks
    ent_h = {"youtube_link": "y", "blog": {"url": "u"}, "podcast": {"status": "failed", "upload_attempts": 3, "error": "Timeout"}}
    import io as _io3, contextlib as _cl3, blog as _blog3
    # 29 Sep 2026: unfaked, this check fetched 2070's real podcast from Drive and uploaded it to GoHighLevel with curl on
    # every selftest run (5-8 s, over the test limit). The media upload and the blog's reading-time call are faked.
    real_mf, real_rt = globals()["media_for"], _blog3.ensure_reading_time
    globals()["media_for"] = lambda day, entry, kinds: {}; _blog3.ensure_reading_time = lambda entry: False
    try:
        with _cl3.redirect_stderr(_io3.StringIO()), _cl3.redirect_stdout(_io3.StringIO()):
            finish_extras(2070, ent_h, {"Long Form Video": {"id": "recX", "fields": {}}}, False, lambda: None)
    finally:
        globals()["media_for"], _blog3.ensure_reading_time = real_mf, real_rt
    assert ent_h["podcast"]["status"] == "held" and "Untitled draft" in ent_h["podcast"]["note"], ent_h["podcast"]
    assert slot_iso(dt.date(2026, 9, 4), (6, 0)) == "2026-09-04T05:00:00Z", "BST: 06:00 London is 05:00 UTC"
    assert slot_iso(dt.date(2026, 12, 4), (6, 0)) == "2026-12-04T06:00:00Z", "GMT: the same wall clock"
    t, b = youtube_parts("SEO Title: Running Off-Road at Pace (Day 2195)\n\nDescription: Day 2195 body.\n\nHashtags: #a #b", 2195)
    assert t == "Running Off-Road at Pace (Day 2195)" and b.startswith("Day 2195 body.") and "#a #b" in b and "SEO Title" not in b, (t, b)
    assert youtube_parts("", 7)[0] == "Diary of a Runpreneur, Day 7" and len(youtube_parts("SEO Title: " + "x" * 200, 1)[0]) == 100
    assert with_youtube_link("Watch full YT video here 👉 [ADD YOUTUBE LINK]\n#a", "https://youtu.be/x") == "Watch full YT video here 👉 https://youtu.be/x\n#a"
    assert with_youtube_link("no line", "https://youtu.be/x").endswith("Watch the full episode: https://youtu.be/x")
    assert placeholder_left("see [ADD YOUTUBE LINK] here") == "[ADD YOUTUBE LINK]" and placeholder_left("[LINK]") == "[LINK]"
    assert placeholder_left("fine copy [2026] #tag") is None and placeholder_left(with_youtube_link("x [ADD YOUTUBE LINK]", "https://youtu.be/a")) is None
    accts = [{"id": "fb", "platform": "facebook", "type": "page", "active": True, "name": "Runpreneur"}, {"id": "fbx", "platform": "facebook", "type": "page", "active": False, "name": "old"},
             {"id": "tw", "platform": "twitter", "type": "profile", "active": True, "name": "x"}, {"id": "li", "platform": "linkedin", "type": "page", "active": True, "name": "Runpreneur"},
             {"id": "tt", "platform": "tiktok", "type": "profile", "active": True, "name": "tt"}, {"id": "yt", "platform": "youtube", "type": "profile", "active": True, "name": "yt"}]
    am = account_map(accts)
    assert set(am) == {"facebook", "linkedin", "tiktok", "youtube"} and [a["id"] for a in am["facebook"]] == ["fb"], "expired rows and X never get a post"
    e = {}; assert stage_for(e, False) == "wait-youtube-account" and stage_for(e, True) == "youtube"
    e = {"posts": {"youtube|full|yt": {"status": "scheduled"}}}; assert stage_for(e, True) == "wait-youtube-link"
    e["youtube_link"] = "https://youtu.be/x"; assert stage_for(e, True) == "socials"
    e["posts"]["tiktok|summary|tt"] = {}; assert stage_for(e, True) == "done"
    spec = CHANNELS["youtube"]["posts"][0]
    b = build_post("youtube", accts[5], spec, "desc", "https://cdn/full.mp4", "https://cdn/t.png", "2026-09-04T05:00:00Z", "u1", 2195, "Title")
    assert b["youtubePostDetails"] == {"title": "Title", "privacyLevel": "public", "type": "video"} and b["media"][0]["thumbnail"] == "https://cdn/t.png"
    assert b["status"] == "scheduled" and b["scheduleDate"] == "2026-09-04T05:00:00Z" and b["accountIds"] == ["yt"] and b["userId"] == "u1"
    tt = build_post("tiktok", accts[4], CHANNELS["tiktok"]["posts"][0], "c", "https://cdn/s.mp4", None, "x", "u1", 1)
    assert tt["tiktokPostDetails"]["privacyLevel"] == "PUBLIC_TO_EVERYONE" and "thumbnail" not in tt["media"][0]
    fb = build_post("facebook", accts[0], CHANNELS["facebook"]["posts"][0], "c", "https://cdn/s.mp4", None, "x", "u1", 1, status="draft")
    assert fb["type"] == "reel" and fb["facebookPostDetails"] == {"type": "reel"} and "scheduleDate" not in fb
    assert all(spec["field"] in dict(pc.TYPES[spec["record"]]["sections"]).values() for c in CHANNELS.values() for spec in c["posts"]), "every copy field exists on its record type"
    sh = CHANNELS["youtube-short"]["posts"][0]; assert sh["clip"] == "lfmd" and sh["yt_type"] == "short" and CHANNELS["youtube-short"]["stage"] == 2
    bs = build_post("youtube", accts[5], sh, "desc", "https://cdn/l.mp4", None, "x", "u1", 1, "Short title"); assert bs["youtubePostDetails"]["type"] == "short"
    assert staggered((6, 0), 0) == (6, 0) and staggered((6, 0), 1) == (12, 0) and staggered((6, 0), 2) == (18, 0) and staggered((17, 0), 2) == (5, 0)
    t = dt.datetime(2026, 9, 9, 8, 30, tzinfo=LONDON)
    assert when_for("youtube", "full", 0, t) == "2026-09-09T07:45:00Z", "06:00 has passed at 08:30: fifteen minutes from now, same day"
    assert when_for("linkedin", "summary", 0, t) == "2026-09-09T11:00:00Z" and when_for("tiktok", "lfmd", 0, t) == "2026-09-09T18:30:00Z"
    assert when_for("facebook", "summary", 1, t) == "2026-09-09T13:30:00Z", "second episode of the day two hours later"
    # 2 Oct 2026: an approved day never waits for another. 2081 sent back (so not in the approved set), 2082 and 2083
    # approved: both are ready, lowest first. A day with a YouTube post already is not ready again.
    booked = {"posts": {"youtube|full|yt": {"status": "scheduled"}}}
    assert ready_to_publish({CURSOR_KEY: 2080, "2080": booked}, {2083, 2082, 2080}) == [2082, 2083], "approved days go in number order, past a day that is not ready"
    assert ready_to_publish({CURSOR_KEY: 2083, "2082": booked, "2083": booked}, {2081, 2082, 2083}) == [2081], "the day left behind goes when its own card is approved"
    assert ready_to_publish({CURSOR_KEY: 2080}, set()) == []
    gaps = {1799, 1808, 1841}
    # 15 Sep 2026: 2194/2196 were held for order but their socials went out, because only the YouTube stage checked it
    so = {CURSOR_KEY: 2056, "2194": {"youtube_link": "https://youtu.be/x"}}
    assert ahead_of_order(2194, gaps, so) and not ahead_of_order(2056, gaps, so) and not ahead_of_order(2055, gaps, so) and not ahead_of_order(1841, gaps, so)
    import inspect; rsrc = inspect.getsource(run)
    assert 'if stage != "youtube" and ahead_of_order(day, gaps, state)' in rsrc, "the socials, blog and podcast wait for the order too"
    assert rsrc.index("ahead_of_order(day, gaps, state)") < rsrc.index("schedule_stage("), "the order check comes before anything is booked"
    # the seven sections: 2056 on 15 Sep 2026 had every post out, no podcast and no confirmed share
    e2056 = {"posts": {"youtube|full|y": {"platform": "youtube", "clip": "full", "status": "published"},
                       "youtube|lfmd|y": {"platform": "youtube", "clip": "lfmd", "status": "published"},
                       "facebook|summary|f": {"platform": "facebook", "clip": "summary", "status": "published"},
                       "facebook|lfmd|f": {"platform": "facebook", "clip": "lfmd", "status": "published"}},
             "blog": {"url": "https://runpreneur.org.uk/blog/b/x"}, "facebook_share": {"status": "page-post-not-found"}}
    s = section_status(e2056)
    assert s == {"YouTube episode": "done", "YouTube Short": "done", "Teaser clips": "done", "Learnings clips": "done", "Blog": "done",
                 "Podcast": "missing", "Facebook share": "pending"}, s
    assert not extras_done(e2056) and extras_done({**e2056, "podcast": {"status": "published"}})
    assert section_status({"posts": {"facebook|summary|f": {"platform": "facebook", "clip": "summary", "status": "scheduled"}}})["Teaser clips"] == "pending"
    assert section_status({})["Learnings clips"] == "missing", "no Learnings post at all is missing, not done (1841)"
    assert "extras_done(entry)" in rsrc and "STATUS_PUBLISHED" in rsrc, "a Published record with its podcast missing still gets the retry"
    ssrc = inspect.getsource(share_to_facebook_profile)
    assert '"unconfirmed" and fb.get("post_url")' in ssrc and 'reshared_at' in ssrc, "an unconfirmed share is re-checked and re-pressed once"
    # A failed share is final for PRESSING and loud for SAYING (finding 20261019-phase-3-986). Driven, not grepped:
    # a source grep is what let the silent return survive, and it would have passed on the broken behaviour too.
    import io as _io, contextlib as _cl
    _ent = {"facebook_share": {"status": "failed", "error": "403:13 at async withPage"},
            "posts": {"facebook|summary|f": {"platform": "facebook", "clip": "summary", "status": "published"}}}
    _err = _io.StringIO()
    with _cl.redirect_stderr(_err):
        _acted = share_to_facebook_profile(2119, _ent, {}, clip="summary")
    assert _acted is False, "a failed share is never pressed a third time"
    assert "FAILED" in _err.getvalue() and "403:13" in _err.getvalue() and "retry-share --day 2119" in _err.getvalue(), \
        "and it says so every run, with the reason and the way to retry it: %r" % _err.getvalue()
    _done = {"facebook_share": {"status": "shared"}}
    _err2 = _io.StringIO()
    with _cl.redirect_stderr(_err2): share_to_facebook_profile(2119, _done, {}, clip="summary")
    assert _err2.getvalue() == "", "a share that worked says nothing: %r" % _err2.getvalue()
    # the reason is kept from the FRONT of the message, where it lives, not the tail of the stack trace
    _long = "Share control not found on the reel page\n    at async withPage (agent-browser.js:1024:12)\n    at async main (agent-browser.js:3400:17)"
    assert share_error_text(Exception(_long)).startswith("Share control not found on the reel page"), share_error_text(Exception(_long))
    assert share_error_text(Exception("")) == "no reason recorded"
    assert len(share_error_text(Exception("x" * 900))) <= 300
    assert 'dest + ".part"' in inspect.getsource(full_from_drive), "a stopped Drive copy must never be uploaded as the episode"
    # 16-17 Sep 2026: what YouTube says decides, not the record an interrupted upload left behind
    now = dt.datetime(2026, 9, 17, 8, 0, tzinfo=dt.timezone.utc)
    adopted = {"started": "2026-09-16T14:14:28Z", "adopted": "2026-09-16T15:39:55Z"}
    assert youtube_verdict(adopted, {"privacy": "public", "upload": "processed", "seconds": 266}, now) == "published", "public and processed is out (2058 full)"
    assert youtube_verdict(adopted, {"privacy": "public", "upload": "uploaded", "processing": "processing", "seconds": 0}, now) == "broken", "never finished arriving (2058 Short)"
    assert youtube_verdict({"started": "2026-09-17T07:30:00Z"}, {"privacy": "private", "upload": "uploaded", "seconds": 0}, now) is None, "still uploading: leave it"
    assert youtube_verdict(adopted, None, now) is None and youtube_verdict(adopted, {"privacy": "private", "upload": "processed", "seconds": 60}, now) is None
    import tempfile, shutil as _shu
    tdir = tempfile.mkdtemp(); real_files, real_cache = globals()["episode_files"], globals()["PUBLISH_CACHE"]
    good = os.path.join(tdir, "Episode_2058_Thumbnail.png"); open(good, "wb").write(b"PNG" * 100)
    globals()["episode_files"] = lambda d: {"thumb": good, "full": os.path.join(tdir, "absent_full.mp4")}
    globals()["PUBLISH_CACHE"] = os.path.join(tdir, "cache")
    try:
        fetched = []
        led = {"e": {"episode": 2058, "role": "episode", "outputs": {"full": "https://drive.google.com/file/d/1AbC_x-9/view"}}}
        assert fetch_readable(2058, "thumb", led, download=lambda fid, dest: fetched.append(fid)) == good and fetched == [], "no Drive link for this kind: the folder path"
        def dl(fid, dest): fetched.append(fid); open(dest, "wb").write(b"x" * 10)
        import io as _io, contextlib as _cl
        with _cl.redirect_stdout(_io.StringIO()): got = fetch_readable(2058, "full", led, download=dl)   # its log line must not reach the selftest JSON
        assert fetched == ["1AbC_x-9"] and got.startswith(globals()["PUBLISH_CACHE"]) and os.path.getsize(got) == 10, (fetched, got)
        assert fetch_readable(2058, "full", led, download=dl) == got and fetched == ["1AbC_x-9"], "fetched once, then the local copy"
        assert fetch_readable(2058, "full", {}, download=dl).endswith("absent_full.mp4"), "no Drive link: the caller's own check decides"
        # 735/737 (3 Oct 2026): a re-render records a NEW Drive file; the copy of the old render must not be used
        def dl_new(fid, dest): fetched.append(fid); open(dest, "wb").write(b"y" * 7)
        led2 = {"e": {"episode": 2058, "role": "episode", "outputs": {"full": "https://drive.google.com/file/d/2NeW_re-cut/view"}}}
        with _cl.redirect_stdout(_io.StringIO()) as said: again = fetch_readable(2058, "full", led2, download=dl_new)
        assert again == got and fetched == ["1AbC_x-9", "2NeW_re-cut"] and os.path.getsize(again) == 7, ("re-render refetched", fetched)
        assert "replaces the copy of an earlier render" in said.getvalue(), said.getvalue()
        assert fetch_readable(2058, "full", led2, download=dl_new) == got and fetched[-1] == "2NeW_re-cut" and len(fetched) == 2, "the new copy is reused"
        os.remove(got + ".driveid")                                       # a copy cached before this rule: no id on record
        with _cl.redirect_stdout(_io.StringIO()): fetch_readable(2058, "full", led2, download=dl_new)
        assert len(fetched) == 3 and open(got + ".driveid").read() == "2NeW_re-cut", "a copy with no id on record is fetched once more"
        # review, 4 Oct 2026: a render that fell back to the mounted folder may keep the Drive id; its new stamp still refetches
        led3 = {"e": dict(led2["e"], rendered="2026-10-04T01:00:00")}
        with _cl.redirect_stdout(_io.StringIO()): fetch_readable(2058, "full", led3, download=dl_new)
        assert len(fetched) == 4 and open(got + ".driveid").read() == "2NeW_re-cut 2026-10-04T01:00:00", "same id, newer render: refetched"
        # a half copy of THIS render resumes; a half copy of another render is thrown away first
        led4 = {"e": dict(led3["e"], rendered="2026-10-05T01:00:00")}
        seen = []
        def dl_part(fid, dest): seen.append(os.path.exists(dest)); open(dest, "ab").write(b"z")
        open(got + ".part", "wb").write(b"half"); open(got + ".part.driveid", "w").write("2NeW_re-cut 2026-10-05T01:00:00")
        with _cl.redirect_stdout(_io.StringIO()): fetch_readable(2058, "full", led4, download=dl_part)
        assert seen == [True] and open(got, "rb").read() == b"halfz", "this render's half copy is resumed"
        led5 = {"e": dict(led3["e"], rendered="2026-10-06T01:00:00")}
        open(got + ".part", "wb").write(b"old"); open(got + ".part.driveid", "w").write("2NeW_re-cut 2026-10-05T01:00:00")
        with _cl.redirect_stdout(_io.StringIO()): fetch_readable(2058, "full", led5, download=dl_part)
        assert seen == [True, False] and open(got, "rb").read() == b"z", "another render's half copy is thrown away"
    finally:
        globals()["episode_files"], globals()["PUBLISH_CACHE"] = real_files, real_cache; _shu.rmtree(tdir)
    asrc = inspect.getsource(adopt_youtube); assert "broken_uploads" in asrc, "a video judged broken is never adopted again"
    _selftest_fill_learnings()
    rs = inspect.getsource(run); assert "REPLACE_ATTEMPTS" in rs and 'b["replaced"] = now_utc(); b["by"]' in rs, "replaced only when a new video exists, at most three tries"
    ss = inspect.getsource(sync); assert "if hidden:" in ss, "a broken video is replaced only after it is hidden"
    assert '(p.get("thumb") is False or (p.get("adopted") and "thumb" not in p))' in ss, "old videos keep their thumbnails"
    tmpc = tempfile.mkdtemp(); os.makedirs(os.path.join(tmpc, "2057")); os.makedirs(os.path.join(tmpc, "2059"))
    st_c = {"2057": {"posts": {"youtube|full|y": {"clip": "full", "status": "published", "published_at": "2026-09-10T05:00:00Z"}}},
            "2059": {"posts": {"youtube|full|y": {"clip": "full", "status": "scheduled"}}}}
    assert prune_publish_cache(st_c, now=dt.datetime(2026, 9, 17, 8, 0, tzinfo=dt.timezone.utc), root=tmpc) == ["2057"] and os.path.isdir(os.path.join(tmpc, "2059")), "old published days go, unpublished stay"
    _shu.rmtree(tmpc)
    ys2 = inspect.getsource(youtube_direct)
    assert "thumbnail=None, srt=None" in ys2 and ys2.index("youtube_api.upload(") < ys2.index("set_thumbnail(") < ys2.index("add_captions("), "the video is recorded even when the thumbnail or captions call fails"
    import tempfile as _tf
    hf = os.path.join(_tf.mkdtemp(), "hold"); open(hf, "w").write("2060 Learnings clip missed; rebuild before publishing\n# note\n2061\n")
    assert held_days(hf) == {2060: "Learnings clip missed; rebuild before publishing", 2061: ""} and held_days(hf + "x") == {}
    assert "days = [d for d in days if d not in hold]" in inspect.getsource(run), "a held day never publishes"
    fsrc = inspect.getsource(finish_extras)
    assert fsrc.index("spotify.verify_published(ptitle") < fsrc.index("run_spotify(day"), "a retried podcast looks at Spotify before it uploads"
    # 15 Sep 2026: a media upload that raises SystemExit must not end the hourly run (1841's mp3 did, hourly)
    real_media, real_files, real_drive = globals()["media_for"], globals()["episode_files"], globals()["full_from_drive"]
    real_fetch, real_run_spotify = globals()["fetch_readable"], globals()["run_spotify"]
    def boom(day, entry, kinds): raise SystemExit("media upload failed for Ep1841_Podcast.mp3: ")
    def no_browser(*a, **k): raise AssertionError("a selftest reached the Spotify browser lane")
    globals()["media_for"] = boom; globals()["episode_files"] = lambda day: {k: "/nonexistent/%s" % k for k in ("full", "podcast", "thumb")}
    globals()["full_from_drive"] = lambda day, work=None: None      # never the network in a selftest
    # 15-17 Sep 2026: this test reached the real Drive API, the attachments folder and the Spotify browser lane, and
    # left two empty "Day 1841" drafts on Spotify. Every outside call is faked here.
    globals()["fetch_readable"] = lambda day, kind, ledger=None, download=None: "/nonexistent/%s" % kind
    globals()["run_spotify"] = no_browser
    try:
        ent = {"youtube_link": "https://youtu.be/x", "blog": {"url": "https://runpreneur.org.uk/blog/b/y"}}
        out = finish_extras(1841, ent, {"Long Form Video": {"id": "recX", "fields": {}}}, True, lambda: None)
        assert out == [] and "media upload failed" in ent["podcast"]["audio_error"], ent
    finally:
        globals()["media_for"], globals()["episode_files"], globals()["full_from_drive"] = real_media, real_files, real_drive
        globals()["fetch_readable"], globals()["run_spotify"] = real_fetch, real_run_spotify
    src = inspect.getsource(sync); assert "import platform_copy" not in src, "sync must use the module-level pc: an import inside the function made pc a local and crashed every sync (10 Sep 2026, 07:15)"
    assert 'if not str(day).isdigit() or not isinstance(entry, dict): continue' in src, "sync skips the cursor and the held posts"
    assert not moves_cursor(1799, gaps) and moves_cursor(2054, gaps)
    assert "twitter" not in CHANNELS
    assert "YouTube Link" in LINK_FIELDS[("youtube", "full")] and "TikTok Link" in LINK_FIELDS[("tiktok", "summary")] and "Facebook Post Link" in LINK_FIELDS[("facebook", "summary")]
    assert "LinkedIn Link" in LINK_FIELDS[("linkedin", "summary")] and "Threads Link" in LINK_FIELDS[("threads", "summary")], "the fields Ericamae's pages read"
    assert CLIP_FILES["podcast"] == "Ep%d_Podcast.mp3"
    import inspect as _i3; src3 = _i3.getsource(finish_extras); assert 'run_spotify(day, card_task(day, full)' in src3, "Spotify is gated on the approval CARD, never the episode record (14 Sep 2026)"
    import inspect as _i2; src2 = _i2.getsource(schedule_stage); assert "youtube_direct_ready()" in src2 and src2.index("youtube_direct_ready()") < src2.index("create_post(body)"), "the API route is tried before GoHighLevel"
    ys = _i2.getsource(youtube_direct); assert 'fetch_readable(day, clip)' in ys and '"_srt"' in ys and 'privacy="unlisted" if test else "private"' in ys and "publish_at=None if test else when" in ys
    ss = _i2.getsource(sync); assert 'p.get("route") == "api"' in ss and 'p["status"] = "published"' in ss, "API uploads flip to published on their slot without asking GoHighLevel"
    import inspect as _i
    assert "share_to_facebook_profile(day, entry, state, clip=clip)" in _i.getsource(sync) and "signin-needed" in _i.getsource(share_to_facebook_profile), "the profile share runs from sync, on the page post, and waits for sign-in"
    # Kevin, 20 Sep 2026: the page publishes two posts a day and only the summary ever reached his profile
    assert set(FB_SHARES) == {"summary", "lfmd"} and FB_SHARES["summary"]["key"] == "facebook_share", "both page posts are shared, and the summary keeps the original state key"
    assert FB_SHARES["lfmd"]["key"] != FB_SHARES["summary"]["key"] and FB_SHARES["lfmd"]["field"] == "Facebook Post Copy", "the Learnings post has its own state and its own copy field"
    # both posts publish as reels on the page, so both are found on the same list (checked live 20 Sep 2026:
    # the page timeline exposes no post links at all, while /reels carries both a day)
    assert not any("timeline" in v for v in FB_SHARES.values()), "there is one list, and it is the reels list"
    assert set(FB_SHARES["lfmd"]) == set(FB_SHARES["summary"]) == {"key", "record", "field"}
    assert "for clip in FB_SHARES" in _i.getsource(sync), "sync shares every configured page post, not just the first"
    # catching up is paced: twelve missing Learnings shares must not land on Kevin's profile at once
    now_t = dt.datetime(2026, 9, 20, 12, 0, tzinfo=dt.timezone.utc)
    fresh = {"scheduled": "2026-09-20T09:00:00Z"}
    old_post = {"scheduled": "2026-09-11T09:00:00Z"}
    assert not is_catchup(fresh, now_t) and is_catchup(old_post, now_t), "today's episode is never held; last week's is"
    assert not is_catchup({}, now_t), "a post with no time is treated as today's, never silently deferred"
    # ONLY a catch-up spends the catch-up budget. Counting every share froze the queue: today's episode
    # presses two of its own, which filled a budget of two, so no catch-up could ever fire again.
    st = {"2060": {"facebook_share": {"shared_at": "2026-09-20T08:00:00Z", "catchup": True},
                   "facebook_share_lfmd": {"shared_at": "2026-09-20T08:30:00Z", "catchup": True}},
          "2059": {"facebook_share": {"shared_at": "2026-09-19T08:00:00Z", "catchup": True}}, "_cursor": 2061}
    assert catchups_pressed_today(st, now_t) == 2 and FB_CATCHUP_PER_DAY == 2, "both clips count toward the day's pace"
    today_own = {"2061": {"facebook_share": {"shared_at": "2026-09-20T09:00:00Z", "catchup": False},
                          "facebook_share_lfmd": {"shared_at": "2026-09-20T09:05:00Z", "catchup": False}}}
    assert catchups_pressed_today(today_own, now_t) == 0, "today's own episode never spends the catch-up budget"
    assert catchups_pressed_today({"2059": {"facebook_share": {"shared_at": "rubbish", "catchup": True}}}, now_t) == 0, "an unreadable stamp never blocks the pace"
    # an episode with no Learnings post on the page is not an episode missing a share (1841, 20 Sep 2026)
    only_summary = {"posts": {"facebook|summary|f": {"platform": "facebook", "clip": "summary", "status": "published"}},
                    "facebook_share": {"status": "shared"}, "facebook_share_lfmd": {}}
    assert section_status(only_summary)["Facebook share"] == "done", "a clip the page never carried is not counted"
    assert section_status({"posts": {}})["Facebook share"] == "missing", "no Facebook post at all is still missing"
    ssrc3 = _i.getsource(share_to_facebook_profile)
    assert 'fb["status"] = "queued"' in ssrc3 and ssrc3.index("is_catchup(post)") < ssrc3.index("run_plan"), "the pace is checked before Share is ever pressed"
    assert 'fb["catchup"] = catchup' in ssrc3, "every share records whether it was a catch-up, so the budget can be counted"
    assert "queued" in _i.getsource(section_status), "a queued share reads pending, not missing"
    assert "SCAN_POSTS_CATCHUP if is_catchup(post)" in ssrc3, "a catch-up searches further back than today's post does"

    fsrc = _i.getsource(share_to_facebook_profile); assert "find_page_post" in fsrc and "verify_shared" in fsrc, "it shares the page post and checks the profile afterwards"
    assert fsrc.index('"status": "sharing"') < fsrc.index("run_plan(") and fsrc.index("save_state(state)") < fsrc.index("run_plan("), "the share is on disk before Share is pressed"
    # Both guards must catch SystemExit as well as Exception: facebook_share.run_plan and _browser
    # RAISE SystemExit, a BaseException, so `except Exception` let an unreachable Share control kill
    # the whole run (2099, 15 Oct 2026; three dead runs). The behaviour itself is DRIVEN in
    # tests/content-engine-fb-share-once.test.js ("a lane failure on one clip is recorded and the
    # other clip still shares"); this line only stops the guards being narrowed again.
    assert re.search(r"except \(Exception, SystemExit\) as ex:\s+print\(\"episode %s: Facebook %s profile share skipped",
                     _i.getsource(sync)), "a failing share never ends the run"
    assert "except (Exception, SystemExit) as ex:" in fsrc, "the lane's own SystemExit is caught where Share is pressed"
    rsrc = _i.getsource(run); assert 'stage_for(entry, yt_ok) == "socials"' in rsrc and rsrc.count("schedule_stage(") == 3 and rsrc.count("fill_learnings(") == 2 and "broken_uploads" in rsrc, "both stages run the same day, and a broken upload is replaced once"
    t0 = dt.datetime(2026, 9, 10, 9, 0, tzinfo=LONDON)
    assert when_for("youtube", "full", 0, now=t0) == "2026-09-10T08:15:00Z", "the 06:00 slot has passed: 15 minutes from now, same morning"
    assert when_for("linkedin", "summary", 0, now=t0) == "2026-09-10T11:00:00Z", "socials keep their afternoon slot"
    assert when_for("linkedin", "summary", 0, now=t0, youtube_at="2026-09-10T13:00:00Z") == "2026-09-10T13:30:00Z", "never before the video is public + 30 min"
    assert youtube_at({"posts": {"youtube|a|full": {"clip": "full", "scheduled": "2026-09-10T08:15:00Z"}}}) == "2026-09-10T08:15:00Z" and youtube_at({}) is None
    rows = published_rows("9", {"posts": {"youtube|a|full": {"platform": "youtube", "clip": "full", "account": "Runpreneur", "status": "published", "published_at": "2026-09-10T08:15:00Z", "link": "https://youtu.be/x", "route": "api"}},
                                "podcast": {"status": "published", "link": "https://open.spotify.com/episode/y"}, "facebook_share": {"status": "shared", "post_url": "https://www.facebook.com/reel/1"}})
    assert published_rows("9", {"posts": {"y|a|lfmd": {"platform": "youtube", "clip": "lfmd", "status": "scheduled"}}})[0]["channel"] == "YouTube Short"
    assert [r["channel"] for r in rows] == ["YouTube full episode", "Spotify podcast", "Facebook profile (shared)"] and rows[0]["when"] == "2026-09-10T08:15:00Z"
    assert title_is_episode("Coping With Stress on Day 2,054 of My Running Streak | Runpreneur Episode 2054", 2054) and title_is_episode("Why 9 out of 10 | Runpreneur Ep1857/4292", 1857)
    assert not title_is_episode("How Excitement Kills Forecasting | Runpreneur Ep2053/5000", 2054), "the day before is not this episode"
    lst = [{"id": "AT0l-Ri5ZJ0", "title": "Coping With Stress on Day 2,054 | Runpreneur Episode 2054"}, {"id": "x", "title": "Ep2053"}]
    t0 = dt.datetime(2026, 9, 9, 14, 24, 17, tzinfo=dt.timezone.utc)
    assert youtube_link_from_channel(2054, "2026-09-09T14:24:17Z", now=t0 + dt.timedelta(minutes=10), listing=lst) is None, "inside the grace period GHL gets its chance"
    assert youtube_link_from_channel(2054, "2026-09-09T14:24:17Z", now=t0 + dt.timedelta(minutes=30), listing=lst) == "https://youtu.be/AT0l-Ri5ZJ0"
    assert youtube_link_from_channel(2055, "2026-09-09T14:24:17Z", now=t0 + dt.timedelta(minutes=30), listing=lst) is None, "not on the channel yet: no link"
    assert fit_bitrate_kbps(300 * 1024 * 1024, 600) is None, "fits already"
    kb = fit_bitrate_kbps(740 * 1024 * 1024, 639.3); assert 5000 < kb < 5700, kb   # 2054: 740 MB, 10.7 min -> about 5.3 Mbps video
    assert fit_bitrate_kbps(10 ** 10, 60) == 1500 or fit_bitrate_kbps(10 ** 10, 60) > 1500, "never below the floor"
    old = MODE_FILE
    import tempfile as _tf
    globals()["MODE_FILE"] = os.path.join(_tf.gettempdir(), "od-mode-test-%d" % os.getpid())
    assert mode() == "test", "no mode file means TEST, never live by accident"
    open(MODE_FILE, "w").write("LIVE\n"); assert mode() == "live"
    open(MODE_FILE, "w").write("anything else"); assert mode() == "test"; os.remove(MODE_FILE); globals()["MODE_FILE"] = old
    u = build_post("youtube", accts[5], spec, "d", "https://cdn/f.mp4", None, "x", "u1", 1, "T", privacy="unlisted")
    assert u["youtubePostDetails"]["privacyLevel"] == "unlisted"
    # brand guard (Kevin's ruling 2 Sep 2026: a test must refuse cross-brand output)
    od_accts = [{"id": "kp", "platform": "linkedin", "type": "profile", "active": True, "name": "Kevin Brittain"},
                {"id": "odp", "platform": "linkedin", "type": "page", "active": True, "name": "Operations Director"},
                {"id": "rp", "platform": "linkedin", "type": "page", "active": True, "name": "Runpreneur"},
                {"id": "tt", "platform": "tiktok", "type": "profile", "active": True, "name": "Kevin Brittain - Runpreneur"},
                {"id": "odfb", "platform": "facebook", "type": "page", "active": False, "name": "Operations Director"}]
    assert [a["id"] for a in allowed_accounts("Operations Director", "post", od_accts)] == ["odp"], "OD posts reach the OD page only; the expired FB page waits"
    od_accts[4]["active"] = True
    assert [a["id"] for a in allowed_accounts("Operations Director", "post", od_accts)] == ["odp", "odfb"]
    assert [a["id"] for a in allowed_accounts("Runpreneur", "bridge", od_accts)] == ["kp"], "a bridge post goes to Kevin's profile only"
    assert brand_of({"Category": "Operations Director"}) == "Operations Director" and brand_of({"Category": "Runpreneur"}) == "Runpreneur"
    for bad in ({"Category": "Social Housing Group"}, {}, None):
        try: brand_of(bad); raise AssertionError("brand_of accepted %r" % (bad,))
        except SystemExit: pass
    try: assert_brand({"Category": "Runpreneur", "Content Name": "Episode 1 Full Episode"}, "Operations Director"); raise AssertionError("cross-brand accepted")
    except SystemExit as ex: assert "refused by the Operations Director publisher" in str(ex)
    try: allowed_accounts("Operations Director", "episode", od_accts); raise AssertionError("OD has no episode lane")
    except SystemExit: pass
    assert BRANDS["Operations Director"]["key"] != BRANDS["Runpreneur"]["key"], "two keys, never shared"
    tp = build_text_post(od_accts[1], "hello", "2026-09-07T07:00:00Z", "u1", "https://cdn/c.png")
    assert tp["media"] == [{"url": "https://cdn/c.png", "type": "image/png"}] and tp["type"] == "post" and tp["scheduleDate"] == "2026-09-07T07:00:00Z"
    fbp = build_text_post(od_accts[4], "hello", "x", "u1", status="draft"); assert fbp["facebookPostDetails"] == {"type": "post"} and "media" not in fbp and "scheduleDate" not in fbp
    _selftest_once_only()
    _selftest_placeholder_folder()
    _selftest_one_episode_fails()
    _selftest_never_waits()
    _selftest_time_budget()
    _selftest_refusal_reason()
    _selftest_close_cards()
    _selftest_spotify_hold_card()
    import inspect as _i5; ss = _i5.getsource(sync); assert ss.index("monetise_long_video(day, entry)") < ss.index("share_to_facebook_profile(day, entry, state, clip=clip)"), "monetisation is checked every sync"
    msrc = _i5.getsource(monetise_long_video)
    # the old filter stepped over every GoHighLevel upload in silence: 2054 episode + Short and 2195 episode (20 Sep 2026)
    assert 'p.get("route") == "api"' not in msrc, "posts are matched by video id, never by upload route"
    assert "youtube_ads.video_id(entry, p)" in msrc and "NO_VIDEO_ID" in msrc, "an unresolvable upload is reported, never skipped"
    # the mid-roll rule lives in studio_wants since 18 Nov 2026, shared with the sweep's plan so the two never disagree
    assert "youtube_ads.midroll" in msrc and "MIDROLL_SETTLED" in _i5.getsource(studio_wants) and 'studio_wants(p) == "midroll"' in msrc, "mid-roll ads are set as part of publishing"
    rsrc2 = _i5.getsource(report)
    assert 'p.get("route") == "api"' not in rsrc2 and "mid-roll" in rsrc2, "the morning report shows every upload, and the mid-roll backlog"
    ms = _i5.getsource(monetise_long_video) + _i5.getsource(_recheck_due)
    assert "MONETISE_RECHECK_HOURS" in ms and "needs-rating" in ms, "a video waiting for the rating is re-checked, not hammered"
    assert _recheck_due(None) and not _recheck_due(now_utc()) and _recheck_due("rubbish"), "a missing or unreadable stamp re-checks rather than blocking for ever"
    assert 'certify_none=approved' in ms and '.get("verdict") == "approved"' in ms, "the rating is answered only for an approved card"
    rp = _i5.getsource(report); assert "content monetisation:" in rp and "content posts to check once:" in rp, "the morning report shows both"
    # 21 Sep 2026: a 'published' episode with no link is asked again, for three days, then left alone
    t0 = dt.datetime(2026, 9, 21, 12, 0, tzinfo=dt.timezone.utc)
    assert spotify_link_due({"title": "Episode 2061 - x", "status": "published", "started": "2026-09-19T05:00:00Z"}, t0), "2061's case: published, no link"
    import types as _ty, contextlib, io
    _sp = _ty.SimpleNamespace(run_plan=lambda *a: {"ok": True}, verify_published=lambda t: ("missing", "title not in the first page of episodes"),
                              public_link=lambda t: "")
    _saved_sp = sys.modules.get("spotify"); sys.modules["spotify"] = _sp
    try:
        pod_m = {}
        with contextlib.redirect_stdout(io.StringIO()): run_spotify(2070, "rec", "/p.json", "Episode 2070 - T", False, pod_m)
        assert pod_m["status"] == "processing" and spotify_link_due(dict(pod_m, title="Episode 2070 - T", started=now_utc())), pod_m
    finally:
        if _saved_sp is not None: sys.modules["spotify"] = _saved_sp
        else: sys.modules.pop("spotify", None)
    assert spotify_link_due({"title": "t", "status": "processing"}, t0), "processing is still asked"
    assert not spotify_link_due({"title": "t", "status": "published", "started": "2026-09-19T05:00:00Z", "link": "https://open.spotify.com/episode/x"}, t0), "a link ends it"
    assert not spotify_link_due({"title": "t", "status": "published", "started": "2026-09-17T11:00:00Z"}, t0), "after three days the page no longer shows it"
    assert not spotify_link_due({"title": "t", "status": "failed", "started": "2026-09-21T05:00:00Z"}, t0) and not spotify_link_due({"status": "published"}, t0)
    assert not spotify_link_due({"title": "t", "status": "processing", "started": "2026-09-10T05:00:00Z"}, t0), "an old 'processing' episode is no longer asked every hour for good"
    assert not spotify_link_due({"title": "t", "status": "published"}, t0), "no start time and published: nothing to measure three days from"
    print(json.dumps({"checks": 58, "failed": []}))


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("mode"); ap.add_argument("--day", type=int, default=0); ap.add_argument("--limit", type=int, default=3); ap.add_argument("--dry-run", action="store_true")
    a = ap.parse_args()
    if a.mode == "selftest": selftest()
    elif a.mode == "run": run(dry_run=a.dry_run, limit=a.limit)
    elif a.mode == "plan":
        recs = bundle(a.day); am = account_map(accounts()); entry = load_state().get(str(a.day), {})
        print("connected:", {p: [x["name"] for x in v] for p, v in am.items()}); print("stage:", stage_for(entry, "youtube" in am))
        for stage in (1, 2):
            e2 = dict(entry); e2.setdefault("youtube_link", "https://youtu.be/PENDING")
            schedule_stage(a.day, e2, recs, am, stage, dry_run=True)
    elif a.mode == "sync": sync()
    elif a.mode == "published": published(a.day)
    elif a.mode == "close-cards": close_cards(dry_run=a.dry_run)
    elif a.mode == "report": report()
    elif a.mode == "youtube-link": youtube_link()
    elif a.mode == "retry-share": retry_share(a.day)
    else: raise SystemExit("usage: publish.py run [--dry-run] [--limit N] | plan --day N | sync | close-cards [--dry-run] | report | youtube-link | selftest")
