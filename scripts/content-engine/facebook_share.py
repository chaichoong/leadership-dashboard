#!/usr/bin/env python3
"""facebook_share.py — the episode SHARED from the Runpreneur Facebook page to Kevin's own profile.

Kevin, 10 Sep 2026: "with the Facebook profile, it should just be shared from the Facebook page to the
Facebook profile." Not a new post: the page's own post, shared, so the page keeps the engagement and his
friends see it from him. Ericamae did this by hand after every episode.

GoHighLevel publishes the page post but never tells us its URL (its API still said "scheduled" with no
previewLink for posts that went out on 9 Sep 2026), so the page post is found on the page itself: the
newest reel whose caption starts with the copy we published. Then the share dialog: Share -> "Say
something about this..." -> Share now, as Kevin, to Feed, Public.

The lane's rules hold: the browser runs in the profile Kevin signed into with the Robot sign-in app, and
`commit` presses "Share now" only when the episode's approval card reads Approved.

  facebook_share.py find --day N     # the page post URL for that episode
  facebook_share.py selftest
"""
import argparse, json, os, re, subprocess, sys
HERE = os.path.dirname(os.path.abspath(__file__)); sys.path.insert(0, HERE)

PROFILE = "default"                       # the profile the Robot sign-in app signs into
PAGE_ID = "61594022462166"                # the Runpreneur page (facebook.com/people/Runpreneur/<id>)
PAGE_URL = "https://www.facebook.com/%s" % PAGE_ID
POSTS_URL = PAGE_URL + "/reels"           # where the page's own posts are listed (they publish as reels)
# The Share control, as the reels viewer labels it TODAY (measured live on the real page post,
# 25 Oct 2026, finding 20261025-phase-3-1074). Facebook now writes the share count into the label:
# "Share, 0 shares". The old exact-match selector `aria-label='Share'` stopped matching anything, so
# every share since died waiting for it — 19 episodes, and the older "403:13" entries are the SAME
# failure recorded before the error text was fixed to keep the head of the message (19 Oct 2026).
#   * `aria-label='Share'` stays for the feed layout, which still uses the bare label.
#   * `aria-label^='Share, '` catches the counted label. The comma is what keeps it off "Shared with
#     Public", the other control on the page whose label starts with "Share".
#   * `>> nth=0` is a SAFETY rule, not a convenience. The reels viewer preloads the NEXT reel below
#     the fold, so two Share buttons exist and a bare click is a strict-mode error — and the second
#     one belongs to somebody else's reel (measured: "Share, 0 shares" in view at y=863, ours, and
#     "Share, 35K shares" off-screen at y=1807, not ours). The reel the URL asked for is always the
#     first in the DOM, so nth=0 is the one post we may share.
SHARE_BUTTON = ("div[role='button'][aria-label='Share'], span[role='button'][aria-label='Share'], "
                "div[role='button'][aria-label^='Share, '], span[role='button'][aria-label^='Share, ']"
                " >> nth=0")
SHARE_BOX = "[role='dialog'] [contenteditable='true'], [role='dialog'] [role='textbox']"
SHARE_NOW = "[role='dialog'] [aria-label='Share now'], [role='dialog'] div[role='button']:has-text('Share now')"
SHARE_MAX = 400
MATCH_WORDS = 6                           # words of the caption that identify our post
# Each reel is scored by how many words of our caption, from the first, its page shows in a row. Twelve in a row is our
# post; fewer, down to MATCH_WORDS, is kept in case nothing scores higher. So a day whose two captions open with the
# same six words finds each its own reel whichever Facebook lists first, even when Facebook cuts the caption at
# "See more" after word 7 or 8 (2083, 2 Oct 2026; Kevin asked for the cut-short case too, 3 Oct).
MATCH_WORDS_LONG = 12
CAPTION_WORDS = 40                        # how much of the caption is scored
# How far back down the reels list to look. The page publishes TWO posts a day (the Summary and the
# Learnings clip), and from 20 Sep 2026 both are shared to Kevin's profile, so a six-post window only
# reached three days back and would miss a share the moment a run was skipped. Fourteen covers a week.
SCAN_POSTS = 14
# Catching up reaches further back. The page posts twice a day, so fourteen is about a week: episodes
# 2054, 2055, 2056 and 2195 were beyond it on 20 Sep 2026 and read as "not on the page yet" for ever.
# Only a catch-up pays the cost (each candidate post is opened and read), so today's search stays short.
SCAN_POSTS_CATCHUP = 44


