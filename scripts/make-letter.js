#!/usr/bin/env node
/**
 * make-letter.js — turn a letter spec into a PDF an agent can actually post.
 *
 * WHY THIS EXISTS (28 Aug 2026)
 * -----------------------------
 * Stage one of the pipeline Kevin asked for: an agent creates a PDF, gets it
 * signed in Adobe, then posts it via Pingen or emails it. Nothing here could
 * make a PDF at all, and the old tenant-doc generator points at files that no
 * longer exist on this machine.
 *
 * WHY CHROMIUM AND NOT A PDF LIBRARY
 * ----------------------------------
 * reportlab and fpdf are not installed and this Mac has no Homebrew, so adding
 * a native dependency for a headless launchd job is a liability. Playwright is
 * ALREADY a dependency and already proven headless here, and Chromium prints
 * PDFs with real typography, real word wrapping and exact millimetre geometry.
 * Zero new dependencies, and the layout is CSS rather than hand-computed text
 * positions.
 *
 * EVERY PAGE, NOT JUST THE FIRST (measured 4 Sep 2026 by trial uploads): Pingen
 * grades a letter "action_required" when ANY later page has content in the
 * envelope-window area. A one-page letter passed, the same letter with a blank
 * second page passed, and with an enclosure page appended it failed until the
 * enclosure was scaled to 72% and set below the window. Append enclosures that
 * way (pypdf scale + translate), never at full size.
 * Pingen's published rule behind that (help.pingen.com, Layout requirements,
 * read 2 Dec 2026): nothing within 5mm of ANY edge of ANY page, nothing in the
 * 15mm bottom-left corner, and on page 1 nothing but the address in 20-109.5mm
 * across by 40-87.5mm down. `send-letter.py prepare` now measures all of it
 * (scripts/letter_preflight.py) before anything is uploaded, and
 * `python3 scripts/letter_preflight.py check FILE.pdf` runs the same check on
 * any pack you have assembled.
 * THE 64mm IS LOAD-BEARING — DO NOT "TIDY" IT
 * -------------------------------------------
 * Pingen has NO address parameter. It reads the recipient off the PDF, out of
 * the envelope window, so where the address sits IS the address. Measured
 * against the live API by uploading one block at three heights:
 *
 *   57mm from the top  -> address truncated to 3 of 4 lines, action_required
 *   64mm from the top  -> all 4 lines read, graded "valid"          <- this one
 *   71mm from the top  -> all 4 lines read, STILL action_required
 *
 * Six HMRC letters were returned "Not at this address" in 2025 and charged for.
 * That is what an address block in the wrong place costs. The block is pinned
 * absolutely at 64mm/25mm and send-letter.py re-checks what Pingen actually
 * read before anything is printed.
 *
 * USAGE
 *   node scripts/make-letter.js --spec letter.json [--out FILE.pdf]
 *   ... | node scripts/make-letter.js --spec -        <- spec on STDIN, no temp file
 *   node scripts/make-letter.js --selftest
 *
 * SPEC
 *   {
 *     "from":      "agile-lets",              // key in ~/.config/od/letterheads.json
 *     "to":        ["Corporation Tax", "HM Revenue and Customs",
 *                   "BX9 1AX", "United Kingdom"],
 *     "date":      "28 August 2026",          // optional, caller supplies
 *     "ref":       "Ref: Self Assessment UTR 1234567890",
 *     "salutation":"Dear Sir or Madam",
 *     "body":      ["First paragraph.", "Second paragraph."],
 *     "signoff":   "Yours faithfully",        // optional
 *     "signatory": "Kevin Brittain",          // optional, defaults from letterhead
 *     "title":     "Director",                // optional, defaults from letterhead
 *     "compact":   true                       // optional: 10pt and tighter spacing, so an
 *                                             // approved long letter stays on one page
 *   }
 *
 * The `to` block is what send-letter.py compares against Pingen's own reading,
 * so it must be the address EXACTLY as it should appear on the envelope.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');

const OUT_DIR = path.join(os.homedir(), 'knowledge-os', 'attachments');
const LETTERHEADS = path.join(os.homedir(), '.config', 'od', 'letterheads.json');

// Geometry, in millimetres. The address values are measured, not chosen.
const ADDRESS_TOP_MM = 64;
const ADDRESS_LEFT_MM = 25;

// PINGEN'S PUBLISHED WINDOW (help.pingen.com/en/templates-and-postal-requirements/
// layout-requirements, read 2 Dec 2026): for a left window the address area is
// 22mm from the left, 60mm from the top, 85.5mm x 25.5mm, so it ends 107.5mm
// across and 85.5mm down. The address must sit FULLY inside it, at 9pt or more.
// The builder keeps every line SAFETY_MM (1.5mm) inside those edges, because a line on
// the edge is the line Pingen drops (finding 20261106-agent-dispatch-1226: the
// postcode line came back blank).
const WINDOW = { left: 22, top: 60, right: 107.5, bottom: 85.5 };
const SAFETY_MM = 1.5;
// addressFit() plans to a stricter edge than verifyLayout() checks, because its
// line-box estimate runs about 0.2mm short of the box Chromium really prints.
const PLAN_SLACK_MM = 0.5;
const MIN_ADDRESS_PT = 9;
// Six lines cannot end inside the window at 9pt from 64mm, so a six-line
// block starts 1.5mm higher, still inside the window's top edge with room.
const SIX_LINE_TOP_MM = 62.5;
// Page margins (see the @page rule in buildHtml). Pingen restricts 5mm at
// every edge; these leave room for the footer and a clear gap.
const PAGE_TOP_MM = 20;
const PAGE_BOTTOM_MM = 25;
const PT_TO_MM = 25.4 / 72;
// Printed in the bottom margin of every page. Chromium sits the footer at the
// foot of that margin, so the bottom padding lifts it: measured 2 Dec 2026, the
// rule prints at 278.4mm and the text at 280.9-283.8mm, 13mm clear of the
// paper's bottom edge (Pingen restricts 5mm) and 25mm in from the left, clear
// of the 15mm bottom-left corner. The body ends above 272mm.
const FOOTER_TEMPLATE = '<div style="width:100%;box-sizing:border-box;padding:0 25mm 8mm 25mm;' +
  'font-family:Helvetica,Arial,sans-serif;font-size:8pt;color:#444;text-align:center;' +
  '-webkit-print-color-adjust:exact;"><div style="border-top:0.4pt solid #999;padding-top:2mm;">' +
  '{{FOOTER}}</div></div>';

// Font size and line spacing for an address of `n` lines, chosen so the last
// line ENDS at least SAFETY_MM above the window's bottom edge. Larger type and
// looser spacing first. A line's printed box is about one font size tall, set
// in the middle of its line pitch, so the block ends at
//   top + n * pitch - (pitch - size) / 2.
function addressFit(n) {
  const top = n >= 6 ? SIX_LINE_TOP_MM : ADDRESS_TOP_MM;
  const limit = WINDOW.bottom - SAFETY_MM - PLAN_SLACK_MM;
  const candidates = [[11, 1.25], [10.5, 1.2], [10, 1.15], [9.5, 1.15], [9, 1.15], [9, 1.08]];
  for (const [fontPt, lineHeight] of candidates) {
    const pitch = fontPt * lineHeight;
    const endMm = top + (n * pitch - (pitch - fontPt) / 2) * PT_TO_MM;
    if (endMm <= limit) return { topMm: top, fontPt, lineHeight, endMm: Number(endMm.toFixed(2)) };
  }
  return null;
}

// Refusals EXIT when this runs as a command and THROW when required as a
// module or exercised by the selftest, so a test can assert on the refusal
// instead of the runner being killed by the guard it is testing.
let THROW_ON_REFUSE = require.main !== module;  // tests and module users get throws

function die(msg) {
  if (THROW_ON_REFUSE) throw new Error('LETTER REFUSED: ' + msg);
  console.error('LETTER REFUSED: ' + msg);
  process.exit(1);
}

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function loadLetterheads() {
  try { return JSON.parse(fs.readFileSync(LETTERHEADS, 'utf8')); }
  catch { return {}; }
}

// Validation is strict because the output gets printed and posted at about
// £2.50 a go, and a letter with a two-line address is a letter that comes back.
// Characters the letter's font (Helvetica, as Chromium embeds it on this Mac)
// draws itself: Basic Latin, Latin-1 and Latin Extended-A, plus common
// typographic punctuation. Measured 2 Dec 2026 by printing every character
// from U+0020 to U+024F through this template and reading the fonts back out
// of the PDF: all of U+0020-U+017F and the punctuation below printed in
// Helvetica; parts of U+0180-U+024F fell back to Arial, and CJK fell back to
// Type3 glyph drawings, which the pre-flight then (rightly) refuses as shapes
// in the address window. So the builder refuses them first, by name.
const ADDRESS_PUNCTUATION = '–—‘’‚“”„†‡•…‰‹›€™';
function undrawable(line) {
  for (const ch of String(line)) {
    const cp = ch.codePointAt(0);
    if ((cp >= 0x20 && cp <= 0x7e) || (cp >= 0xa0 && cp <= 0x17f)) continue;
    if (ADDRESS_PUNCTUATION.includes(ch)) continue;
    return ch;
  }
  return null;
}

function validate(spec) {
  if (!spec || typeof spec !== 'object') die('spec must be an object');
  // BLANK LINES GO FIRST (attack on PR 1077, 2 Dec 2026). Pingen refuses an
  // address with a blank line in it, and the declared address on the card is
  // compared line by line, so a blank or whitespace-only `to` line is dropped
  // before anything is counted or laid out, and the caller is told.
  if (Array.isArray(spec.to)) {
    const kept = spec.to.filter((l) => String(l == null ? '' : l).trim());
    if (kept.length !== spec.to.length) {
      console.error(`make-letter: dropped ${spec.to.length - kept.length} blank address line(s) ` +
                    'from `to`; Pingen refuses blank lines in an address.');
      spec.to = kept;
    }
  }
  const to = spec.to;
  if (!Array.isArray(to) || to.filter((l) => String(l || '').trim()).length < 3) {
    die('`to` needs at least 3 non-empty address lines (name, street or office, postcode). ' +
        'Pingen reads this off the page; a short address is an undeliverable letter.');
  }
  if (to.some((l) => /^\s*to:\s*$/i.test(String(l)))) {
    die('`to` contains a bare "To:" line. That exact defect put six HMRC letters ' +
        'in the returned pile — the address block must hold ONLY the address.');
  }
  // The postcode sits ALONE on the last line (or the line above "United Kingdom"). Pingen reads the
  // recipient through the envelope window and rejected the approved TMW letter of 15 Oct 2026 with
  // address_zip_invalid on a last line of "Northampton NN3 6NW", while "LS78 1LB" alone passed the
  // same run (finding 20261015-agent-dispatch-906). Mirrors postcode_line_problem in
  // scripts/agent_email_format.py, which gates the same block BEFORE Kevin approves it.
  const POSTCODE = /\b[A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2}\b/i;
  const COUNTRIES = ['united kingdom', 'uk', 'great britain', 'england', 'scotland', 'wales', 'northern ireland'];
  let lines = to.map((l) => String(l || '').trim()).filter(Boolean);
  if (COUNTRIES.includes(lines[lines.length - 1].toLowerCase().replace(/\.+$/, ''))) lines = lines.slice(0, -1);
  if (lines.length && lines.some((l) => POSTCODE.test(l))) {
    const last = lines[lines.length - 1];
    if (!new RegExp(`^${POSTCODE.source}$`, 'i').test(last)) {
      die(`the postcode must sit alone on the last line of \`to\` (or the line above "United Kingdom"), ` +
          `and "${last}" does not. Pingen rejected exactly this with address_zip_invalid on 15 Oct 2026: ` +
          'write the town and the postcode on two lines.');
    }
  }
  to.forEach((l, i) => {
    const ch = undrawable(l);
    if (ch) {
      const cp = ch.codePointAt(0).toString(16).toUpperCase().padStart(4, '0');
      die(`address line ${i + 1} ("${String(l).trim()}") holds "${ch}" (U+${cp}), which the ` +
          "letter's font cannot draw. Chromium would print it in a fallback font or as shapes, " +
          'and the pre-flight would refuse the letter. Write the address in Latin characters ' +
          'as Royal Mail expects. Nothing was written.');
    }
  });
  const nonEmpty = to.filter((l) => String(l || '').trim()).length;
  if (!addressFit(nonEmpty)) {
    die(`\`to\` has ${nonEmpty} lines, and Pingen's address window is 25.5mm tall: more than six ` +
        `lines cannot fit inside it at its ${MIN_ADDRESS_PT}pt minimum. Shorten the address ` +
        '(put the department on the name line, drop the country line for a UK address).');
  }
  const body = spec.body;
  if (!Array.isArray(body) || !body.filter((p) => String(p || '').trim()).length) {
    die('`body` must be a non-empty array of paragraphs');
  }
  const heads = loadLetterheads();
  if (spec.from && !heads[spec.from]) {
    die(`unknown letterhead "${spec.from}". Known: ${Object.keys(heads).join(', ') || '(none configured)'}`);
  }
  return true;
}

function buildHtml(spec) {
  // "compact": true — tighter type and spacing keep every word of a long letter
  // on one page. Written because Pingen graded THIS template's second page
  // "action_required" (measured 4 Sep 2026). The cause was found on 2 Dec 2026:
  // with every page margin at 0, text that flowed over printed inside Pingen's
  // 5mm edge strip. The @page rule below fixes that, so a letter may now run
  // to two pages; compact stays for a letter that reads better on one.
  const compact = !!spec.compact;
  const heads = loadLetterheads();
  const head = (spec.from && heads[spec.from]) || {};
  const to = spec.to.map((l) => String(l).trim()).filter(Boolean);
  const signatory = spec.signatory || head.signatory || '';
  const title = spec.title || head.title || '';

  const fit = addressFit(to.length) || addressFit(6);
  return `<!doctype html><meta charset="utf-8"><style>
  /* PAGE MARGINS ARE PINGEN'S, NOT TASTE (2 Dec 2026, findings
     20261124-agent-dispatch-1438 and 20261106-agent-dispatch-1226).
     Pingen refuses ("action_required") any page with content within 5mm of an
     edge or in the 15mm bottom-left corner (help.pingen.com, Layout
     requirements). This template used to set every page margin to 0 and pad
     only the top of page 1, so a body that flowed onto page 2 printed its last
     page-1 line at 293.5mm and its first page-2 line at 1.2mm: both inside the
     restricted strip. That is why "a letter whose body flows onto page 2" was
     graded action_required while a one-page letter passed. Page 1 keeps a zero
     top margin so the absolute address block still measures from the paper
     edge; every page keeps a real bottom margin, and later pages a real top. */
  @page { size: 210mm 297mm; margin: ${PAGE_TOP_MM}mm 0 ${PAGE_BOTTOM_MM}mm 0; }
  @page :first { margin-top: 0; }
  html, body { margin: 0; padding: 0; }
  body { font-family: Helvetica, Arial, sans-serif; font-size: ${compact ? '10pt' : '11pt'};
         line-height: ${compact ? '1.32' : '1.45'}; color: #000; }
  /* Absolute, because Pingen reads the recipient out of the envelope window
     and this position is measured against the live API. See the header.
     Size and spacing come from addressFit(): every line must END inside the
     window (Pingen: 60mm to 85.5mm from the top) with a safety margin, at no
     less than Pingen's 9pt minimum. The old rule (8pt from five lines) put a
     six-line address's postcode at 84.1-86.9mm, across the window's bottom
     edge, and used a size below Pingen's minimum. white-space: pre keeps one
     address line on one printed line; a wrap would add a line Pingen reads. */
  .to { position: absolute; top: ${fit.topMm}mm; left: ${ADDRESS_LEFT_MM}mm;
        white-space: pre; line-height: ${fit.lineHeight};
        /* No ligatures in the address: Chromium prints "fi" as one glyph with
           a zero-width label behind it, and the pre-flight refuses any
           zero-width character in the postage area (2 Dec 2026). */
        font-variant-ligatures: none; font-feature-settings: "liga" 0, "clig" 0;
        font-size: ${fit.fontPt}pt; }
  .sender { position: absolute; top: 20mm; right: 25mm; text-align: right;
            font-size: 10pt; }
  .main { padding: 105mm 25mm 0 25mm; }
  .date { text-align: right; margin-bottom: 10mm; }
  .ref  { font-weight: bold; margin-bottom: 6mm; }
  p { margin: 0 0 ${compact ? '3mm' : '4.5mm'} 0; }
  .sig { margin-top: ${compact ? '8mm' : '14mm'}; }
  .sig .name { margin-top: ${compact ? '10mm' : '16mm'}; }
  /* The footer is NOT laid out in the page: render() prints it in each page's
     bottom margin as Chromium's footer template. A position:fixed footer sat
     over the body text once the page kept a bottom margin, and printed on
     page 1 only. */
  .foot { display: none; }
  </style>
  ${head.name ? `<div class="sender">${esc(head.name)}</div>` : ''}
  <div class="to">${to.map(esc).join('\n')}</div>
  <div class="main">
    ${spec.date ? `<div class="date">${esc(spec.date)}</div>` : ''}
    ${spec.ref ? `<div class="ref">${esc(spec.ref)}</div>` : ''}
    ${spec.salutation ? `<p>${esc(spec.salutation)}</p>` : ''}
    ${spec.body.map((p) => `<p>${esc(p)}</p>`).join('\n    ')}
    <div class="sig">
      ${spec.signoff ? `<p>${esc(spec.signoff)}</p>` : ''}
      ${signatory ? `<p class="name">${esc(signatory)}</p>` : ''}
      ${title ? `<p>${esc(title)}</p>` : ''}
    </div>
  </div>
  ${head.footer ? `<div class="foot">${esc(head.footer)}</div>` : ''}`;
}

// THE SELF-CHECK (28 Aug 2026)
//
// A real headless agent generated a letter with this tool and reported that it
// had "opened the PDF locally for visual verification". It cannot see anything.
// Its success meant only that the script exited zero, and it said more than it
// knew. In a pipeline that posts to HMRC at about £2.50 a letter, that is the
// gap that produces a confident wrong result.
//
// So the tool checks its own work, at RENDER time, against the laid-out page
// rather than against the CSS it was handed. getBoundingClientRect reports
// where the address ACTUALLY ended up: if a long letterhead pushed it, if the
// stylesheet failed, if the block overflowed, the number moves and this
// refuses. Measured against the live Pingen API, 64mm reads as "valid" and
// 71mm does not, so the tolerance is deliberately tight.
const MM_PER_PX = 25.4 / 96;
const POSITION_TOLERANCE_MM = 2;

// The printed box of each address line, in mm from the paper's top-left. One
// rect per printed line: a range over the block's text gives a rect per line
// box, so a line that wrapped shows up as an extra rect.
async function measureAddress(page) {
  return page.evaluate(() => {
    const el = document.querySelector('.to');
    if (!el) return null;
    const r = el.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(el);
    const lines = Array.from(range.getClientRects())
      .filter((q) => q.width > 0 && q.height > 0)
      .map((q) => ({ top: q.top, bottom: q.bottom, left: q.left, right: q.right }));
    return { top: r.top, left: r.left, text: el.textContent, lines,
             fontPx: parseFloat(getComputedStyle(el).fontSize) };
  });
}

// A line too wide for the window is set smaller, never below Pingen's 9pt
// minimum. Smaller type only moves the bottom edge up, so the height still fits.
async function fitAddressWidth(page) {
  for (let i = 0; i < 8; i += 1) {
    const got = await measureAddress(page);
    if (!got || !got.lines.length) return;
    const widest = Math.max(...got.lines.map((l) => l.right)) * MM_PER_PX;
    const pt = got.fontPx * 0.75;
    if (widest <= WINDOW.right - SAFETY_MM || pt - 0.5 < MIN_ADDRESS_PT) return;
    await page.evaluate((next) => { document.querySelector('.to').style.fontSize = `${next}pt`; },
      pt - 0.5);
  }
}

async function verifyLayout(page, expectedLines) {
  const got = await measureAddress(page);
  if (!got) die('the address block did not render at all');
  const topMm = got.top * MM_PER_PX;
  const leftMm = got.left * MM_PER_PX;
  const want = expectedLines.map((l) => String(l).trim()).filter(Boolean);
  const plannedTop = (addressFit(want.length) || {}).topMm || ADDRESS_TOP_MM;
  if (Math.abs(topMm - plannedTop) > POSITION_TOLERANCE_MM ||
      Math.abs(leftMm - ADDRESS_LEFT_MM) > POSITION_TOLERANCE_MM) {
    die(`the address rendered at ${topMm.toFixed(1)}mm/${leftMm.toFixed(1)}mm, not ` +
        `${plannedTop}mm/${ADDRESS_LEFT_MM}mm. Pingen reads the recipient out of the ` +
        'envelope window, so this letter would come back. Nothing was written.');
  }
  const rendered = got.text.split('\n').map((l) => l.trim()).filter(Boolean);
  if (rendered.length !== want.length || rendered.some((l, i) => l !== want[i])) {
    die('the address block on the page does not match the address requested.\n' +
        `  requested: ${JSON.stringify(want)}\n  rendered : ${JSON.stringify(rendered)}`);
  }
  // EVERY LINE, NOT JUST THE TOP-LEFT CORNER (2 Dec 2026). The old check read
  // only where the block STARTED, so a six-line address whose postcode ran
  // past the window's bottom edge, or a long first line that ran past its
  // right edge, passed and was written. Pingen needs the whole address inside.
  const boxes = got.lines.map((l) => ({
    top: l.top * MM_PER_PX, bottom: l.bottom * MM_PER_PX,
    left: l.left * MM_PER_PX, right: l.right * MM_PER_PX }));
  if (boxes.length !== want.length) {
    die(`the address printed as ${boxes.length} lines, not ${want.length}: a line wrapped or ` +
        'merged, and Pingen would read a different address. Nothing was written.');
  }
  const limits = { top: WINDOW.top + SAFETY_MM, bottom: WINDOW.bottom - SAFETY_MM,
                   left: WINDOW.left + SAFETY_MM, right: WINDOW.right - SAFETY_MM };
  const problems = [];
  boxes.forEach((b, i) => {
    const name = `line ${i + 1} ("${want[i]}")`;
    if (b.top < limits.top) problems.push(`${name} starts at ${b.top.toFixed(1)}mm from the top, ${(limits.top - b.top).toFixed(1)}mm above the ${limits.top}mm limit`);
    if (b.bottom > limits.bottom) problems.push(`${name} ends at ${b.bottom.toFixed(1)}mm from the top, ${(b.bottom - limits.bottom).toFixed(1)}mm below the ${limits.bottom}mm limit`);
    if (b.left < limits.left) problems.push(`${name} starts ${b.left.toFixed(1)}mm from the left, ${(limits.left - b.left).toFixed(1)}mm left of the ${limits.left}mm limit`);
    if (b.right > limits.right) problems.push(`${name} ends ${b.right.toFixed(1)}mm from the left, ${(b.right - limits.right).toFixed(1)}mm past the ${limits.right}mm limit: shorten it or split it across two lines`);
  });
  const fontPt = got.fontPx * 0.75;
  if (fontPt < MIN_ADDRESS_PT - 0.01) problems.push(`the address is set at ${fontPt}pt, below Pingen's ${MIN_ADDRESS_PT}pt minimum`);
  if (problems.length) {
    die('the address does not sit inside the envelope window (Pingen: 22-107.5mm across, ' +
        `60-85.5mm down; this tool keeps ${SAFETY_MM}mm clear of each edge). Nothing was written.\n  ` +
        problems.join('\n  '));
  }
  return { topMm: Number(topMm.toFixed(2)), leftMm: Number(leftMm.toFixed(2)),
           lines: rendered.length, fontPt: Number(fontPt.toFixed(2)),
           lastLineEndsMm: Number(Math.max(...boxes.map((b) => b.bottom)).toFixed(2)),
           widestLineEndsMm: Number(Math.max(...boxes.map((b) => b.right)).toFixed(2)) };
}

