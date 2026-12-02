#!/usr/bin/env python3
"""Measure a letter PDF against Pingen's published layout rules BEFORE upload.

WHY THIS EXISTS (2 Dec 2026)
Three approved letters sat stopped because Pingen graded them
`action_required` and send-letter.py rightly would not post them:

  finding 20261106-agent-dispatch-1226  a 5-page pack: Pingen read three of the
                                         four declared address lines; the
                                         postcode line came back blank.
  finding 20261124-agent-dispatch-1438  a 2-page letter (two tasks): Pingen
                                         rejected the layout.

Both were found only AFTER an upload, by reading Pingen's verdict, and the
agent then had to guess what to move. Every rule Pingen grades a layout by is
published, and every one of them is a measurement this machine can make. So
`send-letter.py prepare` now measures the PDF first and refuses, naming the
page, the line and the millimetres, before Pingen is called at all.

PINGEN'S RULES (help.pingen.com, read 2 Dec 2026)
  templates-and-postal-requirements/layout-requirements
    Address area (left window): 22mm from the left, 60mm from the top,
      85.5mm x 25.5mm. The address must sit FULLY inside it, 9pt minimum.
    Postage area, page 1: 20mm from the left, 40mm from the top,
      89.5mm x 47.5mm. Nothing but the address may sit in it.
    Every page: nothing within 5mm of any edge, nothing in the 15mm
      bottom-left corner.
  templates-and-postal-requirements/letter-standards
    A4 (210 x 297mm), at most 8 MB.
  fix-and-enhance-letters/content-in-restricted-areas,
  fix-and-enhance-letters/issue-with-recipient-address
    Either fault grades the letter "Action required".
  www.pingen.com/en/document-validation
    A4 portrait; fonts embedded; no content as annotations or forms.

The page text says the address and postage rules are page-1 rules; the margin
rules are every-page rules. The 15mm corner is read here as a 15 x 15mm square
(the text gives one number). Measurements use PyMuPDF's text boxes, which run
from the font's ascender to its descender, so a line judged inside here has
its ink inside too.

This module never posts, never uploads and never changes a file. It is the
stricter, local half of the check; Pingen's own grade, read back by
`prepare`, stays the final word.

USAGE
    python3 scripts/letter_preflight.py check FILE.pdf [--address "Line 1|Line 2|..."]
"""

import argparse
import json
import os
import re
import sys

PT_TO_MM = 25.4 / 72

# Pingen's published geometry, millimetres from the page's top-left corner.
ADDRESS_AREA = (22.0, 60.0, 107.5, 85.5)          # x0, y0, x1, y1
POSTAGE_AREA = (20.0, 40.0, 109.5, 87.5)
EDGE_MM = 5.0
CORNER_MM = 15.0
MIN_ADDRESS_PT = 9.0
A4_MM = (210.0, 297.0)
MAX_BYTES = 8 * 1024 * 1024

# Slack for rounding only. Chromium prints "A4" as 209.9 x 297.0mm or
# 210.2 x 297.3mm depending on how the size is asked for, and both have been
# graded "valid"; a US Letter page (215.9 x 279.4mm) is far outside this.
SIZE_TOL_MM = 1.5
EDGE_TOL_MM = 0.3

# At most this many faults per kind are spelled out; the rest are counted.
REPORT_LIMIT = 4


class PreflightUnavailable(Exception):
    """The PDF could not be measured, so nothing can be said about it."""


def _mm(rect):
    return tuple(v * PT_TO_MM for v in rect)


def _snippet(text):
    text = " ".join(str(text or "").split())
    return text if len(text) <= 28 else text[:25] + "..."


def _is_blank_fill(colour):
    return colour is None or all(c >= 0.99 for c in colour)


# MuPDF character flags: the glyph is filled (16) or stroked (32). Text in
# render mode 3 (invisible) carries neither, and alpha 0.
_FILLED, _STROKED = 16, 32


def _text_flags(fitz):
    # TEXT_IGNORE_ACTUALTEXT: read the glyphs that PRINT, not a hidden
    # /ActualText label riding on them (attack on PR 1077, 2 Dec 2026: the page
    # printed one address and the labels carried the declared one). MuPDF still
    # appends the label's characters, each with a zero-width box at the end of
    # the run, so _span_text drops any character with no width.
    return fitz.TEXTFLAGS_RAWDICT | fitz.TEXT_IGNORE_ACTUALTEXT