def share_text(copy, youtube_link):
    """A line of Kevin's own above the shared post: the first sentence of the copy, plus the episode link."""
    body = re.sub(r"^(?:SEO )?Title:.*\n?", "", (copy or "").strip(), flags=re.M)
    body = re.sub(r"^Description:\s*", "", body.strip(), flags=re.M)
    first = ""
    for para in re.split(r"\n\s*\n", body):
        para = re.sub(r"\s*#\w+", "", para).strip()
        if para and not para.lower().startswith("hashtags:"):
            first = para; break
    first = first[:SHARE_MAX].strip()
    if youtube_link and youtube_link not in first:
        first = (first + "\n\n" + youtube_link).strip()
    return first


def match_key(copy, n=MATCH_WORDS):
    """The first few words of the published caption: what identifies our post in the page's feed."""
    body = re.sub(r"^(?:SEO )?Title:.*\n?", "", (copy or "").strip(), flags=re.M)
    body = re.sub(r"^Description:\s*", "", body.strip(), flags=re.M)
    words = re.sub(r"\s+", " ", body).strip().split(" ")
    return " ".join(words[:n]).strip()


def build_plan(post_url, text, test):
    """Open the page's post and share it to Kevin's feed. `test` stops before the share (prepare screenshots it)."""
    steps = [
        {"do": "goto", "url": post_url},
        {"do": "wait", "for": SHARE_BUTTON, "ms": 60000},
        {"do": "click", "selector": SHARE_BUTTON},
        {"do": "wait", "for": SHARE_NOW, "ms": 30000},
    ]
    if text: steps += [{"do": "fill", "selector": SHARE_BOX, "value": text}, {"do": "wait", "ms": 3000}]
    if not test: steps.append({"do": "submit", "selector": SHARE_NOW})
    return {"profile": PROFILE, "site": "www.facebook.com", "label": "Share the page post to Kevin's profile",
            "steps": steps,
            "confirm": {"selector": "[role='dialog']", "state": "hidden", "timeoutMs": 60000,
                        "proof": "the share dialog closes once Facebook has posted it"},
            "mode": "test" if test else "live"}


# WHETHER SHARE WAS EVER PRESSED (finding 20261102-phase-3-1164)
# -----------------------------------------------------------------------------
# A failed share is final, because the robot must not press Share a third time
# (review, 15 Sep 2026). That rule assumes the press happened. It did not when
# the run died WAITING for the Share control: build_plan's second step is a
# plain wait on SHARE_BUTTON and nothing has been clicked yet, so there is no
# double-press to guard against. Treating that as final cost 37 shares: the
# selector went stale on 19 Oct 2026, every share died on that wait, each one
# was written off as final, and when the selector was fixed on 25 Oct the
# backlog stayed written off while every new episode shared cleanly. Eight days
# later the publish log still reprinted the old failures and read as a live
# outage (this finding). A wait that never found its control is retryable.
_SHARE_WAIT_RE = re.compile(r"to be visible|waiting for (?:locator|selector)|Timeout \d+ *ms exceeded", re.I)
# Anything that can only be reached AFTER the click: a failure naming one of
# these may have pressed Share, so it stays final.
_AFTER_CLICK = ("Share now", "share now", "role='dialog'", 'role="dialog"', "contenteditable", "role='textbox'")


def share_control_never_pressed(error):
    """True when this failure happened while WAITING for the reel's own Share control, so Share
    was never clicked and pressing it next run cannot share twice. Unreadable, empty or anything
    naming the share dialog reads False: final is the safe answer, and this only ever widens the
    retry door, never the press."""
    text = " ".join(str(error or "").split())
    if not text:
        return False
    if any(m in text for m in _AFTER_CLICK):
        return False
    if not _SHARE_WAIT_RE.search(text):
        return False
    # The label the wait was on. The error carries the selector, which always names Share.
    return "Share" in text or "share" in text


def _selftest_share_control():
    # The live failure, as the 2 Nov publish log recorded it (head of the message, 19 Oct rule).
    live = ("Share\']') to be visible | at runSteps (/Users/x/scripts/agent-browser.js:1233:31) "
            "at async /Users/x/scripts/agent-browser.js:3403:13")
    assert share_control_never_pressed(live), live
    assert share_control_never_pressed("page.waitForSelector: Timeout 20000ms exceeded. waiting for "
                                       "locator('[aria-label=\"Share\"]') to be visible")
    # After the click: never retried.
    assert not share_control_never_pressed("waiting for locator(\"[role='dialog'] [aria-label='Share now']\") "
                                           "to be visible")
    assert not share_control_never_pressed("Share now never closed the dialog")
    # No reason at all, and a refusal that is not a wait: final.
    assert not share_control_never_pressed("")
    assert not share_control_never_pressed("403:13")