async function render(html, outPath, expectedLines) {
  let chromium;
  for (const mod of ['playwright-core', '@playwright/test',
                     path.join(path.resolve(__dirname, '..'), 'node_modules', 'playwright-core')]) {
    try { ({ chromium } = require(mod)); break; } catch { /* next */ }
  }
  if (!chromium) die('playwright not found. Run npm install in the repo.');
  const browser = await chromium.launch({ headless: true });
  let verified = null;
  try {
    const page = await browser.newPage();
    await page.setContent(html, { waitUntil: 'load' });
    // Verify BEFORE writing. A refused letter must leave no file behind for
    // something downstream to pick up and post.
    await fitAddressWidth(page);
    verified = await verifyLayout(page, expectedLines);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    // printBackground off: this is a letter, not a web page.
    // preferCSSPageSize: the @page rule carries the margins Pingen needs and
    // the 210 x 297mm sheet. Chromium prints it as 209.89 x 297.01mm (whole
    // points): A4 within tolerance, as format 'A4' (210.2 x 297.3mm) was too.
    const footer = await page.evaluate(() => {
      const el = document.querySelector('.foot');
      return el ? el.innerHTML : '';   // already escaped by buildHtml
    });
    await page.pdf({
      path: outPath, printBackground: false, preferCSSPageSize: true,
      displayHeaderFooter: !!footer,
      headerTemplate: '<span></span>',
      footerTemplate: footer ? FOOTER_TEMPLATE.replace('{{FOOTER}}', footer) : '<span></span>',
    });
  } finally {
    await browser.close();
  }
  return { outPath, verified };
}