def _span_text(span):
    """The printed characters of a rawdict span and their box, or ('', None)."""
    kept = [c for c in span.get("chars", []) if c["bbox"][2] - c["bbox"][0] > 0.01]
    if not kept:
        return "", None
    box = (min(c["bbox"][0] for c in kept), min(c["bbox"][1] for c in kept),
           max(c["bbox"][2] for c in kept), max(c["bbox"][3] for c in kept))
    return "".join(c["c"] for c in kept), box


def _invisible(span):
    if span.get("alpha", 255) == 0:
        return True
    flags = span.get("char_flags")
    return flags is not None and not flags & (_FILLED | _STROKED)


# ── THE POSTAGE AREA IS AN ALLOW-LIST (coordinator's ruling, 2 Dec 2026) ────
# Two rounds of attack on PR 1077 each found a way to print one address while
# the text layer said another (hidden /ActualText labels, hairline outlines,
# invisible text, a zero-width font under a faint, white or covered copy of
# the declared address). Chasing tricks one at a time does not end, so inside
# the postage area (20-109.5mm across, 40-87.5mm down on page 1) the pre-flight
# accepts ONLY text that meets every rule below, and refuses anything else by
# name. Outside the postage area the ordinary checks apply.
#   1. plain fill (render mode 0), fully opaque;
#   2. a dark colour: every RGB channel at or below DARK_MAX (0.35). The
#      builder writes the address in black (#000);
#   3. every character has a positive advance width. A zero-width character
#      is a refusal, never a drop. This also refuses /ActualText on an address
#      line: MuPDF appends the label as zero-width characters. The builder
#      turns ligatures off in the address, the one place Chromium used them;
#   4. an embedded font that is not Type 3;
#   5. size: below MIN_ADDRESS_PT (9pt) is a warning, as before; below
#      MIN_LEGIBLE_PT (6pt) is a refusal.
# And NOTHING else may be drawn there: any path (filled or stroked, any
# colour, white included), image, shading or clip that cuts into the area.
# The builder draws nothing in the postage area but the address text
# (measured: MuPDF's draw log for a builder letter shows only filled text
# there; its one path, the footer rule, prints at 278mm).
DARK_MAX = 0.35
MIN_LEGIBLE_PT = 6.0
ZERO_WIDTH_PT = 0.01


def _font_key(name):
    """Comparable font name: no subset prefix, no style or foundry suffix."""
    s = str(name or "").split("+")[-1].lower()
    for suffix in ("regular", "psmt", "mt"):
        s = s.replace(suffix, "")
    return "".join(ch for ch in s if ch.isalpha())


# NO OPTIONAL CONTENT (coordinator's ruling, 2 Dec 2026, round 3 of the attack
# on PR 1077). A layer can be shown on screen and hidden in print, or the other
# way round, so the text this check reads need not be the text that prints.
# Layers have no place in a letter, so ANY optional content refuses the PDF,
# read from the file's structure, never from a rendered view: /OCProperties in
# the catalogue, an /OC key on any object (page, XObject, annotation), or a
# marked-content /OC tag in a page or form content stream. make-letter.js
# writes none.
_OC_TAG = re.compile(rb"/OC(?![A-Za-z0-9_.#-])")


def _optional_content(doc):
    """Plain-English list of where the PDF carries optional content."""
    found = []
    if doc.xref_get_key(doc.pdf_catalog(), "OCProperties")[0] != "null":
        found.append("the document catalogue declares layers (/OCProperties)")
    keyed, tagged = 0, 0
    for x in range(1, doc.xref_length()):
        try:
            if doc.xref_get_key(x, "OC")[0] != "null":
                keyed += 1
            is_form = doc.xref_get_key(x, "Subtype") == ("name", "/Form")
            if doc.xref_is_stream(x) and is_form and _OC_TAG.search(doc.xref_stream(x) or b""):
                tagged += 1
        except Exception:                                     # noqa: BLE001
            continue                    # a free or broken object slot holds no content
    for page in doc:
        if _OC_TAG.search(page.read_contents() or b""):
            tagged += 1
    if keyed:
        found.append(f"{keyed} object(s) carry an /OC layer key")
    if tagged:
        found.append(f"{tagged} content stream(s) carry /OC layer tags")
    return found