def lane():
    return os.path.join(os.path.dirname(HERE), "agent-browser.js")


# One look per run (1 Dec 2026). Every episode and clip asked for itself, so an hourly run with thirty
# episodes waiting opened Facebook's sign-in page thirty times: 5,719 looks in two weeks, 3,315 of them
# signed out, on Kevin's own account. Nothing inside a run signs the robot in, so the first answer stands.
_signed_in = None


def signed_in():
    """The lane's own session walk (code, never a judgement of a screenshot), taken once per run."""
    global _signed_in
    if _signed_in is None:
        _signed_in = _look_signed_in()
    return _signed_in


def _look_signed_in():
    r = subprocess.run(["node", lane(), "session", "--site", "www.facebook.com"], capture_output=True, text=True, timeout=240)
    out = r.stdout
    try:
        d = json.loads(out[out.index("{"):])
        return bool(d.get("signedIn")) and not d.get("unproven")
    except Exception: return False


def _browser(script, timeout=300):
    """Run a small Playwright script in the lane's signed-in profile and return its JSON line."""
    import tempfile
    with tempfile.NamedTemporaryFile("w", suffix=".js", delete=False) as fh:
        fh.write(script); path = fh.name
    try:
        r = subprocess.run(["node", path], capture_output=True, text=True, timeout=timeout)
        out = (r.stdout or "").strip()
        if "{" not in out: raise SystemExit((r.stderr or out)[-300:] or "no output from the page read")
        return json.loads(out[out.index("{"):])
    finally:
        os.remove(path)


FIND_JS = """
const path = require('path'), os = require('os');
const { chromium } = require('%(pw)s');
(async () => {
  const dir = path.join(os.homedir(), '.config', 'od', 'agent-browser', '%(profile)s');
  const ctx = await chromium.launchPersistentContext(dir, { headless: true, viewport: { width: 1280, height: 1000 }, channel: 'chrome', ignoreDefaultArgs: ['--enable-automation'] });
  const page = ctx.pages()[0] || await ctx.newPage();
  const words = %(words)s.map(w => w.toLowerCase());
  const need = %(need)s;                                   // fewer words in a row than this is not our post
  const enough = Math.min(words.length, %(enough)s);      // this many in a row is our post: stop looking
  // How many words of the caption, from its first, the page shows in a row.
  const score = (txt) => { let k = 0; while (k < words.length && txt.includes(words.slice(0, k + 1).join(' '))) k++; return k; };
  await page.goto(%(list_url)s, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(8000);
  // Keep scrolling until the list holds as many posts as we mean to search. One fixed scroll loaded
  // about a dozen, so asking for more than that silently searched whatever had happened to render.
  const collect = () => page.evaluate(() => Array.from(document.querySelectorAll('a[href*="/reel/"], a[href*="/posts/"], a[href*="/videos/"]'))
    .map(a => a.href.split('?')[0].replace(/\\/$/, ''))
    .filter(h => /\\/(reel|posts|videos)\\/\\d+/.test(h))
    .filter((v, i, arr) => arr.indexOf(v) === i));
  let all = [];
  for (let i = 0; i < 12; i++) {
    await page.mouse.wheel(0, 2200); await page.waitForTimeout(2200);
    all = await collect();
    if (all.length >= %(scan)s) break;
  }
  // A reel already shared to Kevin's profile is never a candidate (2 Oct 2026: both of 2083's captions opened with
  // the same six words, so the Learnings share matched the Summary reel and shared it a second time).
  const skip = %(skip)s;
  const shared = (u) => { const m = u.match(/\\/(?:reel|posts|videos)\\/(\\d+)/); return !!m && skip.includes(m[1]); };
  const urls = all.filter(u => !shared(u)).slice(0, %(scan)s);
  // The reel showing the most of our caption wins; the list order breaks a tie.
  let hit = null, best = null, bestScore = need - 1, after = 0;
  for (const u of urls) {
    await page.goto(u, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(6000);
    const txt = (await page.evaluate(() => document.body.innerText || '')).toLowerCase().replace(/\\s+/g, ' ');
    const s = score(txt);
    if (s >= enough) { hit = u; break; }
    if (s > bestScore) { best = u; bestScore = s; }
    // A shorter match ends the scan two reels later: a day's two posts sit side by side on the list, and a catch-up
    // must not open every reel when Facebook cuts captions before the twelfth word (review, 3 Oct 2026: 44 reels at
    // about 8 seconds each pass the 300-second page-read limit).
    if (best && ++after > 2) break;
  }
  hit = hit || best;
  console.log(JSON.stringify(hit ? { found: true, url: hit, seen: urls.length } : { found: false, seen: urls.length, urls: urls }));
  await ctx.close(); process.exit(0);
})().catch(e => { console.log(JSON.stringify({ found: false, error: e.message.slice(0, 200) })); process.exit(0); });
"""