function outputPath(spec, explicit) {
  if (explicit) return path.resolve(explicit.replace(/^~(?=$|\/)/, os.homedir()));
  // Default INTO the attachments directory, because that is the only place
  // send-letter.py and agent-browser.js will send a file from. A generator
  // that writes somewhere else just moves the problem.
  const slug = String(spec.name || spec.ref || spec.to[0] || 'letter')
    .replace(/[^A-Za-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 60) || 'letter';
  return path.join(OUT_DIR, `${slug}.pdf`);
}

function selftest() {
  THROW_ON_REFUSE = true;
  const cases = [];
  const check = (name, fn) => {
    try { cases.push([name, !!fn()]); } catch { cases.push([name, false]); }
  };
  const refuses = (spec) => {
    try { validate(spec); return false; } catch { return true; }
  };
  const ok = { from: 'agile-lets', to: ['Corporation Tax', 'HM Revenue and Customs', 'BX9 1AX'],
               body: ['Hello.'] };

  check('accepts a well-formed spec', () => validate(ok));
  check('refuses a two-line address', () => refuses({ ...ok, to: ['A', 'B'] }));
  check('refuses an empty body', () => refuses({ ...ok, body: [] }));
  check('refuses an unknown letterhead', () => refuses({ ...ok, from: 'nope' }));
  // The exact defect that cost six HMRC letters.
  check('refuses a bare "To:" line in the address',
    () => refuses({ ...ok, to: ['To:', 'Corporation Tax', 'HM Revenue and Customs', 'BX9 1AX'] }));

  const html = buildHtml(ok);
  check('address block is pinned at the measured 64mm',
    () => /top:\s*64mm/.test(html) && /left:\s*25mm/.test(html));
  check('address block holds only the address',
    () => /<div class="to">Corporation Tax\nHM Revenue and Customs\nBX9 1AX<\/div>/.test(html));
  check('escapes HTML in caller-supplied text',
    () => !buildHtml({ ...ok, body: ['<script>x</script>'] }).includes('<script>x'));
  check('default output lands in the attachments directory',
    () => outputPath(ok).startsWith(OUT_DIR + path.sep));

  cases.forEach(([n, pass]) => console.log((pass ? 'PASS ' : 'FAIL ') + n));
  const bad = cases.filter(([, p]) => !p).map(([n]) => n);
  if (bad.length) { console.error(`selftest FAILED: ${bad.join(', ')}`); process.exit(1); }
  console.log(`\n${cases.length} checks passed.`);
}

function arg(list, name) {
  const i = list.indexOf('--' + name);
  return i >= 0 ? list[i + 1] : null;
}

async function main() {
  const rest = process.argv.slice(2);
  if (rest.includes('--selftest')) return selftest();
  const specPath = arg(rest, 'spec');
  if (!specPath) die('--spec FILE.json or --spec - (stdin) is required (or --selftest)');
  // `--spec -` reads STDIN, and it is the route agents should use.
  //
  // WHY (28 Aug 2026). A real headless agent ran this tool, found it could not
  // write to its own $AGENT_SLOT_SCRATCH, and quietly fell back to /tmp —
  // leaving both the spec and the finished letter world-readable at
  // -rw-r--r-- until reboot. A letter carries creditor, tenant and legal
  // detail. Nothing errored and the agent reported success.
  //
  // Not the command line either: argv is readable by any process via ps and
  // lands in session transcripts, which is the same rule that keeps tokens out
  // of arguments. Stdin touches neither. With no --out the PDF lands in the
  // attachments directory, so a correct run writes exactly one file, in the
  // one place the sending scripts read from.
  let raw;
  try {
    raw = specPath === '-'
      ? fs.readFileSync(0, 'utf8')
      : fs.readFileSync(specPath, 'utf8');
  } catch (e) { die(`could not read ${specPath === '-' ? 'stdin' : specPath}: ${e.message}`); }
  let spec;
  try { spec = JSON.parse(raw); }
  catch (e) { die(`spec is not valid JSON: ${e.message}`); }
  validate(spec);
  const out = outputPath(spec, arg(rest, 'out'));
  const { verified } = await render(buildHtml(spec), out, spec.to);
  console.log(JSON.stringify({
    pdf: out, bytes: fs.statSync(out).size, to: spec.to,
    // MEASURED off the laid-out page, not the CSS. Quote this, not an eyeball:
    // a headless agent cannot look at a PDF and must not say it did.
    verifiedAddressPositionMm: { top: verified.topMm, left: verified.leftMm },
    verifiedAddressLines: verified.lines,
    // Every line was measured inside Pingen's window (60-85.5mm down,
    // 22-107.5mm across) with 1.5mm to spare; these are the outer edges.
    verifiedAddressFit: { fontPt: verified.fontPt, lastLineEndsMm: verified.lastLineEndsMm,
                          widestLineEndsMm: verified.widestLineEndsMm },
    next: 'python3 scripts/send-letter.py prepare <taskId>  (checks what Pingen actually reads)',
  }, null, 2));
}

if (require.main === module) main().catch((e) => { console.error('ERROR', e.message); process.exit(1); });
module.exports = { buildHtml, validate, outputPath, ADDRESS_TOP_MM, ADDRESS_LEFT_MM, OUT_DIR,
                   WINDOW, SAFETY_MM, MIN_ADDRESS_PT, addressFit,
                   // Exported for the layout back-test only: a guard nobody has
                   // watched fire is not a guard.
                   __renderForTest: render };