def _postage_allow_list(page, fitz):
    problems = []
    fonts = page.get_fonts()
    type3 = [f for f in fonts if f[2] == "Type3"]
    allowed_fonts = {_font_key(f[3]) for f in fonts if f[2] != "Type3" and f[1] != "n/a"}
    allowed_fonts.discard("")

    def where(box):
        page_mm = _mm(page.rect)
        box = (max(box[0], 0), max(box[1], 0), min(box[2], page_mm[2]), min(box[3], page_mm[3]))
        return f"{box[0]:.1f}-{box[2]:.1f}mm across, {box[1]:.1f}-{box[3]:.1f}mm down"

    # Everything MuPDF draws, from its own draw log. Only filled text may be
    # here; the text itself is judged character by character below.
    drawn = []
    for kind, rect in page.get_bboxlog():
        box = _mm(rect)
        if not _overlaps(box, POSTAGE_AREA) or kind in ("fill-text", "ignore-text"):
            continue                    # ignore-text is reported as invisible text
        if kind.startswith("clip") and box[0] <= POSTAGE_AREA[0] and box[1] <= POSTAGE_AREA[1] \
                and box[2] >= POSTAGE_AREA[2] and box[3] >= POSTAGE_AREA[3]:
            continue                    # a clip round the whole area hides nothing in it
        label = {"fill-path": "a filled shape", "stroke-path": "a stroked line",
                 "fill-image": "an image", "fill-imgmask": "an image mask",
                 "fill-shade": "a shading", "stroke-text": "outlined (stroked) text"}.get(
                     kind, f"a drawing operation ({kind})")
        drawn.append(f"page 1: {label} is drawn in the postage area ({where(box)}); only the "
                     "address text may be there, and a shape of any colour, white included, "
                     "can hide or fake it")
    problems.extend(_capped(drawn, "drawings in the postage area"))

    if type3:
        problems.append("page 1 carries a Type 3 font (glyphs drawn as shapes), so text in the "
                        "postage area cannot be proved to be an embedded outline font. Use an "
                        "embedded TrueType or OpenType font on page 1")

    # Render mode, from MuPDF's text trace: 0 = fill only. A stroke (1) or a
    # fill-and-stroke (it appears as a fill AND a stroke) is not mode 0.
    trace = []
    for s in page.get_texttrace():
        box = _mm(s["bbox"])
        if not _overlaps(box, POSTAGE_AREA):
            continue
        text = "".join(chr(c[0]) for c in s.get("chars", []) if c[0] > 0)
        if s.get("type") != 0:
            trace.append(f'page 1: postage-area text "{_snippet(text)}" is not plain filled text '
                         f"(render type {s.get('type')}); only render mode 0 is accepted")
        elif float(s.get("opacity", 1)) < 0.999:
            trace.append(f'page 1: postage-area text "{_snippet(text)}" is {s.get("opacity"):.3f} '
                         "opaque; only fully opaque text is accepted")
    problems.extend(_capped(trace, "text runs with the wrong render mode or opacity"))

    spans = []
    for block in page.get_text("rawdict", flags=_text_flags(fitz)).get("blocks", []):
        for line in block.get("lines", []):
            for s in line.get("spans", []):
                if s.get("chars") and _overlaps(_mm(s["bbox"]), POSTAGE_AREA):
                    spans.append(s)
    text_faults = {}               # one list per rule, each capped on its own

    def fault(rule, msg):
        text_faults.setdefault(rule, []).append(msg)

    for s in spans:
        chars = s["chars"]
        printed = "".join(c["c"] for c in chars if c["bbox"][2] - c["bbox"][0] > ZERO_WIDTH_PT)
        name = f'page 1: postage-area text "{_snippet(printed.strip() or "".join(c["c"] for c in chars))}"'
        alpha = s.get("alpha", 255)
        flags = s.get("char_flags")
        if alpha != 255:
            fault("opacity", f"{name} is {alpha}/255 opaque; only fully opaque text is accepted")
        if flags is not None and flags & (_FILLED | _STROKED | 64) != _FILLED:
            fault("mode", f"{name} is not plain filled text (character flags {flags}); only "
                               "render mode 0 is accepted")
        colour = int(s.get("color") or 0)
        rgb = ((colour >> 16) & 255, (colour >> 8) & 255, colour & 255)
        if max(rgb) > DARK_MAX * 255:
            fault("colour", f"{name} is coloured rgb{tuple(round(c / 255, 2) for c in rgb)}; "
                               f"address text must be dark (every channel at or below {DARK_MAX})")
        zero = [c["c"] for c in chars if c["bbox"][2] - c["bbox"][0] <= ZERO_WIDTH_PT]
        if zero:
            fault("zero", f"{name} has {len(zero)} character(s) with no width "
                               f"({_snippet(''.join(zero))}); a character that takes no space "
                               "either prints nowhere or carries a hidden label (/ActualText)")
        if _font_key(s.get("font")) not in allowed_fonts:
            fault("font", f"{name} is set in \"{s.get('font')}\", which is not one of the "
                               "page's embedded, non-Type 3 fonts")
        size = float(s.get("size") or 0)
        if size < MIN_LEGIBLE_PT:
            fault("size", f"{name} is set at {size:.2f}pt, below the {MIN_LEGIBLE_PT:g}pt "
                               "this check accepts in the postage area")
    for rule in ("opacity", "mode", "colour", "zero", "font", "size"):
        problems.extend(_capped(text_faults.get(rule, []), "runs with the same fault"))
    return problems