PW = "/Users/kevinbrittain/Projects/leadership-dashboard/node_modules/playwright"


def find_page_post(copy, url=None, day=None, scan=None, skip=()):
    """The page post carrying this episode's caption. Returns its URL, or None. The caption is tried first; when
    it is not found and the day is known, "Day NNNN" is tried (15 Sep 2026: 2056's reel read "Team motivation.
    Day 2056 of running every day." while the record's Facebook copy began "Day 2056. I'm still catching...").
    `skip` holds the post ids of reels already shared to Kevin's profile: they are never returned, so a day whose two
    captions open with the same words still finds its second post (2083, 2 Oct 2026; 2056 the same way)."""
    caption = [w for w in match_key(copy, CAPTION_WORDS).split(" ") if w]
    passes = [(caption, min(MATCH_WORDS, len(caption))), (["Day", str(day)] if day else [], 2)]
    for words, need in passes:
        if not words: continue
        js = FIND_JS % {"pw": PW, "profile": PROFILE, "list_url": json.dumps(url or POSTS_URL), "words": json.dumps(words), "need": int(need),
                        "enough": MATCH_WORDS_LONG, "scan": int(scan or SCAN_POSTS),
                        "skip": json.dumps(sorted(str(x) for x in skip if x))}
        try: r = _browser(js)
        except SystemExit as ex: print("facebook: page read failed (%s)" % str(ex)[:160], file=sys.stderr); return None
        if r.get("found"): return r.get("url")
    return None


SHARED_JS = """
const path = require('path'), os = require('os');
const { chromium } = require('%(pw)s');
(async () => {
  const dir = path.join(os.homedir(), '.config', 'od', 'agent-browser', '%(profile)s');
  const ctx = await chromium.launchPersistentContext(dir, { headless: true, viewport: { width: 1280, height: 1000 }, channel: 'chrome', ignoreDefaultArgs: ['--enable-automation'] });
  const page = ctx.pages()[0] || await ctx.newPage();
  await page.goto('https://www.facebook.com/me', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(9000);
  const id = %(id)s;
  // 15 Sep 2026: a shared reel sits on the profile with the reel id in its markup but in NO link address, so the
  // link-only check read every share since 13 Sep as missing. And the timeline unloads posts that scroll past, so
  // the markup is checked after EVERY scroll: checked once at the bottom, all five live shares read as absent.
  let found = false;
  for (let i = 0; i < 8 && !found; i++) {
    found = await page.evaluate((id) => document.documentElement.outerHTML.includes(id), id);
    if (!found) { await page.mouse.wheel(0, 2500); await page.waitForTimeout(1500); }
  }
  console.log(JSON.stringify({ shared: found, url: page.url() }));
  await ctx.close(); process.exit(0);
})().catch(e => { console.log(JSON.stringify({ shared: false, error: e.message.slice(0, 200) })); process.exit(0); });
"""


def post_id(post_url):
    m = re.search(r"/(?:reel|posts|videos)/(\d+)", post_url or "")
    return m.group(1) if m else ""


def verify_shared(post_url):
    """The proof: the shared post appears on Kevin's own profile."""
    pid = post_id(post_url)
    if not pid: return False
    js = SHARED_JS % {"pw": PW, "profile": PROFILE, "id": json.dumps(pid)}
    try: return bool(_browser(js).get("shared"))
    except SystemExit: return False


def write_plan(day, post_url, copy, youtube_link, test, out_dir, clip="summary"):
    """`clip` keeps the two shares of one episode apart on disk. The page publishes two posts a day and both
    are shared to Kevin's profile from 20 Sep 2026; one plan file per episode would have one overwrite the other."""
    text = share_text(copy, youtube_link)
    os.makedirs(out_dir, exist_ok=True)
    path = os.path.join(out_dir, "facebook_share_%d%s.json" % (day, "" if clip == "summary" else "_" + clip))
    with open(path, "w") as fh: json.dump(build_plan(post_url, text, test), fh, indent=1)
    return path, text


