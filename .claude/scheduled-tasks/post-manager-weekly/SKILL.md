---
name: post-manager-weekly
description: ABSORBED into daily-ops (8 Aug 2026) as phase 6b, which runs it on Mondays. Do not re-enable separately.
---

## QUEUE AND WRITE POLICY (added 6 Aug 2026 — do this before anything else)

On 6 Aug 2026 ten routines woke together after the Mac slept and all ran between
08:07 and 08:33. They produced nine commits in twenty-eight minutes and left the
working tree dirty across four unrelated features. Two rules came out of it, and
they override anything below that contradicts them.

### Rule 1 — you are a PHASE of `daily-ops`, not a routine

This no longer runs on its own schedule. Since 8 Aug 2026 it is one phase of the
single `daily-ops` routine, which runs everything in sequence once a day.

**Do NOT take the queue lock.** `daily-ops` already holds the machine, and the
short shell jobs still use that lock. Taking it here would block them for the
length of this phase.

Why the change: serialising fourteen routines behind a lock worked until the Mac
slept mid-run. A suspended routine keeps holding the lock — on 8 Aug 2026
`drift-monitor` held it for **4 hours 54 minutes** while asleep — so everything
behind it waited and was then skipped for being too late. A lock cannot fix a
machine that sleeps, because the lock sleeps too. One routine running in sequence
has nothing to overlap with and nothing to skip.

**Report honestly what you actually did.** Taking a turn is not doing the work.
Between 5 and 8 Aug 2026 the task-hygiene sweep did nothing for four days running
while every morning's digest listed it under "Worked". If you halt early, say you
halted and why. `daily-ops` reports what you tell it.

### Rule 2 — you are read-only with respect to code

You MAY still: read anything, query Airtable, write the Airtable data your job
owns, send Slack messages, send email through the approved gate, and save your
post-pass report to `~/knowledge-os/logs/daily-ops/post-passes/post-manager-<date>.md`
(create the folder if it is missing).

**Never save it under `monitoring/`** (15 Oct 2026): it names people, debts and legal
matters, and daily-ops commits what it finds in `monitoring/` to a PUBLIC repo.

You MAY NOT, for any reason: edit a file in the repo, `git add`, `git commit`,
`git push`, create a branch, or open a pull request. Even a one-line change. Even
an obvious one. Even a report you have always committed. Phase 8 of `daily-ops` is the only
thing permitted to write code, and it opens one PR for Kevin to review.

When you find something needing a code change, file it and move on:

```
python3 /Users/kevinbrittain/Projects/leadership-dashboard/scripts/findings.py add --routine post-manager-weekly --severity high \
  --title "short summary" --where "js/config.js:42" \
  --detail "what is wrong and how you know" \
  --fix "what you would change" --touches-code
```

Severity is `critical`, `high`, `medium` or `low`. Be honest: `critical` means
money, data or production is broken right now.

Filing a finding IS your fix. Do not apologise for not fixing it, and do not
describe it as blocked. The queue is the route.


## STEP 0 — Is the pipe being fed? (run this FIRST, every time)

```
cd /Users/kevinbrittain/Projects/leadership-dashboard
python3 scripts/post-inbox-absence.py
```

- **exit 0** — post was scanned recently. Carry on below.
- **exit 1** — nothing has been scanned for two weeks or more. **Put the printed
  message at the TOP of your report and DM it to Kevin.** This is the finding,
  not a footnote: an empty inbox is only good news when somebody is feeding it.
- **exit 2** — the folder is missing or unreadable. Report that you could not
  tell. Never report "no post" on an exit 2.
- **exit 3** — scans are sitting in the Post Inbox ROOT, unprocessed. The post
  HAS been scanned and nothing has read it. Go straight to STEP 1 and process
  them. Do NOT tell Kevin to scan; he already did.