def _elements(page, fitz):
    """Every printed thing on a page as (kind, label, (x0, y0, x1, y1) in mm, size_pt).

    kind is "text", "hidden" (text that does not print: render mode 3 or alpha
    0), "image" or "drawing"."""
    out = []
    for block in page.get_text("rawdict", flags=_text_flags(fitz)).get("blocks", []):
        if block.get("type") != 0:
            continue
        for line in block.get("lines", []):
            for kind in ("text", "hidden"):
                parts = []
                for s in line.get("spans", []):
                    if (kind == "hidden") != _invisible(s):
                        continue
                    text, box = _span_text(s)
                    if text.strip():
                        parts.append((text, box, float(s.get("size") or 0)))
                if not parts:
                    continue
                box = (min(p[1][0] for p in parts), min(p[1][1] for p in parts),
                       max(p[1][2] for p in parts), max(p[1][3] for p in parts))
                out.append((kind, "".join(p[0] for p in parts), _mm(box), min(p[2] for p in parts)))
    for info in page.get_image_info():
        out.append(("image", "an image", _mm(info["bbox"]), None))
    for d in page.get_drawings():
        # ANY stroke prints, whatever its width: a width-0 stroke is the
        # thinnest line the device can draw, not an invisible one (attack on
        # PR 1077: the visible address drawn as hairline glyph outlines over
        # an invisible declared address).
        stroked = d.get("color") is not None and "s" in str(d.get("type") or "")
        if not stroked and _is_blank_fill(d.get("fill")):
            continue                      # white or unfilled, and no stroke: nothing prints
        out.append(("drawing", "a line or shape", _mm(d["rect"]), None))
    return out


def _overlaps(box, area):
    return box[0] < area[2] and box[2] > area[0] and box[1] < area[3] and box[3] > area[1]


def _outside_by(box, area):
    """Plain-English list of the ways `box` pokes out of `area`, in mm."""
    x0, y0, x1, y1 = box
    ax0, ay0, ax1, ay1 = area
    out = []
    if y0 < ay0 - EDGE_TOL_MM:
        out.append(f"starts {y0:.1f}mm from the top, {ay0 - y0:.1f}mm above the window's top edge ({ay0}mm)")
    if y1 > ay1 + EDGE_TOL_MM:
        out.append(f"ends {y1:.1f}mm from the top, {y1 - ay1:.1f}mm below the window's bottom edge ({ay1}mm)")
    if x0 < ax0 - EDGE_TOL_MM:
        out.append(f"starts {x0:.1f}mm from the left, {ax0 - x0:.1f}mm left of the window's left edge ({ax0}mm)")
    if x1 > ax1 + EDGE_TOL_MM:
        out.append(f"ends {x1:.1f}mm from the left, {x1 - ax1:.1f}mm past the window's right edge ({ax1}mm)")
    return out