def run_plan(plan_path, task_id, test, shot):
    cmd = ["node", lane(), "prepare" if test else "commit", "--plan", plan_path, "--profile", PROFILE, "--shot", shot]
    if not test: cmd += ["--task", task_id]
    r = subprocess.run(cmd, capture_output=True, text=True, timeout=600)
    out = r.stdout.strip()
    if r.returncode != 0: raise SystemExit((r.stderr.strip() or out)[-600:])
    try: return json.loads(out[out.index("{"):])
    except Exception: raise SystemExit("unreadable lane output: " + out[-300:])


def selftest():
    assert SHARED_JS.index("outerHTML.includes(id)") < SHARED_JS.index("page.mouse.wheel"), "the profile is checked before and between scrolls, never only at the bottom"
    copy = "Stress coping mechanisms are personal. Mine runs on three things.\n\nMore detail here.\n\n#a #b"
    assert match_key(copy) == "Stress coping mechanisms are personal. Mine"
    t = share_text(copy, "https://youtu.be/x")
    assert t.startswith("Stress coping mechanisms are personal.") and t.endswith("https://youtu.be/x") and "#a" not in t, t
    assert share_text("Description: One line.", "") == "One line."
    assert len(share_text("Description: " + "x" * 900, "")) <= SHARE_MAX
    p = build_plan("https://www.facebook.com/reel/123", t, True)
    assert p["profile"] == "default" and p["steps"][0]["url"].endswith("/reel/123") and not any(s["do"] == "submit" for s in p["steps"])
    live = build_plan("https://www.facebook.com/reel/123", t, False)
    assert live["steps"][-1] == {"do": "submit", "selector": SHARE_NOW} and live["confirm"]["state"] == "hidden"
    assert [s["do"] for s in live["steps"]][:4] == ["goto", "wait", "click", "wait"], "open the post, wait for Share, click it, wait for the dialog"
    assert post_id("https://www.facebook.com/reel/2551081102055515") == "2551081102055515" and post_id("https://x/") == ""
    assert PAGE_ID in PAGE_URL and POSTS_URL.endswith("/reels") and "aria-label='Share now'" in SHARE_NOW
    # 25 Oct 2026: the counted label, the bare label, exactly one element, and never "Shared with Public".
    assert "aria-label^='Share, '" in SHARE_BUTTON and "aria-label='Share']" in SHARE_BUTTON, SHARE_BUTTON
    assert SHARE_BUTTON.rstrip().endswith(">> nth=0"), "the reels viewer holds two Share buttons; only the first is our reel"
    assert "[aria-label^='Share']" not in SHARE_BUTTON, "a prefix match without the comma also hits 'Shared with Public'"
    assert "for (const u of urls)" in FIND_JS and "const s = score(txt)" in FIND_JS, "each recent post is opened and matched on its caption"
    js14 = FIND_JS % {"pw": "", "profile": "", "list_url": '""', "words": '[""]', "need": 1, "enough": 12, "scan": SCAN_POSTS, "skip": "[]"}
    assert SCAN_POSTS >= 14 and "slice(0, 14)" in js14, "a week of two-posts-a-day is in reach"
    assert SCAN_POSTS_CATCHUP >= 44 and "slice(0, 44)" in (FIND_JS % {"pw": "", "profile": "", "list_url": '""', "words": '[""]', "need": 1, "enough": 12, "scan": SCAN_POSTS_CATCHUP, "skip": "[]"}), "a catch-up reaches three weeks back"
    assert "all.length >= 14" in js14 and "for (let i = 0; i < 12; i++)" in js14, "it scrolls until the list holds what it means to search"
    _selftest_share_control()
    print(json.dumps({"checks": 10, "failed": []}))


if __name__ == "__main__":
    ap = argparse.ArgumentParser(); ap.add_argument("mode"); ap.add_argument("--day", type=int, default=0); ap.add_argument("--copy", default="")
    a = ap.parse_args()
    if a.mode == "selftest": selftest()
    elif a.mode == "session": print(json.dumps({"signedIn": signed_in()}))
    elif a.mode == "find":
        import publish
        recs = publish.bundle(a.day); copy = a.copy or ((recs.get("Short Form Video") or {}).get("fields", {}).get("Facebook Reels Copy") or "")
        print(json.dumps({"day": a.day, "key": match_key(copy), "url": find_page_post(copy)}))
    else: raise SystemExit("usage: facebook_share.py selftest | session | find --day N")