Scanned and processed are different things and they fail in opposite
directions (31 Aug 2026, finding 20260831-post-manager-weekly-418). Scanning
puts a PDF in the root; only this phase moves it to `Processed/`. Reading only
`Processed/` made a five-day-old backlog print "nobody scanned for 15 days" —
while 37 pages from 26 Aug sat in the root holding four charging-order threats
and two Companies House strike-off notices.

Why this comes first (16 Aug 2026, finding 20260818-post-manager-weekly-214):
this phase fires when a PDF appears in Google Drive, and post arriving in the
real world does not put one there. From 3 Jul to 16 Aug it ran every week and
said "No new scanned post to process" every week — true about the folder,
silent about the post. The scan on 16 Aug held 29 documents dated 26 Jun to
30 Jul, and by then a 7-day Utilita demand, a 14-day Companies House strike-off
window, a 14-day charging-order reconsideration window and a 3 Aug BW Legal
deadline had all closed unread.

## STEP 1 — Process what is there

Check the Google Drive Post Inbox folder ("/Users/kevinbrittain/Library/CloudStorage/GoogleDrive-kevin@runpreneur.org.uk/My Drive/Post Inbox") for unprocessed PDF files. If none are found, report "No new scanned post to process" **together with the STEP 0 result** — never on its own — and exit.

If PDFs are found, process each one through this pipeline:

1. Install dependencies if needed: `python3 -c "from pypdf import PdfReader" 2>/dev/null || python3 -m pip install pypdf --quiet --break-system-packages`

2. Ensure subfolders exist: `mkdir -p "/Users/kevinbrittain/Library/CloudStorage/GoogleDrive-kevin@runpreneur.org.uk/My Drive/Post Inbox/Processed" "/Users/kevinbrittain/Library/CloudStorage/GoogleDrive-kevin@runpreneur.org.uk/My Drive/Post Inbox/Split"`

3. For each PDF in the Post Inbox folder ("/Users/kevinbrittain/Library/CloudStorage/GoogleDrive-kevin@runpreneur.org.uk/My Drive/Post Inbox", ignore the Processed/ and Split/ subfolders):

   **First, for each PDF, ask whether it has already been emailed** — a source
   left behind by a failed archive must never go out twice:

   ```bash
   python3 /Users/kevinbrittain/Projects/leadership-dashboard/scripts/post-archive.py check --source "<the PDF>"
   ```

   Exit 3 means it was emailed on an earlier run: do NOT split or email it, and
   archive it with step 6 (pass the `--result` lines from that earlier run's
   report, or move it by hand in the next attended session and say so in step 7).
   Exit 0 means it is new; carry on.
   a. **First try the Read tool** with the `pages` parameter (max 20 pages per request) — this gives you visual access to letterheads, logos, and layout. If the Read tool fails with a `pdftoppm`/poppler error, that's expected on this Mac.
   b. **If the Read tool fails OR the PDF is text-empty (scanned)**, fall back to the bundled Swift OCR helper. It uses the macOS Vision framework so no `brew install` is required:
      ```
      mkdir -p -m 700 /Users/kevinbrittain/knowledge-os/post-work
      swift ~/.claude/scheduled-tasks/post-manager-weekly/bin/ocr_pdf.swift "<PDF path>" > /Users/kevinbrittain/knowledge-os/post-work/post_ocr.txt
      ```
      Then read `/Users/kevinbrittain/knowledge-os/post-work/post_ocr.txt`. Pages are delimited by `===== PAGE n =====` markers.
      Never write this text to `/tmp`: it is world-readable on this Mac, and the post
      is legal and creditor mail (finding 20260828-agent-slot-run-391). The folder
      above is yours alone (mode 700).
   c. Identify senders from the OCR'd text (look for letterheads, return addresses, company names, account numbers, reference codes).
   d. Group consecutive pages belonging to the same sender/document.
   e. For each group, note: sender name, summary of the document, recommended action, urgency (high/medium/low), and **the deadline**.

      The deadline is the part that has actually cost money. Read the letter for
      any date by which something must happen: a court or hearing date, a summons
      return date, a "pay by", a filing or response window, or a relative one
      ("within 14 days of this notice" — resolve it against the letter's own
      date). Record it as `YYYY-MM-DD`, or `none` when the letter genuinely names
      no date. Do NOT use the date the letter was written, and do NOT guess.

      Why this line exists: from 3 Jul to 24 Aug 2026 several dated response
      windows in scanned post closed unread. The dates were in the letters.
      Nothing ever lifted them out of the prose, so no task was ever dated and
      nothing chased them. (Specific instances live in the private brain, not
      in this public file.)