def _edge_faults(box, width, height):
    x0, y0, x1, y1 = box
    lim = EDGE_MM - EDGE_TOL_MM
    out = []
    if y0 < lim:
        out.append(f"{y0:.1f}mm from the top edge")
    if height - y1 < lim:
        out.append(f"{height - y1:.1f}mm from the bottom edge")
    if x0 < lim:
        out.append(f"{x0:.1f}mm from the left edge")
    if width - x1 < lim:
        out.append(f"{width - x1:.1f}mm from the right edge")
    if not out and x0 < CORNER_MM - EDGE_TOL_MM and height - y1 < CORNER_MM - EDGE_TOL_MM:
        out.append(f"inside the {CORNER_MM:g}mm bottom-left corner "
                   f"({x0:.1f}mm from the left, {height - y1:.1f}mm from the bottom)")
    return out


def _join_lines(items):
    """Address text pieces as printed lines, top to bottom. Pieces whose
    vertical middles sit within 1mm of each other are one printed line, read
    left to right: some PDF makers split a line into several runs."""
    rows = []
    for box, text in sorted(items, key=lambda it: ((it[0][1] + it[0][3]) / 2, it[0][0])):
        mid = (box[1] + box[3]) / 2
        if rows and abs(rows[-1][0] - mid) <= 1.0:
            rows[-1][1].append((box[0], text))
        else:
            rows.append([mid, [(box[0], text)]])
    return [" ".join(" ".join(t for _x, t in sorted(parts)).split()) for _mid, parts in rows]


def _capped(lines, kind):
    if len(lines) <= REPORT_LIMIT:
        return lines
    return lines[:REPORT_LIMIT] + [f"... and {len(lines) - REPORT_LIMIT} more {kind}"]