4. Split the PDF into individual files using Python pypdf:
   - Output to "/Users/kevinbrittain/Library/CloudStorage/GoogleDrive-kevin@runpreneur.org.uk/My Drive/Post Inbox/Split/"
   - One PDF per sender/document group
   - Use a short, filesystem-safe filename: `<sender>_<short-summary>.pdf`

5. Email each split PDF to kevinbrittain@gmail.com with
   `scripts/post-mail-send.sh`. **Never hand-roll the osascript call.**

   ```bash
   # Body first, so newlines and quotes survive. Private folder, never /tmp.
   mkdir -p -m 700 /Users/kevinbrittain/knowledge-os/post-work
   cat > /Users/kevinbrittain/knowledge-os/post-work/post-body.txt <<'BODY'
   This document was scanned from physical post on DATE.

   Sender: SENDER
   Summary: SUMMARY
   Recommended action: ACTION
   Urgency: URGENCY
   Deadline: YYYY-MM-DD

   The PDF is attached. This email was generated by the post-manager skill.
   BODY

   ./scripts/post-mail-send.sh "PDF_PATH" "POST: SENDER - SUMMARY" /Users/kevinbrittain/knowledge-os/post-work/post-body.txt
   ```

   When the last letter is sent, remove the working text: `rm -f /Users/kevinbrittain/knowledge-os/post-work/post_ocr.txt /Users/kevinbrittain/knowledge-os/post-work/post-body.txt`.

   The script opens Mail and waits for it to come up before the first send,
   reads the exit code, and retries twice. **Read its exit code for every
   document and keep a list of the ones that returned non-zero.** Wait 2
   seconds between each email.

   **Before each document, ask whether that document already went out, and
   record each clean send the moment it exits 0:**

   ```bash
   # Skip a document an earlier pass already emailed (exit 3 = skip it).
   python3 /Users/kevinbrittain/Projects/leadership-dashboard/scripts/post-archive.py check \
     --source "<the source PDF>" --document "<split-N>.pdf"

   # The send exited 0: record it NOW, before the next one can fail.
   python3 /Users/kevinbrittain/Projects/leadership-dashboard/scripts/post-archive.py sent \
     --source "<the source PDF>" --result "<split-N>.pdf=0"
   ```

   Carry the `--result` lines of the documents you skipped into step 6 as well,
   so the archive counts every document of the source.

   Why (finding 20260929-phase-3-660): the old inline osascript launched Mail
   as a side effect, so on a freshly woken Mac the FIRST send died while Mail
   booted. Nothing checked the exit code and step 6 archived the PDF anyway,
   so the document read as handled with no email anywhere.

   Why document by document (finding 20261027-agent-dispatch-1095): the whole
   source used to be the only unit recorded, and only when EVERY document sent.
   Three clean sends out of five were forgotten the moment the fourth failed,
   and the next pass emailed all five again. The double emails of 23 and 25 Oct
   2026 (five documents twice, visible in Gmail Sent) are the cost.

6. Archive — ONE python3 call, never shell. `scripts/post-archive.py` holds the
   rule that used to live in this step, and it is the only way to archive:

   ```bash
   python3 /Users/kevinbrittain/Projects/leadership-dashboard/scripts/post-archive.py archive \
     --source "<the source PDF>" \
     --result "<split-1>.pdf=<its exit code>" --result "<split-2>.pdf=<its exit code>"
   ```

   Pass ONE `--result` per document you emailed in step 5, carrying the exit code
   `post-mail-send.sh` returned for it. The script moves the source to Processed/
   and clears Split/ only when every code is 0 and every file in Split/ has a
   result. It REFUSES (exit 2) and changes nothing otherwise, naming what failed:
   put that at the top of the report in step 7. It records the source as emailed
   BEFORE the move, so a source still sitting in the Post Inbox after a failed
   move is never emailed a second time. A refusal also keeps every clean send of
   this pass, so the retry sends only what failed, and a document step 5 skipped
   because an earlier pass had sent it is no longer a missing-result refusal.

   Why a script (finding 20261023-phase-3-1053, seen 23 and 24 Oct 2026): a
   destructive `mv`/`rm` is refused in an unattended run, so this step failed
   every Monday — the post went out and the same post went out again the next
   week. An archived source with no email, and an emailed source archived twice,
   are both outcomes this step must never produce.

7. Report a summary: source filename, number of documents found, number of emails sent, and a list of each document (sender, summary, urgency, deadline).
   Write it to `~/knowledge-os/logs/daily-ops/post-passes/post-manager-<date>.md`, never to `monitoring/` (Rule 2).

   Put every document carrying a deadline inside the next 14 days at the TOP of
   the report, with its date, and say so in one line at the very start. A
   deadline buried at position nine of a list of twelve is the same as no
   deadline at all.

   The `Deadline:` line in the email is not decoration: it is the one place
   the date survives outside the PDF's prose. Two pieces of code read it, and
   neither of them asks a model what the deadline is:

   - `parse_deadline_line()` in `scripts/create-agent-task.py` (the agent
     path). It reads the line off the FULL email body, which
     `scripts/inbound-triage.py` caches at scan time — the task's own
     description holds only a truncated Gmail snippet that stops before the
     line, so that is the only moment the whole body exists. It then sets Due
     Date and ticks Hard Deadline in the same write, and puts
     `DEADLINE FROM THE LETTER: <date>` on the task so a human can see it.
   - `parseDeadlineLine()` in `follow-up.html` (the Inbound Comms page), which
     does the same for a task Kevin raises by hand.

   Hard Deadline is what the auto-rescheduler never rolls. From there
   `scripts/loop-health.py` reports it under NOT MOVING from 3 days out (rule
   "deadline"); the daily `hard-deadline-passed-still-open` invariant fails
   the sweep if the date passes with the task still open; and
   `stated-deadline-is-a-hard-deadline` fails it if a stated date ever reaches
   a task with the box unticked. Omit the line and that whole chain goes quiet.

   What this paragraph used to say, and why it mattered (4 Sep 2026, finding
   20260904-daily-ops-450): it stated the chain had been BUILT on 25 Aug 2026
   and that inbound triage wrote the date. Only the browser page ever did. The
   agent path — which has created every post task since the Gmail labels
   started routing to agents on 24 Aug — left both fields to the model's
   judgement, and the model almost never used them. Measured on the live base:
   448 tasks carried `POST:` in their name, SIX were marked Hard Deadline, and
   not one of the 448 carried a `Deadline:` line anywhere in its description.
   A skill that asserts a guard is working is worse than silence, because it
   stops anyone checking.

   You still MUST NOT pay anything, contact a council, or answer a court. Tier 1
   work is prepared for Kevin's approval, never carried out.

## OCR helper

`bin/ocr_pdf.swift` is a self-contained Swift script that renders each PDF page via PDFKit and OCRs it via the Vision framework. Requires only the Xcode Command Line Tools (already present on this Mac — `xcode-select -p` returns `/Library/Developer/CommandLineTools`). No Homebrew, no Tesseract, no poppler. If a future macOS update breaks it, fall back to installing poppler with Homebrew so the Read tool's native PDF rendering works again.