def check_pdf(path):
    """Measure `path`. Returns a dict:

        problems       list of refusals, each naming page, item and millimetres
        warnings       list of things Pingen advises against but has graded valid
        address_lines  the text lines found in the address window on page 1
        pages          page count

    Raises PreflightUnavailable when the PDF cannot be measured at all."""
    try:
        import fitz  # PyMuPDF
    except Exception as exc:                                  # noqa: BLE001
        raise PreflightUnavailable(
            f"PyMuPDF is not installed for this python3 ({exc.__class__.__name__}), "
            "so the layout cannot be measured") from exc
    try:
        size = os.path.getsize(path)
        doc = fitz.open(path)
    except Exception as exc:                                  # noqa: BLE001
        raise PreflightUnavailable(f"the PDF could not be opened ({exc.__class__.__name__})") from exc

    problems, warnings, address = [], [], []
    try:
        if size > MAX_BYTES:
            problems.append(f"the file is {size / 1048576:.1f} MB; Pingen accepts at most 8 MB")
        if doc.page_count == 0:
            problems.append("the PDF has no pages")
        layers = _optional_content(doc)
        if layers:
            problems.append("the PDF has optional content (layers): " + "; ".join(layers)
                            + ". Layers are not allowed in a letter: a layer can show one thing "
                            "on screen and print another. Print or save it to a flat PDF")
        unembedded = set()
        for index, page in enumerate(doc):
            n = index + 1
            width, height = page.rect.width * PT_TO_MM, page.rect.height * PT_TO_MM
            if page.rotation:
                problems.append(f"page {n} is rotated {page.rotation} degrees; save it as an "
                                "upright A4 portrait page")
            if width > height + SIZE_TOL_MM:
                problems.append(f"page {n} is landscape ({width:.1f} x {height:.1f}mm); "
                                "Pingen prints A4 portrait only")
            elif abs(width - A4_MM[0]) > SIZE_TOL_MM or abs(height - A4_MM[1]) > SIZE_TOL_MM:
                problems.append(f"page {n} is {width:.1f} x {height:.1f}mm, not A4 (210 x 297mm)")

            for f in page.get_fonts():
                ext, ftype, name = f[1], f[2], f[3]
                if ext == "n/a" and ftype != "Type3":
                    unembedded.add(str(name).split("+")[-1] or "an unnamed font")

            annots = [a for a in page.annots() if not a.rect.is_empty]
            widgets = [w for w in page.widgets() if not w.rect.is_empty]
            if annots or widgets:
                problems.append(f"page {n} carries {len(annots)} annotation(s) and {len(widgets)} "
                                "form field(s) that show on the page; Pingen refuses content held "
                                "as annotations or forms. Flatten the PDF (print it to a new PDF)")

            elements = _elements(page, fitz)
            edge = []
            for kind, label, box, _pt in elements:
                if kind == "hidden":
                    continue                  # prints nothing, so it cannot touch an edge
                where = _edge_faults(box, width, height)
                if where:
                    what = f'text "{_snippet(label)}"' if kind == "text" else label
                    edge.append(f"page {n}: {what} sits {', '.join(where)}; Pingen keeps "
                                f"{EDGE_MM:g}mm clear at every edge and a {CORNER_MM:g}mm "
                                "bottom-left corner")
            problems.extend(_capped(edge, "items too near an edge"))

            if n != 1:
                continue
            address_items, small = [], []
            in_postage = [e for e in elements if _overlaps(e[2], POSTAGE_AREA)]
            in_postage.sort(key=lambda e: (e[2][1], e[2][0]))
            window = []
            for kind, label, box, pt in in_postage:
                if kind == "hidden":
                    window.append(f'page 1: invisible text "{_snippet(label)}" sits in the postage '
                                  f"area ({box[0]:.1f}-{box[2]:.1f}mm across, {box[1]:.1f}-{box[3]:.1f}mm "
                                  "down). It does not print (render mode 3 or fully transparent), "
                                  "but a reader can take it for the address, so the address on "
                                  "the envelope would not be the one checked. Remove it")
                    continue
                if kind != "text":
                    continue                  # drawings are judged by _postage_allow_list
                if _overlaps(box, ADDRESS_AREA):
                    address_items.append((box, label))
                    if pt is not None and pt < MIN_ADDRESS_PT - 0.05:
                        small.append(pt)
                out = _outside_by(box, ADDRESS_AREA)
                if out:
                    window.append(f'page 1: address-area text "{_snippet(label)}" ' + "; ".join(out)
                                  + ". Pingen reads only what sits fully inside the window "
                                  "(22-107.5mm across, 60-85.5mm down) and nothing else may sit "
                                  "within 20-109.5mm across, 40-87.5mm down")
            problems.extend(_capped(window, "items in the postage area"))
            problems.extend(_postage_allow_list(page, fitz))
            address = _join_lines(address_items)
            if small:
                warnings.append(f"the address is set at {min(small):.1f}pt; Pingen asks for "
                                f"{MIN_ADDRESS_PT:g}pt or more (smaller type has been graded "
                                "valid, so this alone does not refuse)")
        if unembedded:
            problems.append("these fonts are not embedded in the PDF: " + ", ".join(sorted(unembedded))
                            + ". Pingen needs every font embedded")
        pages = doc.page_count
    finally:
        doc.close()
    return {"problems": problems, "warnings": warnings, "address_lines": address, "pages": pages}


def _send_letter():
    """send-letter.py as a module (its name has a hyphen, so no plain import)."""
    import importlib.util
    here = os.path.dirname(os.path.abspath(__file__))
    spec = importlib.util.spec_from_file_location("send_letter", os.path.join(here, "send-letter.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def main():
    p = argparse.ArgumentParser(description="Measure a letter PDF against Pingen's layout rules. "
                                            "Never uploads, never posts.")
    sub = p.add_subparsers(dest="cmd", required=True)
    c = sub.add_parser("check", help="measure one PDF")
    c.add_argument("pdf")
    c.add_argument("--address", help='expected address, lines joined with "|"')
    args = p.parse_args()
    try:
        result = check_pdf(args.pdf)
    except PreflightUnavailable as exc:
        print(f"NOT CHECKED: {exc}", file=sys.stderr)
        sys.exit(3)
    if args.address:
        # The SAME compare `prepare` makes (send-letter.py layout_preflight,
        # which uses its address_mismatch), so this check and prepare can
        # never give two answers about one PDF.
        declared = [x for x in args.address.split("|") if x.strip()]
        result["problems"] = _send_letter().layout_preflight(args.pdf, declared)
    print(json.dumps(result, indent=2))
    sys.exit(2 if result["problems"] else 0)


if __name__ == "__main__":
    main()
