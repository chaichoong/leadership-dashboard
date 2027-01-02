#!/usr/bin/env python3
"""The tenant-finding chain (Kevin, 25 Sep 2026): a steady flow of single adults aged 35 or over
on Universal Credit who need a room, so voids and spare rooms fill fast.

WHY THIS IS A SCRIPT AND NOT AN AGENT
The agent gate scored the job 12/20, but nine of its ten steps are if/then rules: spot an
opening, pick who to email, screen a form answer, hand a list to Roy, raise a £50 bonus. A rule
is cheaper and steadier than a model, so the rules live here. The judgement stays with the
workers that already exist: the Researcher refreshes the referrer list each quarter, and the
Inbox agents answer replies. Every email still goes through Kevin's one approval queue.

THE CHAIN (one daily run, in this order)
  1. replies     read info@ for replies to the chain's emails: STOP opts the sender out for good
                 (Email Opt-outs table), NO marks a lead Not looking, YES keeps them on the list
  2. screen      a form entry becomes Qualified, Waiting to turn 35 or Not suitable, by rule;
                 a past applicant (2017-2021 sheet) is never screened onto an email list
  3. mail-out    one card per town: the SAME words to every active referrer near it, each sent
                 separately (TO-EACH), every 14 days while a room is vacant and ready, 28 with none.
                 Every number of rooms anyone outside is told counts ONLY rooms vacant and ready
                 today, never rooms in works or room moves (FREE_NOW, Kevin, 14 Oct to 11 Nov 2026)
  4. adverts     one task for Roy per town with a room ready: OpenRent, Gumtree, DSS Move, Find My
                 Move and Facebook copy, each with its own form link so the channel is recorded
  5. referral    one card per town with a room ready, every 28 days: current UC tenants aged 35+
                 hear about the £50 bonus
  6. viewings    qualified leads for a town with openings go to Roy, plus up to five past
                 applicants a week to PHONE (no consent on file for texts or emails); an open
                 list gets the new names added and Roy is emailed the update
  7. keep warm   once a month, one card asks qualified leads with an email if they still need
                 a room
  8. settle      a card whose send finished stamps Last Emailed / Last Contacted on the people it
                 reached (a PARTIAL send is never settled)
  9. convert     a lead whose phone or email turns up on a new tenant becomes Became tenant
 10. bonus       a converted lead referred by a tenant, whose first rent has landed, puts £50
                 for that tenant on the Friday Payment Run list
 11. archive     a qualified lead we have not heard from for 180 days is archived
 13. roy list    every morning, one email to Roy (send-email.py roy-list, info@ to his own address) listing
                 everyone who asked for a room and is still waiting, new since yesterday's list first,
                 with the seven details he asked for (Kevin, 20 Nov 2026). It runs last, after screen and
                 convert, and needs no opening. Emailed enquiries reach it through `record`.
 12. monitor     one Estate Status row (key tenant-chain): each step, when it last happened,
                 and what did NOT happen that should have. Kevin's condition for letting Roy
                 take tasks unasked: he can see it working.

WHAT COUNTS AS OURS: a unit whose property is self-managed ('Property Portfolio') and whose
Growth Strategy (on the property, or on the unit) is a UC HMO or UC joint tenancy. The unit
fields are blank across the portfolio (read 25 Sep 2026), so the property decides; a run that
finds none fails loudly rather than reporting "no openings".

Usage:
  tenant-leads.py run [--dry-run] [--only STEP]   the daily pass (--only: one step, no status row)
  tenant-leads.py openings                        what counts as an opening today
  tenant-leads.py status                          the chain monitor, computed, not written
  tenant-leads.py adverts                         the advert copy to post for today's openings
  tenant-leads.py record --name N [--phone] [--email] [--dob YYYY-MM-DD] [--uc Yes|Applying|No|Unknown]
                  [--uc-day 1-31] [--heard OPTION] [--referred-by TEXT] [--note TEXT] [--task REC]
                  [--lead REC | --new] [--stage STAGE] [--dry-run]
                                                  Customer Service puts an emailed room enquiry on the
                                                  leads table (never emails anyone)
Auth: ~/.config/od/airtable_pat (never printed).
"""

import argparse
import contextlib
import importlib.util
import io
import json
import math
import os
import re
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import date, datetime, timedelta, timezone
from zoneinfo import ZoneInfo

HERE = os.path.dirname(os.path.abspath(__file__))
# The sending identity and the TO-EACH cap live in ONE place, shared with the send gate
# (tests/approval-gate-defaults.test.js refuses a script that defines its own sender).
sys.path.insert(0, HERE)
from agent_email_format import PROPERTY_SENDER as SENDER, TO_EACH_MAX  # noqa: E402
import roy_mail                                                               # noqa: E402

LONDON = ZoneInfo("Europe/London")
BASE = "appnqjDpqDniH3IRl"
PAT_PATH = os.path.expanduser("~/.config/od/airtable_pat")

# ─── tables and fields (ids, so a rename in Airtable cannot silently blank a read) ───
T_LEADS, T_REFS, T_OPTOUTS = "tbliYKA44VBFeLduP", "tbl0V6ginecespKny", "tblQwebvwEjTV0Wae"
T_UNITS, T_TENANCIES, T_TENANTS = "tblM3mZCR5kiEdWMj", "tblN51a88qTDB6iMH", "tblX4elTuu01gwBYh"
T_PROPS, T_GROWTH, T_TASKS = "tbl6f0OkAmTC2jbuG", "tblHqr2kyiL15a8LN", "tblqB8b22hKBL4PF1"
T_INVOICES, T_ESTATE = "tblkOTKIG2Tyiy9aM", "tblZVrdzivyBueZVf"
T_DOCS = "tblBBpMcX7xrJXvqx"   # Tenant Documents: the second form (Kevin, 25 Sep 2026)
D = {"name": "fldomQgAfSLaoDCef", "leadId": "fld1vGx3yxiAeg7yQ", "uc": "fld04vczJQIGgRUvZ",
     "refName": "fldqRKhSlcncZYmq7", "refContact": "fldTQRagpglRlCRit", "refIs": "fldkM9vhE1wcyqRMF",
     "address": "fldETlvReDby2nyxC", "other": "fld4OV6Z75k46tEDd", "lead": "flde2sB5TWPEyEMw4",
     "status": "fldiMt2qFUG1SG9WO"}

L = {  # Tenant Leads
    "name": "fldraNPm1mfryIiaw", "phone": "fldiyFfkZwg71HAtD", "email": "fldKwSkfjnLNfUppM",
    "dob": "fld9c6k48DBfOx7eC", "turns35": "fldem8X4u7sUEYxHg", "uc": "fldbogVkalbOYL3Bc",
    "single": "fldejyO6AAtUAlyLW", "areas": "fld88dk3qWgFWaSjH", "moveBy": "fldAKZ1IHttv2H013",
    "situation": "fld50cPhlZtFfljCD", "heard": "fldjPyZN3Wq5NaagM", "referredName": "fldXXp9i42Wgzas81",
    "referrer": "fldvPkNHLI9rf2Cu3", "referredTenant": "fld2qz9Oc94BmJoIk", "consent": "fldgPJTwp4f1vc3b3",
    "stage": "fldRpqg93nUnBZLZy", "screening": "fld3djcL3Pf60GWyS", "lastContacted": "fldEma41pcggmWigd",
    "tenant": "fldH5J4SEXEIh0SYm", "royTask": "fldgRbFt08VdrymVH", "bonus": "fldm8vbIfeF8NveIf",
    "legacyRef": "fldKg8Y9IKV7xfuQI", "notes": "fld4jJYvUceieZfi3", "heardFrom": "fldeQgocKOksteeoR",
    "cap": "fldNpufMz6nTzPDhY", "ucDay": "fldNrcTc2a6VoiK9J",
}
R = {  # Tenant Referrers
    "org": "fldO709oy06qsarDq", "type": "fldJHElViKNWjynR0", "area": "fldBNwAQHaZRwqYhV",
    "email": "fldM552BDanZWxDfe", "confidence": "fldzjVtI5fXBVk2rQ", "status": "fldVxygCrvyySi6yR",
    "lastEmailed": "fld5RQv6Poi8uT1bu",
}
O = {"email": "fld1p2qkcNaoYCYzr", "date": "fldEByD3opXmsAxoh", "who": "fldTy9SBu8wWBTqJN", "how": "fldYB8HxHkXScz12G",
     "decision": "fldLMKDYGD6x9cduQ"}
CHECK_NEEDED, NOT_AN_OPTOUT = "Check needed", "Not an opt-out"
U = {"name": "fldr8sliyu8h2jw9t", "status": "fldBvqysXBm9rIm0E", "letting": "fldcv02tac2Df3JlO",
     "growth": "fldMg7hbVvHXXTQet", "property": "fldUJNRGgzgyAwwjt"}
TY = {"end": "fldwHhhKAq4f1nY9e", "unit": "fld7cjLLEHKAx49OK", "firstPayment": "fldUYUfrOdBLP9nXi"}
TN = {"name": "fldxBKW7QnujSDWqA", "status": "fldAXzP9SGIHiAhrv", "rentType": "fldZbrk8Xw5Dcwxhi",
      "dob": "fldv7FKsqXYswyCFE", "aged35": "flddQ2HnQEf4HBeRn", "email": "fldybEduFY3DWWTfT",
      "phone": "fldraHUkWfqo4olLF", "unit": "fldeLsZYqbKS77S2V", "tenancies": "fldWijr5nOIcKJMP4",
      "referralAsk": "fldANyrWx9nG5253i"}
P = {"name": "fldqMbR329TNY974G", "area": "fldYLRz2GgVojKaq9", "strategy": "fldivZ9UbAACwv7Yh",
     "agent": "fldEUrWVhSp3NY8Hh"}
G = {"title": "fldbjOfQOnUnpFmkZ", "lever": "fldcpnAHgAxQeHAgT", "status": "fldDKDIgcekYZSFp7",
     "property": "fldYjvuoYHNlumtHd", "adopted": "fldF6bWNVgMAaaXBc"}
TK = {"name": "fldgFjGBw6bTKJFCD", "status": "fldx4qCw17UfrKpaN", "due": "fld7XP8w8kbxfETV4",
      "team": "flduCtmQGpOA4eWaj", "desc": "fldRGhBQViKZKtkQ6", "notes": "fldR7apBzSp3oxFxz",
      "outcome": "fldrHBSr6qoUfaKuZ", "approvedAt": "fldr4Mvf2RzKvhZhi", "feedback": "fldtI7SJI4gEohHD1"}
INV = {"payee": "fldBVAMn9vA1by7MN", "description": "fldT0onwVg9JDJ1sv", "amount": "fldauZCUSWeIfGryG",
       "emailDate": "fldEpaivUV4uXW3DP", "due": "fldrZ0BrweP0VCVyR", "status": "fldJ5InUPlY4t7MgP",
       "msgId": "fldnbLSFMemMuLSzP", "source": "fldQeBwA2nnepf9wv",
       "notes": "fldV2xsw9en67ts0o"}
ES = {"key": "fldLO6xJqkokvVR4g", "kind": "fldfjQOn76VpgKEfZ", "label": "fldlnvvTh8l5UIih4",
      "schedule": "fldZGa0UD76lVLww7", "status": "fldhOUiva3bqPNk1c", "lastRun": "flduxV3TYwp9wQX9O",
      "lastWorked": "fldMIx3kWMM23vDBN", "detail": "fldLRFP2nJttDVQOa", "payload": "fldiqs9lvyLimoR7i",
      "updated": "fld3q8WN5XqrER92Z"}

# ─── the chain's rules (Kevin, 25 Sep 2026) ──────────────────────────
FORM_URL = "https://airtable.com/appnqjDpqDniH3IRl/shrTuDF8s04Kp5XGT"
# The link people see (Kevin, 25 Sep 2026: "the link needs to be simplified"). www.agilelets.co.uk is a
# Google Site owned by info@agilelets.co.uk ("Agile Lets rooms"): each page embeds FORM_URL with the area
# set to Haverhill and hidden, and the four tracked channels also set and hide "How They Heard". The
# home page leaves that question showing, so Gumtree, Facebook and past applicants say it themselves
# (Kevin chose www.agilelets.co.uk after the domaindiscount24 login failed). The run checks every page
# carries its form before any email or advert uses it (link_works), so a dead link never goes out.
SHORT_BASE = "https://www.agilelets.co.uk"
SHORT_LINKS = {"Other": "", "Referrer": "r", "Tenant referral": "t", "SpareRoom": "s", "OpenRent": "o",
               "Gumtree": "", "Facebook": "", "Past applicant": ""}
FORM_SHARE_ID = FORM_URL.rsplit("/", 1)[-1]
# The second form (Kevin chose it, 25 Sep 2026): UC statement and a reference from a person securing a
# room. Its link carries the person's Tenant Leads id, hidden, so it stays an Airtable link (it goes to
# one person in one email; Kevin accepted the longer link for this one).
DOCS_FORM_URL = "https://airtable.com/appnqjDpqDniH3IRl/shrNbmUzIT32hKHje"
STATUS_KEY = "tenant-chain"
SELF_MANAGED = "Property Portfolio"
# Growth Strategy values meaning rooms for our niche. The old names are still read (Growth Plan v3).
UC_STRATEGIES = {"UC HMO", "UC joint tenancy", "HMO", "Joint tenancy", "Add tenants"}
FREE_NOW, BEING_READIED = ("Void", "Rent Ready"), ("Not Ready",)
# WHAT WE TELL PEOPLE IS FREE (Kevin corrected the number four times, 14 Oct to 11 Nov 2026: "check the
# actual database for how many rooms we have free, as we don't have that many when you factor in the
# quarterly projects"). Every opening above still drives the chain's own work (Roy's list, the move-in,
# the rooms-legal check), but an email, an advert or a referral only ever counts a room that is VACANT
# AND READY TODAY: a unit whose Unit Status is Void or Rent Ready, with no live tenancy on it (the
# Tenancies table's own Live rule: no end date, or one not yet past), and no open task moving a tenant
# INTO it. Never a room still in works (Not Ready), a Growth Plan room move, a notice not yet served
# out, or a room kept for one of our tenants moving house (14 Wentworth Terrace Unit 3 read Void for
# weeks while held for a move; Kevin left it out on 11 Nov). With no room ready, a town is told
# nothing about numbers: it gets the "register now" mail-out every 28 days, as on a day with none.
# A move is written many ways (review of PR 951, F9): "move", "relocate", "transfers to", "room swap". A bare
# "transfer" counts only beside a room word, because most transfers on the board are money.
MOVE_VERB = r"\b(?:mov(?:e|es|ed|ing)|relocat(?:e|es|ed|ing)|transfer(?:s|red|ring)?)\b"
MOVE_WORD_RE = re.compile(MOVE_VERB + r"|\broom[ \t-]+swap|\bswap(?:s|ped|ping)?[ \t]+rooms?\b", re.I)
MOVE_INTO_RE = re.compile(MOVE_VERB + r"(.*?)\b(?:to|into)\s+(.+?)(?=[,;()]|\s+and\s|$)", re.I)
TRANSFER_ONLY_RE = re.compile(r"^\W*transfer", re.I)
ROOM_WORD_RE = re.compile(r"\b(?:unit|room|flat|tenant|house|bedroom)s?\b", re.I)
# Moving a THING, not a tenant: "move the spare wardrobe to Unit 3". A person is a name, or "the tenant".
OBJECT_MOVE_RE = re.compile(r"^\s*(?:£|(?:the|a|an|some|all|his|her|their|our|my|its)\s+"
                            r"(?!(?:tenants?|residents?|lodgers?|occupants?|family|partner|son|daughter|children|kids)\b)[a-z])")
# Words that only join a place name, so "Unit 3 at 14 Wentworth Terrace" reads as "Unit 3 14 Wentworth Terrace".
PLACE_FILLER_RE = re.compile(r"\b(?:at|in|of|the|on)\b")
# A street type and the like: never the word that tells one house from another.
PLACE_GENERIC = {"road", "street", "avenue", "close", "lane", "drive", "way", "court", "place", "terrace",
                 "crescent", "gardens", "grove", "park", "house", "building", "row", "mews", "walk", "square"}
# A unit's record id in a move task's text is its DESTINATION unless the words before it, in its own sentence,
# say it is the room being left ("from", "out of", "frees", "old unit"): once a move is done and the task stays
# open for paperwork, the room moved out of was held too (review of PR 951, F9).
ORIGIN_WORDS_RE = re.compile(r"\b(?:from|out of|leav(?:e|es|ing)|vacat(?:e|es|ed|ing)|frees?|freeing|moved out|"
                             r"(?:old|current|previous|former) (?:unit|room|flat))\b", re.I)
DEST_WORDS_RE = re.compile(r"\b(?:to|into|moving in|(?:new|next) (?:unit|room|flat)|destination)\b", re.I)
REC_ID_RE = re.compile(r"\brec[A-Za-z0-9]{14}\b")
ROOM_LEVERS = {"Room release", "New room let"}
LIVE_LEVER_STATUSES = {"Adopted", "In progress"}
NOTICE_WINDOW_DAYS = 60
MAILOUT_EVERY_DAYS, MAILOUT_QUIET_EVERY_DAYS = 14, 28
REFERRAL_EVERY_DAYS, KEEPWARM_EVERY_DAYS = 28, 28
KEEPWARM_AFTER_DAYS, ARCHIVE_AFTER_DAYS = 30, 180
# Past applicants (2017-2021) are EMAILED, once each, never texted (Kevin, 30 Sep 2026, told the form never
# asked for consent: "They gave us this information to be a potential tenant", and only those whose date
# of birth puts them at 35 or over). One card of up to TO_EACH_MAX a week while rooms are open.
PAST_EMAIL_EVERY_DAYS = 7
# Adverts are posted in a session from info@'s OpenRent and Gumtree accounts, not by Roy (Kevin, 30 Sep
# 2026: "We need to do the adverts"). Each live advert is recorded on a TENANT ADVERTS task as a line
# "ADVERT LIVE: <site> <url> FROM <date> UNTIL <date>" (the dates are optional: SpareRoom's free ad stops
# after 28 days), and every run checks each page still offers the room. A taken-down page still opens and
# still names the town, so these words on it mean it is gone (1 Dec 2026: our SpareRoom ad deactivated in
# 2025 and an OpenRent one let in 2023 both read as live).
ADVERT_RE = re.compile(r"^ADVERT LIVE: (\S+(?: Move)?) (https?://\S+)(?: FROM (\d{4}-\d\d-\d\d))?"
                       r"(?: UNTIL (\d{4}-\d\d-\d\d))?", re.M)
ADVERT_GONE_RE = re.compile(r"not currently accepting applications|no longer available for rent|"
                            r"no longer available on OpenRent", re.I)
ADVERT_RENEW_DAYS = 4        # the monitor asks for the renewal this many days before an advert's last day
BONUS_AMOUNT = 50
# Renters' Rights Act 2025 s.56 (in force 1 May 2026): anything that advertises or offers a letting in
# writing must state ONE exact rent, and gov.uk's landlord guide counts emails, texts and online adverts
# (read 1 Dec 2026; up to GBP 7,000 each time). "The rent matches the one-bedroom rate" is not a figure,
# and every email from 30 Sep to 26 Nov 2026 said only that. The figure is the one-bedroom LHA for the
# Cambridge area (CB9 and CB7), GBP 207.12 a week, the rent on every new single-room agreement here; it
# is drift-tested against js/growth-plan-model.js. A town with no figure, or a figure past RENT_VALID_TO,
# gets no email and no advert, and the monitor says so: a held email is recoverable, a wrong one is not.
ROOM_RENTS = {"Haverhill": "897.52", "Soham": "897.52"}
RENT_VALID_TO = date(2027, 3, 31)
# Towns that always get the quiet "register now" mail-out, openings or not: the home cluster.
HOME_TOWNS = ("Haverhill",)
# Referrers who serve people near a town. Kevin, 25 Sep 2026 (card review): Haverhill only for now,
# and only contacts in and around it, never "people who are miles away": Haverhill and West Suffolk.
NEAR = {
    "Haverhill": {"Haverhill", "West Suffolk"},
    "Soham": {"Soham", "East Cambridgeshire", "Cambridge", "West Suffolk"},
}
# Task-name lanes. No hyphens: create-agent-task.py keys a task on its "LANE:" prefix only when
# the prefix is letters and spaces, so each kind of chain task keeps a lane of its own and can
# never fold into another kind (review, 25 Sep 2026).
PREFIXES = {"mailout": "TENANT MAILOUT: ", "adverts": "TENANT ADVERTS: ", "referral": "TENANT REFERRAL: ",
            "viewings": "TENANT VIEWINGS: ", "keepwarm": "TENANT KEEPWARM: ", "movein": "TENANT MOVE-IN: ",
            "docs": "TENANT DOCS: ", "rooms": "TENANT ROOMS: ", "check": "TENANT DOCS CHECK: ",
            "refcheck": "TENANT REFERRAL CHECK: ", "pastmail": "TENANT PAST APPLICANTS: "}
ROOMS_TASK_EVERY_DAYS = 14   # a house still not legal gets a fresh task this long after the last one closed
# Kevin, 30 Sep 2026 (referral card, Changes requested): "Ask Roy which of the tenants we should email
# and which of those we should not, based on their happiness and willingness to help." So the referral
# email goes only to tenants Roy has said to ask (Tenants "Referral Ask (Roy)"). A tenant he has not
# been asked about goes on a TENANT REFERRAL CHECK list for him first; the card waits up to
# REFCHECK_WAIT_DAYS for his answer, then goes to whoever he has said yes to so far.
ASK_YES, ASK_NO = "Ask", "Do not ask"
REFCHECK_WAIT_DAYS = 7
REFCHECK_REASON = ("Kevin, 30 Sep 2026: ask Roy which tenants to email about the referral bonus, "
                   "based on their happiness and willingness to help")
EMAIL_KINDS = ("mailout", "referral", "keepwarm", "docs", "pastmail")
# Kevin's lettings model (25 Sep 2026): market a room the moment it is void or identified; the tenant
# SECURES it with the documents done; then the works; then they move in a few days later. So readiness
# never holds the marketing. It gates the MOVE-IN: every certificate the house needs once the new
# people are in it, and the works. A shared house (3+ people from 2+ households, and every room let
# here is its own household) needs a fire alarm certificate; 5+ people need an HMO licence
# (Housing Act 2004 s.55 and s.61).
SECURING = "Securing room"
SHARED_FROM, LICENCE_FROM = 3, 5
CERT_WORDS = {"GSC": "gas safety certificate", "EICR": "electrical certificate (EICR)",
              "EPC": "energy certificate (EPC)", "Landlord Insurance": "landlord insurance",
              "Fire Alarm Cert": "fire alarm certificate", "HMO Cert": "HMO licence",
              "Emergency Lighting": "emergency lighting certificate"}
SECURING_WARN_DAYS = 21        # securing a room this long without moving in shows amber
DOCS_SUBJECT = "Your room with Agile Lets: what we need to hold it"
DOCS_REPLIED = "DOCS REPLIED"  # stamped on the lead's Notes when they answer the documents email
FUNNEL_DAYS = 30
# Roy's replies to one of his lists, as a line on HIS task. Two writers: roy-assistant.py task-update
# ("[25 Sep 2026 14:00 Roy Lavin via his assistant, recREQ] his words", until that door was paused on
# 6 Oct 2026) and, since 1 Dec 2026, this script, from the email he sends back to info@ from his own
# Gmail ("[3 Nov 2026 20:49 Roy Lavin by email, <message id>] his words"; see roy_mail.py, shared with
# roy-assistant.py). Group 1 is the
# whole header (unique per line), group 2 the date, 3 his words.
ROY_LINE_RE = re.compile(r"^\[((\d{1,2} \w{3} \d{4})[^\]]*Roy Lavin (?:via his assistant, rec\w+|by email, \w+))\]\s*"
                         r"(.*?)(?=\n\s*\n\[|\Z)", re.M | re.S)
ROY_MAIL_WINDOW_DAYS = 60
# What Roy's words about one person mean. The negative readings are taken out of the text first,
# so "not interested" never also reads as "interested"; a positive reading counts only when no
# negation is left ("not booked yet", "cancelled the viewing", "didn't come"). Two different
# readings for one person are UNCLEAR: nothing moves and a person reads the line (review, 25 Sep 2026).
_NOT = r"(?:n'?t|\s+not|\s+no longer)"
ROY_NEGATIVE = (
    ("Not looking", re.compile(r"\b(not (interested|looking|keen|bothered)|no longer (looking|interested|keen)"
                               rf"|(is|was|are|were|does|did|do){_NOT} (interested|looking|keen|want\w*)"
                               r"|found (somewhere|a place|a room|a flat|a house)|declined|turned (it|us) down"
                               r"|already (housed|sorted)|changed (his|her|their) mind)\b", re.I)),
    ("Not suitable", re.compile(r"\b(not suitable|unsuitable|too young|not on (uc|universal credit)"
                                rf"|(is|was){_NOT} on (uc|universal credit))\b", re.I)),
    ("No answer", re.compile(r"\b(no answer|voicemail|(did|does|is|was)(n'?t| not) (answer\w*|pick\w* up)|not answering"
                             r"|no reply|wrong number|number (not|no longer) in use|dead number"
                             r"|(could|can)(n'?t| not) (reach|get hold of|get through))\b", re.I)),
)
ROY_POSITIVE = (
    (SECURING, re.compile(r"\b(wants? (to take )?the room|taking (it|the room)|will take (it|the room)|going ahead"
                          r"|secured (it|the room)|accepted (it|the room|the offer)|said yes to (it|the room))\b", re.I)),
    ("Viewing booked", re.compile(r"\b(booked|viewing (is )?(on|at|for|booked|arranged|set|tomorrow|today|this|next)"
                                  r"|arranged a viewing|coming (to see|round|over|to view)|will (view|come (round|over|to see))"
                                  r"|seeing (it|the room|the house|the flat) (on|at|tomorrow|today|this|next))\b", re.I)),
    ("Interested", re.compile(r"\b(interested|wants? (a|to see the) room|keen|still looking)\b", re.I)),
)
ROY_NEGATION = re.compile(r"\b(not|no|never|nobody|cancel\w*|called off)\b|n't\b", re.I)
UNCLEAR = "unclear"
# Roy's answer on a TENANT REFERRAL CHECK list: ask this tenant, or leave them alone (Kevin, 30 Sep 2026).
# Read like a viewings reply: the "that's fine" idioms first ("no problem" is a yes), a "not sure" is
# UNCLEAR, then the refusals are taken out of the text, then the yeses. A yes and a no together is
# UNCLEAR: nothing is written and a person reads the line. A wrong yes would email a tenant Roy wanted
# left alone, so every doubt falls to UNCLEAR, never to a guess.
ASK_IDIOM_YES = re.compile(r"\bno (problems?|issues?|worries)\b", re.I)
ASK_UNSURE = re.compile(r"\b(not sure|unsure|don'?t know|dunno|maybe|possibly|might|depends|not yet)\b", re.I)
ASK_NEGATIVE = re.compile(
    r"\b((please )?(do not|don'?t|dont|never|not|wouldn'?t|won'?t|shouldn'?t) (ask|email|contact|bother|include|message|send)\w*"
    r"( (him|her|them))?"
    r"|leave (him|her|them|it) (alone|out|off)|leave (him|her|them)\b"
    r"|(\w*n'?t|not) (happy|keen|willing|interested|reliable|suitable|a good (fit|idea|one))"
    r"|no|nope|nah|skip\w*|avoid|rather not|best not|better not|unhappy|in arrears|arrears|complain\w*"
    r"|difficult|trouble\w*|problem|not)\b", re.I)
ASK_POSITIVE = re.compile(r"\b(yes|yeah|yep|yup|ok|okay|fine|sure|ask|go ahead|happy|good|great|definitely"
                          r"|would help|will help|willing|keen|brilliant|perfect)\b|\U0001F44D|\u2705", re.I)
ASK_ALL = re.compile(r"\b(all|everyone|everybody|the rest|the others|rest of them|each of them|both)\b", re.I)
ASK_EXCEPT = re.compile(r"\b(except|apart from|other than|but not|besides|excluding|not including)\b", re.I)
ASK_SPLIT = re.compile(r"\n+|;|(?<=[.!?])\s+")
# A phone email wraps one sentence over two lines ("Please send this to all tenants / apart from Jan"):
# a next line that opens with an exception, or in lower case, carries the line before it on.
ASK_WRAP = re.compile(r"[ \t]*\n+[ \t]*(?=(?:except|apart from|other than|but not|besides|excluding|not including)\b|[a-z])")
# "Send this to all tenants" is a yes for everyone, but only as an instruction and only with an "all":
# "I'll send you Alan's answer" is neither (Roy's real reply, 3 Nov 2026).
ASK_SEND_ALL = re.compile(r"\b(send|email|message|contact)\b", re.I)
ASK_LATER = re.compile(r"\b(i'?ll|i will|will|later|tomorrow|when|once|before|until|wait|hold)\b", re.I)
# A first name alone never stands for a person when it is also an everyday word ("Will come
# Tuesday", "Mark it done"): only the full name counts for these.
COMMON_WORD_NAMES = {
    "will", "mark", "bill", "may", "june", "april", "rose", "grace", "hope", "faith", "joy", "dawn",
    "frank", "art", "pat", "sue", "ray", "rob", "jack", "don", "guy", "bob", "pearl", "ruby", "amber",
    "rich", "dean", "drew", "chase", "carol", "holly", "ivy", "iris", "lily", "daisy", "jay", "kit",
    "wade", "miles", "rod", "sandy", "penny", "sunny", "crystal", "heather", "olive", "sage", "eve",
    "summer", "autumn", "cash", "chance", "hunter", "norm", "pip", "reed", "sonny", "win", "hazel",
    "robin", "angel", "cliff", "clay", "sky", "storm", "river", "brook", "glen", "dale", "rocky",
}
ROY_SEEN = os.path.expanduser("~/knowledge-os/logs/tenant-leads/roy-seen.json")
# Roy is also TEXTED about each applicant handed to him (Kevin, 2 Dec 2026: "text Roy when we've got an
# applicant ... sometimes he misses emails because he gets so many of them"). His viewing lists went
# unanswered for up to 62 days. One text per applicant, ever: a ledger written before each send keeps it
# at most once, and a send whose outcome is unknown is never repeated. His mobile is kept in a private
# file, never in this public repo; with no file, or with Kevin's text switch off, nothing is texted and the
# run says so. It goes the way every Agile Lets text goes: ClickSend's email-to-text from info@.
ROY_MOBILE_FILE = os.path.expanduser("~/.config/od/roy-mobile")
TEXT_SWITCH = os.path.expanduser("~/.config/od/text-sending-on")
ROY_TEXTED = os.path.expanduser("~/knowledge-os/logs/tenant-leads/roy-texted.json")
ROY_TEXT_MAX = 300
ROY_UNCLEAR_SHOW_DAYS = 7      # an unreadable line of Roy's stays on the monitor this long
OPEN_TASK_STATES = ("Completed", "Cancelled")
QUALIFIED_STAGES = ("Qualified", "With Roy")
BOOKED = "Viewing booked"
# Roy's daily list of room enquiries (Kevin, 20 Nov 2026, approved build recCigVR9IC5dh1Sh): everyone who
# asked for a room and is still waiting, new since yesterday's list first, emailed to Roy every morning.
EMAIL_ENQUIRY = "Email enquiry"   # a person Customer Service recorded from an email (tenant-leads.py record)
ROY_LIST_STAGES = ("New", "Qualified", "With Roy", BOOKED, SECURING, EMAIL_ENQUIRY)
ROY_LIST_SEEN = os.path.expanduser("~/knowledge-os/logs/tenant-leads/roy-list-seen.json")
RECORD_STAGES = ("Not looking", "Not suitable", "With Roy", BOOKED, SECURING)
UC_WORDS = {"Yes": "yes", "Applying": "applying", "No": "no"}
APPROVED = ("Approved as-is", "Approved with minor edits")
SENT_RE = re.compile(r"^\[(\d{1,2} \w{3} \d{4})[^\]]*— send-email\] SENT: mail-out", re.M)
PARTIAL_RE = re.compile(r"— send-email\] PARTIAL: mail-out")
SUBMITTED_RE = re.compile(r"agent-dispatch\] SUBMITTED \(round \d+\) as (\w+)")
IDS_RE = re.compile(r"^TENANT CHAIN IDS: (.*)$", re.M)
SETTLED_MARK = "TENANT CHAIN SETTLED"
# Replies to the chain's emails, read from info@ (step 1). The window is 30 days and each message is
# acted on ONCE (a seen-ids file), so a run gap cannot lose a STOP and a daily re-read cannot undo a
# correction someone made by hand. STOP words in the query catch a fresh email as well as a reply.
REPLY_WINDOW_DAYS = 30
REPLY_QUERY = ('newer_than:%dd -from:%s (subject:"Rooms in" OR subject:"still looking for a room" '
               'OR subject:"when a friend moves in" OR subject:"what we need to hold it" OR stop OR unsubscribe '
               'OR "remove me" OR "opt out")'
               % (REPLY_WINDOW_DAYS, SENDER))
REPLIES_SEEN = os.path.expanduser("~/knowledge-os/logs/tenant-leads/replies-seen.json")
# An opt-out is permanent and no person sees it, so only an unmistakable one counts: the FIRST line
# of what they wrote is essentially the word. "Haverhill One Stop Shop" in a signature, "is there a
# bus stop" or "please don't stop" are left for a person (review, 25 Sep 2026).
STOP_LINE_RE = re.compile(
    r"^\W*(please\s+(can\s+you\s+)?)?"
    r"(stop|unsubscribe(\s+(me|us))?|remove\s+(me|us)"
    r"|take\s+(me|us)\s+off(\s+(your|the|this)\s+(mailing\s+|email\s+|e-mail\s+)?list)?|opt[\s-]?(me\s+)?out)"
    r"(\s+(emailing|sending|contacting|mailing|messaging)(\s+(me|us))?(\s+(these|this|any\s+more|again))?(\s+e-?mails?)?)?"
    r"(\s+(from|off)\s+(your|the|this)\s+(mailing\s+|email\s+|e-mail\s+)?list)?"
    r"(\s+please)?(\W+(thanks?|thank\s+you|cheers)(\s+you)?)?\W*$", re.I)
# Looser: a STOP word somewhere in what they wrote. Never acted on automatically (a signature reading
# "One Stop Shop" matches); it is shown on the monitor for a person to decide.
STOP_LOOSE_RE = re.compile(r"\b(stop|unsubscribe|remove\s+(me|us)|take\s+(me|us)\s+off|opt[\s-]?out)\b", re.I)
GREETING_RE = re.compile(r"^\W*(hi|hello|hey|dear|good\s+(morning|afternoon|evening))\b[^.!?]{0,40}\W*$", re.I)
YES_LINE_RE = re.compile(r"^\W*(yes|yeah|yep)\b(?!.*\b(not|no\s+longer|found|moved)\b).{0,40}$", re.I)
NO_LINE_RE = re.compile(r"^\W*no(\s+(thanks|thank\s+you))?\W*$", re.I)
AUTO_SUBJECT_RE = re.compile(r"^\s*(automatic reply|auto(matic)?[- ]?reply|out of (the )?office)", re.I)
QUOTE_RE = re.compile(r"^(On .+wrote:|-{2,}\s*Original Message|From: .+|>|_{5,})", re.M)
ADDR_RE = re.compile(r"[^<>\s@,;]+@[^<>\s@,;]+\.[^<>\s@,;]+")


# ─── small helpers ───────────────────────────────────────────────────
def today_london():
    return datetime.now(LONDON).date()


def parse_day(v):
    if isinstance(v, list):
        v = v[0] if v else None
    if not v:
        return None
    try:
        return date.fromisoformat(str(v)[:10])
    except ValueError:
        return None


def age_on(dob, day):
    return day.year - dob.year - ((day.month, day.day) < (dob.month, dob.day))


def add_years(d, n):
    try:
        return d.replace(year=d.year + n)
    except ValueError:                     # 29 Feb
        return d.replace(year=d.year + n, day=28)


def sel(v):
    return v.get("name", "") if isinstance(v, dict) else (v or "")


def links(v):
    return [x for x in (v or []) if isinstance(x, str)]


def digits(s):
    d = re.sub(r"\D", "", str(s or ""))
    if d.startswith("44") and len(d) == 12:
        d = "0" + d[2:]
    return d if len(d) >= 10 else ""


def email_of(v):
    return str(v or "").strip().lower()


def norm_name(s):
    return " ".join(re.sub(r"[^a-z ]", " ", str(s or "").lower()).split())


def street(name):
    """'5 Dalham Place' -> 'Dalham Place': emails name the street, never the door."""
    return re.sub(r"^\s*(flat|unit|apt)?\s*\w*\d+\w*\s*[,-]?\s*", "", str(name or ""), flags=re.I).strip() or str(name or "")


def form_link(channel):
    code = SHORT_LINKS[channel]
    return f"{SHORT_BASE}/{code}" if code else SHORT_BASE


def docs_link(lead):
    return f"{DOCS_FORM_URL}?" + urllib.parse.urlencode({"prefill_Lead ID": lead["id"], "hide_Lead ID": "true"})


def link_works():
    """True when every short link opens a page carrying the sign-up form, each tracked channel's page
    with its own channel set (a page that opened the wrong channel would mislabel every sign-up)."""
    pages = [(code, channel) for channel, code in SHORT_LINKS.items() if code] + [("", None)]
    for code, channel in pages:
        try:
            with urllib.request.urlopen(urllib.request.Request(f"{SHORT_BASE}/{code}",
                                                               headers={"User-Agent": "tenant-leads"}), timeout=20) as r:
                html = r.read().decode("utf-8", "replace")
                if r.status != 200 or FORM_SHARE_ID not in html:
                    return False
                if channel and "prefill_How+They+Heard=" + urllib.parse.quote_plus(channel) not in html:
                    return False
        except Exception:                               # noqa: BLE001 — any failure is "does not work"
            return False
    return True


def fmt_day(d):
    return d.strftime("%-d %b %Y") if d else ""


def same_person(a, b):
    """How many of phone, email and full name two lead records share (blank never matches)."""
    return sum(1 for x, y in ((digits(a.get(L["phone"])), digits(b.get(L["phone"]))),
                              (email_of(a.get(L["email"])), email_of(b.get(L["email"]))),
                              (norm_name(a.get(L["name"])), norm_name(b.get(L["name"]))))
               if x and x == y)


def is_legacy(lead):
    """A past applicant (2017-2021 sheet): emailed once on a TENANT PAST APPLICANTS card (Kevin, 30 Sep
    2026), never texted, and never on the keep-warm or documents emails, which need form consent."""
    return bool(lead["fields"].get(L["legacyRef"]))


def lead_areas(lead):
    """The towns a person asked for. The form stopped asking on 25 Sep 2026 (Kevin: Haverhill only for
    now), so none given means Haverhill, for screening, Roy's list and the move-in alike."""
    return [sel(a) for a in lead["fields"].get(L["areas"]) or []] or list(HOME_TOWNS)


# ─── Airtable ────────────────────────────────────────────────────────
def _pat():
    with open(PAT_PATH) as fh:
        return fh.read().strip()


def api(method, path, payload=None, params=None):
    url = f"https://api.airtable.com/v0/{BASE}/{path}"
    if params:
        url += "?" + urllib.parse.urlencode(params, doseq=True)
    data = json.dumps(payload).encode() if payload is not None else None
    for attempt in range(4):
        req = urllib.request.Request(url, data=data, method=method, headers={
            "Authorization": f"Bearer {_pat()}", "Content-Type": "application/json"})
        try:
            with urllib.request.urlopen(req, timeout=60) as r:
                return json.loads(r.read())
        except urllib.error.HTTPError as e:
            if e.code == 429 and attempt < 3:
                time.sleep(1.5 * (attempt + 1))
                continue
            # Never echo headers: they carry the PAT.
            raise RuntimeError(f"Airtable {method} {path.split('?')[0]} {e.code}: {e.read().decode()[:300]}")


def fetch_all(table, params=None):
    out, offset = [], None
    while True:
        p = dict(params or {})
        p["returnFieldsByFieldId"] = "true"
        p["pageSize"] = 100
        if offset:
            p["offset"] = offset
        d = api("GET", table, params=p)
        recs = d.get("records") if isinstance(d, dict) else None
        if not isinstance(recs, list):      # an error reply is not an empty table (CLAUDE.md, 4 Nov 2026)
            raise RuntimeError(f"Airtable read of {table} returned no records list: {str(d)[:200]}")
        out += recs
        offset = d.get("offset")
        if not offset:
            return out


def load(day):
    """Everything the chain reads, once. Controls: tables that always hold rows fail loudly on zero."""
    data = {
        "leads": fetch_all(T_LEADS),
        "docs": fetch_all(T_DOCS),
        "refs": fetch_all(T_REFS),
        "optouts": fetch_all(T_OPTOUTS),
        "units": fetch_all(T_UNITS, {"fields[]": list(U.values())}),
        "tenancies": fetch_all(T_TENANCIES, {"fields[]": list(TY.values())}),
        "tenants": fetch_all(T_TENANTS, {"fields[]": list(TN.values())}),
        "props": fetch_all(T_PROPS, {"fields[]": list(P.values())}),
        "levers": fetch_all(T_GROWTH, {"fields[]": list(G.values())}),
        "tasks": fetch_all(T_TASKS, {"filterByFormula": "LEFT({Task Name}, 7)='TENANT '",
                                     "fields[]": list(TK.values())}),
        # Open tasks that may move a tenant into a unit ("Move X from A Unit 2 to B Unit 3"): a room kept
        # for a move is not free to tell anyone about (move_hold). Zero is a normal day, so no floor. Every word
        # MOVE_WORD_RE reads is fetched here, or a "Room swap: X transfers to ..." task is never seen.
        "moves": fetch_all(T_TASKS, {"filterByFormula": "AND(OR(FIND('mov', LOWER({Task Name})), "
                                                        "FIND('relocat', LOWER({Task Name})), "
                                                        "FIND('transfer', LOWER({Task Name})), "
                                                        "FIND('swap', LOWER({Task Name}))), "
                                                        "{Status}!='Completed', {Status}!='Cancelled')",
                                     "fields[]": [TK["name"], TK["status"], TK["desc"]]}),
    }
    # The silent-zero trap, checked straight after the reads and before the network
    # checks below (29 Sep 2026: a broken read now fails fast, and the unit test of
    # this control no longer waits on a live link check and compliance-book read).
    # The numbers: 64 units, 60 tenants and 248 imported leads exist, so zero is a broken read.
    for k, floor in (("units", 20), ("tenants", 20), ("props", 10), ("leads", 100), ("tenancies", 20)):
        if len(data[k]) < floor:
            raise RuntimeError(f"control failed: {k} read returned {len(data[k])} rows (expected {floor}+); "
                               "the read is broken, not the business empty")
    data["sentThreads"] = sent_threads(data["tasks"])
    data["linkLive"] = link_works()
    data["advertChecks"] = {url: advert_up(url) for _, url, _, _ in adverts_live(data)}
    # The compliance book (agent-dispatch's reading, the one the Property Compliance page draws) says
    # what each house holds. Unreadable is recorded, never taken as "all in order".
    try:
        data["book"] = {pg["id"]: pg for pg in module("ad").compliance_book_pages()}
    except Exception as exc:                          # noqa: BLE001 — shown on the monitor as a blocker
        data["book"], data["bookError"] = None, str(exc)[:300]
    return data


def sent_threads(tasks):
    """{Gmail thread id: the address a chain card emailed in it}, from send-email.py's ledger."""
    ids = {t["id"] for t in tasks}
    out = {}
    try:
        with open(os.path.expanduser("~/knowledge-os/logs/agent-dispatch/sent-email.jsonl")) as fh:
            for line in fh:
                try:
                    row = json.loads(line)
                except ValueError:
                    continue
                if row.get("event") == "sent" and row.get("task") in ids and row.get("threadId") and row.get("recipient"):
                    out[row["threadId"]] = email_of(row["recipient"])
    except FileNotFoundError:
        pass
    return out


def suppressed(data):
    """Every address on the Email Opt-outs table unless a person marked it Not an opt-out. That
    includes 'Check needed' rows (a reply that MAY ask us to stop): held off every list until a
    person decides, the safe direction (review, 25 Sep 2026)."""
    return {email_of(o["fields"].get(O["email"])) for o in data.get("optouts", [])
            if sel(o["fields"].get(O["decision"])) != NOT_AN_OPTOUT} - {""}


def checks_waiting(data):
    return [o["fields"] for o in data.get("optouts", []) if sel(o["fields"].get(O["decision"])) == CHECK_NEEDED]


# ─── 1. what is ours, and the openings ───────────────────────────────
def scope(data):
    """{unit id: (town, property name)} for self-managed units let as UC rooms or joint tenancies."""
    props = {p["id"]: p["fields"] for p in data["props"]}
    out = {}
    for u in data["units"]:
        f = u["fields"]
        unit_strategy = sel(f.get(U["growth"])) or sel(f.get(U["letting"]))
        for pid in links(f.get(U["property"])):
            pf = props.get(pid) or {}
            if str(pf.get(P["agent"]) or "").strip() != SELF_MANAGED:
                continue
            strategy = unit_strategy if unit_strategy and unit_strategy != "Leave as is" else sel(pf.get(P["strategy"]))
            if strategy in UC_STRATEGIES:
                out[u["id"]] = (str(pf.get(P["area"]) or "").strip(), str(pf.get(P["name"]) or ""))
    if not out:
        raise RuntimeError("control failed: no self-managed unit is let as a UC HMO or UC joint tenancy; "
                           "the property strategies or the agent field have changed, so no void could be seen")
    return out


def _plain(s):
    """'Unit 3 – 14 Wentworth Terrace' -> 'unit 3 14 wentworth terrace', for matching a unit named in a task."""
    return " ".join(re.sub(r"[–—\-,:.]", " ", str(s or "").lower()).split())


def live_tenancy(data, uid, day):
    """The id of a tenancy still live on this unit (no end date, or one not yet past: the Tenancies
    table's own 'Tenancy Status' rule), or ''. A unit marked Void with a live tenancy is not vacant."""
    for t in data["tenancies"]:
        end = parse_day(t["fields"].get(TY["end"]))
        if uid in links(t["fields"].get(TY["unit"])) and (end is None or end >= day):
            return t["id"]
    return ""


def _place(s):
    """_plain, with the joining words taken out: 'Unit 3 at 14 Wentworth Terrace' -> 'unit 3 14 wentworth terrace'."""
    return " ".join(PLACE_FILLER_RE.sub(" ", _plain(s)).split())


def _id_is_origin(text, start):
    """True when the words before a record id, in its own sentence, last say it is the room being left."""
    seg = text[max(text.rfind("\n", 0, start), text.rfind(". ", 0, start)) + 1:start]
    last_o = max((m.end() for m in ORIGIN_WORDS_RE.finditer(seg)), default=-1)
    last_d = max((m.end() for m in DEST_WORDS_RE.finditer(seg)), default=-1)
    return last_o > last_d


def is_move_task(name):
    """True when a task name speaks of a tenant changing room: a move word, a bare 'transfer' only beside a
    room word, and never only things being moved ('move the spare wardrobe to Unit 3')."""
    if not MOVE_WORD_RE.search(name):
        return False
    if TRANSFER_ONLY_RE.match(MOVE_WORD_RE.search(name).group(0)) and not ROOM_WORD_RE.search(name):
        return False
    phrases = MOVE_INTO_RE.findall(name)
    return not phrases or not all(OBJECT_MOVE_RE.match(mover) for mover, _ in phrases)


def move_hold(data, uid, unit_name, prop):
    """The name of an open task moving a tenant INTO this unit, or ''. The unit counts as named when its
    record id is in the task's name or description (unless the words before it say it is the room being
    left), or when the task name says the move goes 'to' or 'into' it ('Move X from 5 Dalham Place Unit 2
    to 14 Wentworth Terrace Unit 3', 'moving to Wentworth Unit 3', 'transfers to Unit 3 at 14 Wentworth
    Terrace'). Only the place after 'to'/'into' is read from the name, so the unit a tenant moves OUT of,
    or a unit a question merely mentions, is never held. A move is one of our tenants changing room, never
    a room for someone new, and never furniture. A question asking whether a tenant is moving INTO a room
    still holds it: the one such task on 16 Nov 2026 was a true hold."""
    m = re.match(r"^\s*(unit|room|flat)\s+(\w+)\s*[–—\-,:]\s*(.+)$", str(unit_name or ""), re.I)
    keys, short = set(), None
    if m:
        kind, num, rest = m.group(1).lower(), m.group(2).lower(), _place(m.group(3))
        keys = {f"{rest} {kind} {num}", f"{kind} {num} {rest}"} | ({f"{_place(prop)} {kind} {num}"} if prop else set())
        # The house written by its telling word alone ('Wentworth Unit 3'): every telling word of the house name
        # must be there, beside the unit. Two houses on one street both read held: the safe direction.
        telling = [w for w in rest.split() if not w.isdigit() and w not in PLACE_GENERIC]
        short = (f"{kind} {num}", telling) if telling else None
    for t in data.get("moves") or []:
        f = t["fields"]
        name = str(f.get(TK["name"]) or "")
        if not is_open(t) or not is_move_task(name):
            continue
        text = name + "\n" + str(f.get(TK["desc"]) or "")
        if any(hit.group(0) == uid and not _id_is_origin(text, hit.start()) for hit in REC_ID_RE.finditer(text)):
            return name
        for mover, dest in MOVE_INTO_RE.findall(name):
            if OBJECT_MOVE_RE.match(mover):
                continue
            place = _place(dest)
            if any(re.search(rf"\b{re.escape(k)}\b", place) for k in keys):
                return name
            if short and re.search(rf"\b{re.escape(short[0])}\b", place) and all(
                    re.search(rf"\b{re.escape(w)}\b", place) for w in short[1]):
                return name
    return ""


def openings(data, day):
    """Every room the chain works on: a void, a room in works, a notice, a Growth Plan room move. Each
    says whether it is 'ready' (vacant and ready to let today: the only kind an outside reader is told
    about, see FREE_NOW) and, when not, 'why', with the unit's Rental Units status for the evidence."""
    ours = scope(data)
    units = {u["id"]: u["fields"] for u in data["units"]}
    props = {p["id"]: p["fields"] for p in data["props"]}
    out = []

    def pid_of(uid):
        return next(iter(links(units[uid].get(U["property"]))), None)

    for uid, (town, prop) in ours.items():
        status = sel(units[uid].get(U["status"]))
        unit = str(units[uid].get(U["name"]) or "")
        if status in FREE_NOW:
            live, held = live_tenancy(data, uid, day), move_hold(data, uid, unit, prop)
            why = (f"Unit Status {status}, but tenancy {live} is still live on it" if live else
                   f"Unit Status {status}, kept for a tenant moving in: {held}" if held else "")
            label = (f"{prop}: a room free now" if not why else
                     f"{prop}: a room kept for a move, not free" if held else f"{prop}: a room the records disagree on")
            out.append({"key": f"unit:{uid}", "kind": "void", "town": town, "property": prop, "rooms": 1,
                        "from": day.isoformat(), "label": label, "pid": pid_of(uid),
                        "since": None, "status": status, "unit": unit, "unitStatus": status,
                        "ready": not why, "why": why})
        elif status in BEING_READIED:
            out.append({"key": f"unit:{uid}", "kind": "prep", "town": town, "property": prop, "rooms": 1,
                        "from": None, "label": f"{prop}: a room being made ready", "pid": pid_of(uid),
                        "since": None, "status": status, "unit": unit, "unitStatus": status,
                        "ready": False, "why": f"Unit Status {status}: works not finished"})
    for t in data["tenancies"]:
        f = t["fields"]
        end = parse_day(f.get(TY["end"]))
        if not end or not (day <= end <= day + timedelta(days=NOTICE_WINDOW_DAYS)):
            continue
        for uid in links(f.get(TY["unit"])):
            status = sel(units.get(uid, {}).get(U["status"]))
            if uid in ours and status not in FREE_NOW + BEING_READIED:
                town, prop = ours[uid]
                out.append({"key": f"tenancy:{t['id']}", "kind": "notice", "town": town, "property": prop,
                            "rooms": 1, "from": end.isoformat(), "label": f"{prop}: a room free from {fmt_day(end)}",
                            "pid": pid_of(uid), "since": None, "status": "notice",
                            "unit": str(units[uid].get(U["name"]) or ""), "unitStatus": status or "blank",
                            "ready": False, "why": f"Unit Status {status or 'blank'}, the tenant there leaves {fmt_day(end)}"})
    for lv in data["levers"]:
        f = lv["fields"]
        lever, status = sel(f.get(G["lever"])), sel(f.get(G["status"]))
        if not ((lever in ROOM_LEVERS and status in LIVE_LEVER_STATUSES)
                or (lever == "Take-back" and status == "In progress")):
            continue
        pids = links(f.get(G["property"]))
        town = next((str((props.get(p) or {}).get(P["area"]) or "").strip() for p in pids), "")
        prop = next((str((props.get(p) or {}).get(P["name"]) or "") for p in pids), "")
        m = re.search(r"(\d+)\s+more\s+rooms?", str(f.get(G["title"]) or ""), re.I)
        rooms = int(m.group(1)) if m else (2 if lever == "Take-back" else 1)
        out.append({"key": f"lever:{lv['id']}", "kind": "room", "town": town, "property": prop, "rooms": rooms,
                    "from": None, "label": f"{prop}: {rooms} room{'s' if rooms != 1 else ''} coming up",
                    "pid": next(iter(pids), None), "since": (f.get(G["adopted"]) or None), "status": status,
                    "unit": "", "unitStatus": "", "ready": False,
                    "why": f"a Growth Plan room move ({lever}, {status}): the room is not there to let yet"})
    return sorted(out, key=lambda o: (o["town"], o["property"], o["key"]))


def ready_rooms(opens):
    """The openings an outside reader may be told about: vacant and ready to let today (see FREE_NOW)."""
    return [o for o in opens if o.get("ready")]


def ready_by_town(towns):
    """{town: its ready openings} for the towns with at least one room vacant and ready today."""
    return {t: ready_rooms(os_) for t, os_ in towns.items() if ready_rooms(os_)}


def rooms_evidence(opens):
    """The rooms behind the number, each with its Rental Units status, for Kevin to check on the card."""
    def name(o):
        unit, house = o.get("unit") or "", o.get("property") or ""
        return o["label"] if not unit else unit if house and house in unit else ", ".join(x for x in (unit, house) if x)
    counted = [f"{name(o)} (Unit Status {o.get('unitStatus') or o['status']}, no live tenancy, no move into it)"
               for o in ready_rooms(opens)]
    left = [f"{name(o)} ({o.get('why') or 'not vacant and ready today'})" for o in opens if not o.get("ready")]
    return (f"Rooms counted as free, vacant and ready today (read from Rental Units): {len(counted)}"
            + "".join(f"\n- {c}" for c in counted)
            + (f"\nNot counted, so never in the email:" + "".join(f"\n- {x}" for x in left) if left else ""))


def by_town(opens):
    towns = {}
    for o in opens:
        towns.setdefault(o["town"] or "Unknown", []).append(o)
    return towns


def let_towns(data):
    """Every town where we let UC rooms, openings or not (a Soham lead is not unsuitable on a quiet day)."""
    return {town for town, _ in scope(data).values() if town} | set(HOME_TOWNS)


# ─── rooms and move-ins (Kevin's model, 25 Sep 2026) ────────────────
BLOCKER_SHORT = {"GSC": "gas cert", "EICR": "EICR", "EPC": "EPC", "Landlord Insurance": "insurance",
                 "Fire Alarm Cert": "fire alarm cert", "HMO Cert": "HMO licence", "Emergency Lighting": "emergency lighting"}


def occupants(data, pid):
    """Active tenants living in a house now. Every room let here is its own household."""
    units = {u["id"]: u["fields"] for u in data["units"]}
    return sum(1 for t in data["tenants"] if sel(t["fields"].get(TN["status"])) == "Active"
               and any(pid in links((units.get(u) or {}).get(U["property"])) for u in links(t["fields"].get(TN["unit"]))))


def room_blockers(data, opens):
    """{property id: {property, rooms, people, blockers, short, renewals, works}} for every house with an
    opening: what must be true before anyone new moves in. Certificates come from the compliance book;
    the house's own required list grows with the people in it (3+ = shared: fire alarm certificate,
    5+ = HMO licence). An unreadable book is a blocker, never a clean bill."""
    book = data.get("book")
    out = {}
    for o in opens:
        pid = o.get("pid")
        if not pid:
            continue
        r = out.setdefault(pid, {"property": o["property"], "town": o["town"], "rooms": 0, "blockers": [],
                                 "short": [], "renewals": [], "works": []})
        if o["kind"] in ("room", "void", "prep"):
            r["rooms"] += o["rooms"]
        if o["kind"] == "room":
            r["works"].append(f"room works not done yet (the room move is {o.get('status') or 'Adopted'})")
        elif o["kind"] == "prep":
            r["works"].append(f"a room is still {(o.get('status') or 'being made ready').lower()}")
        elif o["kind"] == "notice":
            r["works"].append(f"the tenant there leaves {fmt_day(parse_day(o['from']))}")
    for pid, r in out.items():
        r["people"] = occupants(data, pid) + r["rooms"]
        if r["works"]:
            r["short"].append("works")
        if book is None:
            r["blockers"].append("the compliance book could not be read, so nothing is known to be in order")
            r["short"].append("book unreadable")
            continue
        page = book.get(pid)
        if not page:
            r["blockers"].append("this house has no page in the compliance book")
            r["short"].append("no compliance record")
            continue
        own = list(page.get("required") or [])
        need = own + [t for t, n in (("Fire Alarm Cert", SHARED_FROM), ("HMO Cert", LICENCE_FROM))
                      if r["people"] >= n and t not in own]
        holds = page.get("holds") or {}
        for t in need:
            word, h = CERT_WORDS.get(t, t), holds.get(t)
            why = f" (needed with {r['people']} people)" if t not in own else ""
            if not h:
                text = f"no {word} on file{why}"
            elif h.get("state") == "expired":
                d = parse_day(h.get("renewalDate"))
                text = f"{word} expired" + (f" {fmt_day(d)}" if d else "")
            elif h.get("state") == "no date":
                text = f"{word} has no date on file"
            else:
                if h.get("state") == "due":
                    r["renewals"].append(f"{word} renews {fmt_day(parse_day(h.get('renewalDate')))}")
                continue
            r["blockers"].append(text)
            r["short"].append(BLOCKER_SHORT.get(t, t))
    return out


def rooms_task(pid, r, day):
    """One task per house for AI Compliance (its standing lane: certificates, licences,
    landlord insurance): everything that stops a new tenant moving in, found in the compliance book."""
    desc = (f"{r['property']} has rooms we are finding tenants for (the tenant-finding chain). Kevin's way: "
            "tenants secure a room with their documents done, the works are done, and they move in a few days "
            f"later. Nobody new can move in until the house is legal for the {r['people']} people it will hold.\n\n"
            "Open today (from the compliance book):\n" + "\n".join(f"- {b}" for b in r["blockers"])
            + (f"\n\nRenewing soon: {'; '.join(r['renewals'])}" if r["renewals"] else "")
            + "\n\nSearch every record first (the compliance book, both Drives, Gmail): a certificate may exist "
            "and not be filed, or a policy may cover this house under another name. Link any open COMPLIANCE "
            "task for the same item instead of starting a second one. Our own certificates: three quotes, "
            "cheapest to Roy to book. An HMO licence: prepare the West Suffolk application; Kevin pays the fee. "
            "File each certificate with agent-dispatch.py certificate. The chain re-reads the book every morning "
            "and shows what is still open on the Growth Plan and in Kevin's 09:00 brief.")
    return {"kind": "rooms", "town": r["town"],
            "name": f"{PREFIXES['rooms']}{r['property']}: make it legal for new tenants {fmt_day(day)}",
            "description": desc, "notes": f"TENANT CHAIN IDS: {pid}"}


def blockers_line(rb):
    """'5 Dalham Place: gas cert, EPC, HMO licence, works' for every house with anything open."""
    return "; ".join(f"{r['property']}: {', '.join(r['short'])}" for r in rb.values() if r["short"])


def chain_ids(task):
    m = IDS_RE.search(str(task["fields"].get(TK["notes"]) or ""))
    return {x.strip() for x in (m.group(1).split(",") if m else []) if x.strip()}


def by_lead(data, kind):
    """{lead id: [task]} for the chain's per-person tasks of one kind (the lead id rides in its IDS line)."""
    out = {}
    for t in chain_tasks(data, kind):
        for i in chain_ids(t):
            out.setdefault(i, []).append(t)
    return out


def uk_mobile(raw):
    """A UK mobile in +447 form, or "" when it is not one (the same reading as send-text.py)."""
    digits = re.sub(r"[^\d+]", "", str(raw or ""))
    if digits.startswith("00"):
        digits = "+" + digits[2:]
    if digits.startswith("07"):
        digits = "+44" + digits[1:]
    elif digits.startswith("447"):
        digits = "+" + digits
    return digits if re.fullmatch(r"\+447\d{9}", digits) else ""


def roy_text_body(lead, day):
    """The text Roy gets about one applicant: who, how old, what they need, how to reach them. Never more
    than one text's worth; the email on his viewings list carries the rest."""
    f = lead["fields"]
    name = " ".join(str(f.get(L["name"]) or "an applicant").split())[:40]
    dob, move = parse_day(f.get(L["dob"])), parse_day(f.get(L["moveBy"]))
    town = next(iter(lead_areas(lead)), "a room")
    bits = [f"New room applicant for {town}: {name}"]
    if dob:
        bits.append(f"aged {age_on(dob, day)}")
    bits.append("on Universal Credit")
    bits.append(f"wants to move by {fmt_day(move)}" if move else "no move date given")
    phone = " ".join(str(f.get(L["phone"]) or "").split())[:20]
    body = (", ".join(bits) + ". " + (f"Mobile {phone}. " if phone else "No number given, email only. ")
            + "Please call to book a viewing. The details are on your viewings email from info@. Agile Lets")
    return body[:ROY_TEXT_MAX]


def roy_texted_file():
    try:
        with open(ROY_TEXTED) as fh:
            return json.load(fh)
    except FileNotFoundError:
        return {}


def save_roy_texted(state):
    """Atomic: a half-written ledger would text Roy about everyone again (python-scripts rule)."""
    os.makedirs(os.path.dirname(ROY_TEXTED), exist_ok=True)
    tmp = ROY_TEXTED + ".tmp"
    with open(tmp, "w") as fh:
        json.dump(state, fh)
    os.replace(tmp, ROY_TEXTED)


def first_name(lead):
    return (str(lead["fields"].get(L["name"]) or "").split() or ["there"])[0].title()


def can_email(data, lead):
    """A person who asked for a room on the form with consent: never a past applicant, never an opt-out."""
    f = lead["fields"]
    e = email_of(f.get(L["email"]))
    return bool(e and ADDR_RE.fullmatch(e) and f.get(L["consent"]) and not is_legacy(lead) and e not in suppressed(data))


def movein_task(data, lead, opens, rb, day):
    """Roy's one task per person securing a room: the in-person checks, the signing, then the works."""
    f = lead["fields"]
    towns = lead_towns(lead_areas(lead)) & {o["town"] for o in opens} or {o["town"] for o in opens}
    town = sorted(towns)[0] if towns else "our area"
    here = [r for r in rb.values() if r["town"] in towns]
    emailed = can_email(data, lead)
    docs = ("We have emailed them for it (reply to that email goes to info@)." if emailed
            else "Ask them for it: they are phone only, with no consent on file for emails.")
    rooms = "\n".join(f"- {r['property']}: " + ("; ".join(r["blockers"] + r["works"]) or "nothing open")
                      + (f". Coming up: {'; '.join(r['renewals'])}" if r["renewals"] else "") for r in here) \
        or "- No house with an open room was found for their town. Reply with the house you have in mind."
    desc = (f"{f.get(L['name']) or 'This person'} wants a room in {town}. Phone: {f.get(L['phone']) or 'none on file'}. "
            f"Email: {f.get(L['email']) or 'none'}.\n\n"
            "Kevin's way: they secure the room with their documents done, then the works are done, and they "
            "move in a few days after the works.\n\n"
            "1. Right to rent (in person): see their original photo ID, or check a gov.uk share code. Keep a "
            "copy and note the date.\n"
            f"2. Proof of Universal Credit: their latest UC statement showing the housing element. {docs}\n"
            f"3. A reference: a previous landlord or a support worker. {docs.split(' (')[0] if emailed else 'Ask them for one.'}\n"
            "4. Which room: reply with the house and the room.\n"
            "5. Tenancy agreement: once 1 to 3 are done, send it for signing. Agile Lets signs first, then you "
            "and Kevin, from info@agilelets.co.uk.\n"
            "6. Works and move-in date: once it is signed, book the works with the maintenance provider and a "
            "move-in date a few days after they finish.\n\n"
            f"Before anyone new moves in, the house must be legal. Open today:\n{rooms}\n\n"
            "The chain checks these every morning. Reply to this email as each item is done, for example "
            "\"right to rent done\", \"signed\" or \"moved in 3 Oct\".")
    return {"kind": "movein", "town": town,
            "name": f"{PREFIXES['movein']}{f.get(L['name']) or 'new tenant'} for a room in {town} {fmt_day(day)}",
            "description": desc, "ids": [lead["id"]]}


def docs_card(data, lead, town, day):
    """The one email asking a person who is securing a room for their UC statement and a reference."""
    e, rent = email_of(lead["fields"].get(L["email"])), room_rent(town, day)
    if not rent:
        return None
    body = (f"Hello {first_name(lead)},\n\nThank you for choosing a room with Agile Lets in {town}. The rent is "
            f"£{rent} a month. To hold it "
            f"for you, please send us these with our two-minute form: {docs_link(lead)}\n\n"
            "1. Your latest Universal Credit statement showing the housing element. A screenshot of the "
            "statement in your UC journal is fine.\n"
            "2. The name and phone number or email of someone who can give you a reference: a previous "
            "landlord or a support worker.\n\n"
            "If the form does not work for you, reply to this email with them instead.\n\n"
            "We will also check your photo ID in person before you move in. It is the right to rent check "
            "the law asks every landlord to make.\n\n"
            "If you would rather not hear from us, reply STOP.")
    return {"kind": "docs", "town": town, "name": f"{PREFIXES['docs']}{first_name(lead)} for a room in {town} {fmt_day(day)}",
            "description": f"Tenant-finding chain: ask {first_name(lead)}, who is securing a room in {town}, for their "
                           "UC statement and a reference.",
            "output": email_block([e], DOCS_SUBJECT, body,
                                  track_record([parse_day(lead["fields"].get(L["lastContacted"]))],
                                               "email to this person (Tenant Leads, Last Contacted)"),
                                  f"sending this email to {first_name(lead)} from {SENDER}."),
            "ids": [lead["id"]], "emails": [e],
            "plainTask": f"Ask {first_name(lead)}, who wants a room in {town}, for their UC statement and a reference.",
            "plainApprove": "They get one email asking for the two documents. Roy checks their ID in person."}


def funnel(data, day):
    """Results, not steps: who was told, who signed up, and where people are now (Kevin, 25 Sep 2026)."""
    since = day - timedelta(days=FUNNEL_DAYS)
    real = [l for l in data["leads"] if not is_legacy(l)]
    stage = lambda l: sel(l["fields"].get(L["stage"]))
    moved = [l for l in data["leads"] if stage(l) == "Became tenant"
             and "became a tenant" in str(l["fields"].get(L["screening"]) or "")]
    return {"days": FUNNEL_DAYS,
            "told": sum(1 for r in data["refs"] if (parse_day(r["fields"].get(R["lastEmailed"])) or date.min) >= since),
            "signedUp": sum(1 for l in real if (created_day(l) or date.min) >= since),
            "qualified": sum(1 for l in data["leads"] if stage(l) in QUALIFIED_STAGES),
            "viewings": sum(1 for l in data["leads"] if stage(l) == BOOKED),
            "securing": sum(1 for l in data["leads"] if stage(l) == SECURING),
            "movedIn": len(moved)}


# ─── the chain's own tasks ───────────────────────────────────────────
REFUSED_MARK = "TENANT CHAIN REFUSED"
SUPERSEDED_MARK = "TENANT CHAIN SUPERSEDED"


def chain_tasks(data, kind, town=None):
    """The chain's own tasks of one kind (optionally for a town). A card the submit gate refused is
    left out, so the chain tries again the next day and the monitor stays red until one lands."""
    pre = PREFIXES[kind] + (town or "")
    return [t for t in data["tasks"] if str(t["fields"].get(TK["name"]) or "").startswith(pre)
            and REFUSED_MARK not in str(t["fields"].get(TK["notes"]) or "")
            and SUPERSEDED_MARK not in str(t["fields"].get(TK["notes"]) or "")]


def created_day(rec):
    return parse_day(rec.get("createdTime"))


def is_open(task):
    return sel(task["fields"].get(TK["status"])) not in OPEN_TASK_STATES


def due_again(tasks, every_days, day):
    """(due, why): nothing open, and the newest is older than the interval."""
    live = [t for t in tasks if is_open(t)]
    if live:
        oldest = min(created_day(t) for t in live)
        return False, f"waiting since {fmt_day(oldest)}"
    last = max((created_day(t) for t in tasks), default=None)
    if last and (day - last).days < every_days:
        return False, f"last one {fmt_day(last)}"
    return True, ""


def sent_days(tasks):
    return [datetime.strptime(m, "%d %b %Y").date()
            for t in tasks for m in SENT_RE.findall(str(t["fields"].get(TK["notes"]) or ""))]


# ─── emails (cards) ──────────────────────────────────────────────────
def room_rent(town, day):
    """'897.52', the exact monthly rent a room in this town is offered at, or '' when none is on file."""
    return ROOM_RENTS.get(town, "") if day <= RENT_VALID_TO else ""


def priced(towns, day):
    """The towns whose rooms have an exact rent on file today: the only ones anything written goes out for."""
    return {t: o for t, o in towns.items() if room_rent(t, day)}


def rooms_line(opens):
    """(rooms, streets, when) as an outside reader is told them: ONLY rooms vacant and ready today. A room
    in works, a Growth Plan room move, a notice or a room kept for a move is never counted (Kevin's four
    corrections, 14 Oct to 11 Nov 2026). (0, [], '') when none is ready: the caller then says no number."""
    ready = ready_rooms(opens)
    n = sum(o["rooms"] for o in ready)
    streets = sorted({street(o["property"]) for o in ready if o["property"]})
    return n, streets, ("free now" if n else "")


def email_block(to_each, subject, body, record, carry):
    return (f"{record}\nTO-EACH: {', '.join(to_each)}\nFROM: {SENDER}\nSUBJECT: {subject}\n---\n"
            f"{body.strip()}\n\nKind regards\nAgile Lets\n\n"
            f"**Carrying this out will involve:** {carry}")


def track_record(dates, what):
    """The dated TRACK RECORD block submit requires on Correspondence (Kevin, 8 Sep 2026)."""
    dated = sorted({d for d in dates if d})
    if not dated:
        return f"TRACK RECORD: none found (searched {what})"
    return "TRACK RECORD:\n" + "\n".join(f"- {fmt_day(d)}: the last {what} went out" for d in dated[-3:])


def mailout_body(towns, day):
    """The same words for every referrer in one group: every town near them with a room vacant and ready
    today, with that number and no other, or 'register now' (no number) when no room is ready."""
    link = form_link("Referrer")
    open_towns = [t for t, os_ in towns if rooms_line(os_)[0]]
    if open_towns:
        parts = []
        for town, os_ in towns:
            n, streets, when = rooms_line(os_)
            if not n:
                continue
            parts.append(f"- {town}: {n} room{'s' if n != 1 else ''} {when}, in "
                         f"{'a shared house' if n == 1 else 'shared houses'} on "
                         f"{', '.join(streets) or 'a street in ' + town}. "
                         f"The rent is £{room_rent(town, day)} a month{' for each room' if n != 1 else ''}.")
        where = " and ".join(open_towns)
        return (f"Rooms in {where} for single adults aged 35+ on Universal Credit",
                f"Hello,\n\nAgile Lets has rooms for single adults aged 35 or over who claim Universal Credit:\n\n"
                + "\n".join(parts) + "\n\n"
                "That is the one-bedroom Local Housing Allowance rate, so the housing element covers it. "
                "We welcome people moving on from hostels, supported housing or sofa surfing.\n\n"
                "If you work with someone who needs a room, please ask them to fill in our two-minute form, "
                f"or fill it in with them:\n{link}\n\nWe reply to everyone who fits.\n\n"
                "If you would rather not hear from us, reply STOP and we will take you off our list.")
    where = " and ".join(t for t, _ in towns)
    rents = sorted({room_rent(t, day) for t, _ in towns} - {""})
    return (f"Rooms in {where} for single adults aged 35+ on Universal Credit",
            f"Hello,\n\nAgile Lets lets rooms in {where} to single adults aged 35 or over who claim Universal "
            f"Credit. Rooms come up through the year at £{' or £'.join(rents)} a month, the one-bedroom Local Housing "
            "Allowance rate.\n\nIf you work with someone who needs one, please ask them to register now "
            f"with our two-minute form, so we can call them as soon as a room is free:\n{link}\n\n"
            "If you would rather not hear from us, reply STOP and we will take you off our list.")


def referrers_busy(data, day, pending_only=False, for_rooms=True):
    """Referrer ids a mail-out card holds: while it waits, while it is sent but not yet settled, and
    for its own interval from the day it was raised whatever became of it. A card Kevin rejects
    therefore holds its referrers for 14 days (28 for "register now") instead of coming back the
    next morning (review, 25 Sep 2026). A card the submit gate refused holds nobody (chain_tasks)."""
    busy = set()
    for t in chain_tasks(data, "mailout"):
        name = str(t["fields"].get(TK["name"]) or "")
        notes_text = str(t["fields"].get(TK["notes"]) or "")
        # A "register now" card holds its referrers 28 days against another register-now card, but
        # only 14 against news of real rooms: a room that opens is told within a fortnight.
        every = MAILOUT_QUIET_EVERY_DAYS if ("register now" in name and not for_rooms) else MAILOUT_EVERY_DAYS
        recent = (not pending_only) and created_day(t) and (day - created_day(t)).days < every
        sent_unsettled = bool(SENT_RE.search(notes_text)) and SETTLED_MARK not in notes_text
        ids = IDS_RE.search(notes_text)
        if ids and (is_open(t) or sent_unsettled or recent):
            busy |= {x.strip() for x in ids.group(1).split(",") if x.strip()}
    return busy


def mailout_cards(data, towns, day):
    """One card per group of referrers who share the same open towns near them.

    Due per REFERRER, not per town (review, 25 Sep 2026): every Soham referrer also serves Haverhill,
    so a card per town left Soham's always empty. Each referrer hears at most every 14 days while a
    town near them has a room vacant and ready today, every 28 days with none, and is never on two
    waiting cards. A town whose openings are all in works, room moves, notices or kept for a move is
    told nothing about rooms (Kevin, 28 Oct 2026); the card names every room and its Rental Units
    status, counted or not, so Kevin can check the number before he approves."""
    every_open = towns
    towns = priced(ready_by_town(every_open), day)
    stop = suppressed(data)
    busy_rooms, busy_quiet = referrers_busy(data, day, for_rooms=True), referrers_busy(data, day, for_rooms=False)
    rank = {"High": 0, "Medium": 1, "Low": 2}
    groups = {}
    for r in data["refs"]:
        f = r["fields"]
        email = email_of(f.get(R["email"]))
        if not email or email in stop or sel(f.get(R["status"])) != "Active":
            continue
        area = sel(f.get(R["area"]))
        near_open = tuple(sorted(t for t in towns if area in NEAR.get(t, {t})))
        near_home = tuple(sorted(t for t in HOME_TOWNS if room_rent(t, day) and area in NEAR.get(t, {t})))
        key, every = (near_open, MAILOUT_EVERY_DAYS) if near_open else (near_home, MAILOUT_QUIET_EVERY_DAYS)
        if not key or r["id"] in (busy_rooms if near_open else busy_quiet):
            continue
        last = parse_day(f.get(R["lastEmailed"]))
        if last and (day - last).days < every:
            continue
        groups.setdefault(key, []).append((rank.get(sel(f.get(R["confidence"])), 3), email, r["id"]))
    cards = []
    for key, rows in sorted(groups.items()):
        seen, refs = set(), []
        for _, email, rid in sorted(rows):
            if email not in seen:
                seen.add(email)
                refs.append((email, rid))
        open_towns = [t for t in key if t in towns]
        subject, body = mailout_body([(t, towns.get(t, [])) for t in key], day)
        label = " and ".join(key) + (" rooms" if open_towns else " register now")
        free = sum(rooms_line(towns[t])[0] for t in open_towns)
        evidence = rooms_evidence([o for t in key for o in every_open.get(t, [])])
        for i in range(0, len(refs), TO_EACH_MAX):
            chunk = refs[i:i + TO_EACH_MAX]
            ids = {rid for _, rid in chunk}
            last = [parse_day(r["fields"].get(R["lastEmailed"])) for r in data["refs"] if r["id"] in ids]
            what = ("; ".join(o["label"] for t in open_towns for o in towns[t]) if open_towns
                    else "rooms coming up, so they register people now")
            near = " and ".join(key)
            cards.append({
                "kind": "mailout", "town": key[0], "towns": list(key),
                "name": f"{PREFIXES['mailout']}{label} {fmt_day(day)}" + (f" ({i // TO_EACH_MAX + 1})" if len(refs) > TO_EACH_MAX else ""),
                "description": f"Tenant-finding chain: tell {len(chunk)} council, charity and support contacts near {near} about {what}.\n\n{evidence}",
                "output": email_block([e for e, _ in chunk], subject, body,
                                      track_record(last, "mail-out to these contacts (Tenant Referrers, Last Emailed)"),
                                      f"sending this email separately to each of the {len(chunk)} contacts above from {SENDER}."),
                "ids": [rid for _, rid in chunk], "emails": [e for e, _ in chunk],
                "plainTask": (f"Tell {len(chunk)} housing and support contacts near {near} we have {free} room{'s' if free != 1 else ''} "
                              "free for people aged 35+ on Universal Credit." if open_towns else
                              f"Ask {len(chunk)} housing and support contacts near {near} to register people aged 35+ on "
                              "Universal Credit for our next room. No room is free today, so the email gives no number."),
                "plainApprove": f"The same short email goes to each of the {len(chunk)} contacts separately, from info@agilelets.co.uk, signed Agile Lets."})
    return cards


def referrers_near(data, town):
    return [r for r in data["refs"] if sel(r["fields"].get(R["status"])) == "Active" and r["fields"].get(R["email"])
            and sel(r["fields"].get(R["area"])) in NEAR.get(town, {town})]


def tenant_town(data, tenant_fields):
    units = {u["id"]: u["fields"] for u in data["units"]}
    props = {p["id"]: p["fields"] for p in data["props"]}
    for uid in links(tenant_fields.get(TN["unit"])):
        for pid in links((units.get(uid) or {}).get(U["property"])):
            area = (props.get(pid) or {}).get(P["area"])
            if area:
                return str(area).strip()
    return ""


def referral_recipients(data, town, day):
    """The addresses the referral email goes to: only tenants Roy has said to ask (Kevin, 30 Sep 2026)."""
    return [email_of(t["fields"].get(TN["email"])) for t in referral_candidates(data, town, day)
            if sel(t["fields"].get(TN["referralAsk"])) == ASK_YES][:TO_EACH_MAX]


def referral_card(data, town, opens, day):
    """The £50 referral email. It names a number of rooms, so with no room vacant and ready today it is
    not drafted at all (None), and the chain tries again on a later day."""
    n, _, _ = rooms_line(opens)
    rent = room_rent(town, day)
    to = referral_recipients(data, town, day) if n and rent else []
    if not to:
        return None
    body = (f"Hello,\n\nWe have {n} room{'s' if n != 1 else ''} free in {town}, at £{rent} a month"
            f"{' each' if n != 1 else ''}. Do you know someone aged "
            "35 or over, living on their own and claiming Universal Credit, who needs somewhere to live?\n\n"
            "Ask them to fill in this two-minute form and put your name where it asks who told them about us:\n"
            f"{form_link('Tenant referral')}\n\nIf they move in, we pay you £{BONUS_AMOUNT} once their first "
            "month's rent has been paid.\n\nIf you would rather not get these emails, reply STOP.")
    return {"kind": "referral", "town": town, "name": f"{PREFIXES['referral']}{town} friends {fmt_day(day)}",
            "description": f"Tenant-finding chain: ask {len(to)} current tenants in {town} on Universal Credit, aged 35+, to refer a friend for £{BONUS_AMOUNT}.\n\n"
                           + rooms_evidence(opens) + "\n\n"
                           "Roy said to ask: " + ", ".join(str(t["fields"].get(TN["name"]) or "?") for t in referral_candidates(data, town, day)
                                                         if email_of(t["fields"].get(TN["email"])) in to) + ".",
            "output": email_block(to, f"£{BONUS_AMOUNT} for you when a friend moves in", body,
                                  track_record(sent_days(chain_tasks(data, "referral", town)),
                                               "tenant referral email (TENANT REFERRAL cards)"),
                                  f"sending this email separately to each of the {len(to)} tenants above from {SENDER}."),
            "ids": [], "emails": to,
            "plainTask": f"Ask {len(to)} of our tenants in {town}, the ones Roy said to ask, to refer a friend who needs a room.",
            "plainApprove": f"Each tenant gets the same short email separately, offering £{BONUS_AMOUNT} when their friend moves in and pays the first rent."}


def referral_candidates(data, town, day):
    """Tenants the referral email may go to, before Roy's say: active, on Universal Credit, aged 35+,
    in the town, with an email address nobody has stopped. One tenant per address."""
    stop, out, seen = suppressed(data), [], set()
    for t in data["tenants"]:
        f = t["fields"]
        if sel(f.get(TN["status"])) != "Active" or sel(f.get(TN["rentType"])) != "Universal Credit":
            continue
        dob = parse_day(f.get(TN["dob"]))
        if not (f.get(TN["aged35"]) or (dob and age_on(dob, day) >= 35)):
            continue
        email = email_of(f.get(TN["email"]))
        if email and email not in stop and tenant_town(data, f) == town and email not in seen:
            seen.add(email)
            out.append(t)
    return out


def tenant_place(data, tenant_fields):
    """'Room 3, 5 Dalham Place': where a tenant lives, so Roy knows who we mean."""
    units = {u["id"]: u["fields"] for u in data["units"]}
    props = {p["id"]: p["fields"] for p in data["props"]}
    for uid in links(tenant_fields.get(TN["unit"])):
        uf = units.get(uid) or {}
        house = next((str((props.get(pid) or {}).get(P["name"]) or "") for pid in links(uf.get(U["property"]))), "")
        unit = str(uf.get(U["name"]) or "")
        return unit if house and house in unit else ", ".join(x for x in (unit, house) if x)
    return ""


def referral_gate(data, town, day):
    """Roy's say on the referral email for one town (Kevin, 30 Sep 2026).

    ask:  tenants Roy has not answered for and who are on no check list from the last
          REFERRAL_EVERY_DAYS; empty while a list is still open (one list at a time).
    wait: why the card waits for Roy ("" when it may go to the tenants he has said yes to). Once he has
          answered a whole list, the tenants on it never wait for a newcomer he has not been asked about
          (1 Dec 2026: six yeses would have waited another week for two new tenants)."""
    cands = referral_candidates(data, town, day)
    checks = chain_tasks(data, "refcheck", town)
    live = [c for c in checks if is_open(c)]
    recent = {i for c in checks if (day - (created_day(c) or day)).days < REFERRAL_EVERY_DAYS for i in chain_ids(c)}
    unanswered = [t for t in cands if not sel(t["fields"].get(TN["referralAsk"]))]
    ask = [] if live else [t for t in unanswered if t["id"] not in recent][:TO_EACH_MAX]
    young = sorted((c for c in live if (day - (created_day(c) or day)).days < REFCHECK_WAIT_DAYS), key=created_day)
    settled = (any(not is_open(c) and chain_ids(c) for c in checks)
               and any(sel(t["fields"].get(TN["referralAsk"])) == ASK_YES for t in cands))
    wait = ("" if settled else "Roy is being asked which tenants to email" if ask else
            f"waiting for Roy's answer on the list of {fmt_day(created_day(young[0]))}" if young else "")
    return {"ask": ask, "wait": wait, "candidates": cands, "unanswered": unanswered, "open": live}


def refcheck_task(data, town, tenants, day):
    """Roy's list: which of these tenants may we email about the £50 referral bonus?"""
    lines = []
    for i, t in enumerate(tenants, 1):
        where = tenant_place(data, t["fields"])
        lines.append(f"{i}. {t['fields'].get(TN['name']) or 'name not on file'}" + (f", {where}" if where else ""))
    desc = (f"Kevin wants to ask some of our tenants in {town} to recommend a friend who needs a room. We pay "
            f"the tenant £{BONUS_AMOUNT} once their friend moves in and pays the first month's rent.\n\n"
            "Before anything goes out: which of these should we email, and which should we leave alone? "
            "Go on how happy they are with us and whether they would want to help.\n\n"
            + "\n".join(lines) + "\n\n"
            "Reply to this email with each first name and yes or no, one per line or split by commas. "
            "\"All yes except\" and a name works too. Nothing goes to any tenant until you answer, and Kevin "
            "approves the email itself.")
    return {"kind": "refcheck", "town": town, "name": f"{PREFIXES['refcheck']}{town} tenants to ask {fmt_day(day)}",
            "description": desc, "notes": f"TENANT CHAIN IDS: {','.join(t['id'] for t in tenants)}",
            "reason": REFCHECK_REASON}


def ask_reading(text):
    """Roy's words about one tenant on a referral check: ASK_YES, ASK_NO, UNCLEAR, or None (nothing said)."""
    t, found = str(text or "").replace("\u2019", "'"), set()
    if ASK_IDIOM_YES.search(t):
        found.add(ASK_YES)
        t = ASK_IDIOM_YES.sub(" ", t)
    if ASK_UNSURE.search(t):
        return UNCLEAR
    if ASK_NEGATIVE.search(t):
        found.add(ASK_NO)
        t = ASK_NEGATIVE.sub(" ", t)
    if ASK_POSITIVE.search(t):
        found.add(ASK_YES)
    return UNCLEAR if len(found) > 1 else next(iter(found), None)


def roy_ask_verdicts(words, people):
    """{tenant id: ASK_YES | ASK_NO | UNCLEAR} for everyone one reply of Roy's settles on a check list.

    `people` are {"id", "fields": {L["name"]: name}} so the viewings name matcher reads them. Each line
    or sentence is read on its own, and a line naming several people is cut at its commas ("Andy yes,
    Peter no"). With no commas the verdict sits after each name ("Andy yes Peter no") unless the line
    opens with one ("Yes Andy no Peter"). "All yes except Peter" is a yes for everyone not named and a
    no for Peter; a name read two ways, or named with nothing readable, is UNCLEAR."""
    text = ASK_WRAP.sub(" ", str(words or "").replace("\u2019", "'"))

    def named(seg):
        return [p for p in people if name_spans(seg, p, people)]

    def everyone(head):
        """What a sentence about all of them says: a plain reading, or an instruction to send to all."""
        if not ASK_ALL.search(head) or named(head):
            return None
        return ask_reading(head) or (ASK_YES if ASK_SEND_ALL.search(head) and not ASK_LATER.search(head) else None)

    direct, blanket, pieces = {}, [], []
    for seg in (x for x in ASK_SPLIT.split(text) if x and x.strip()):
        m = ASK_EXCEPT.search(seg)
        head = seg[:m.start()] if m else seg
        verdict = everyone(head)
        if verdict:
            blanket.append((verdict, named(seg[m.end():]) if m else []))
            continue
        pieces += [x for x in seg.split(",") if x.strip()] if len(named(seg)) > 1 else [seg]
    for seg in pieces:
        who = named(seg)
        if len(who) == 1:
            direct.setdefault(who[0]["id"], set()).add(ask_reading(seg) or UNCLEAR)
            continue
        marks = sorted((a, b, p["id"]) for p in who for a, b in name_spans(seg, p, people))
        before = bool(marks) and bool(ask_reading(seg[:marks[0][0]]))
        whole = ask_reading(seg)
        for i, (a, b, pid) in enumerate(marks):
            part = (seg[(marks[i - 1][1] if i else 0):a] if before
                    else seg[b:(marks[i + 1][0] if i + 1 < len(marks) else len(seg))])
            direct.setdefault(pid, set()).add(ask_reading(part) or whole or UNCLEAR)
    out = {pid: (rs.pop() if len(rs) == 1 else UNCLEAR) for pid, rs in direct.items()}
    if blanket:
        readings = {r for r, _ in blanket}
        rest = readings.pop() if len(readings) == 1 and not readings & {UNCLEAR} else UNCLEAR
        excepted = {p["id"] for _, ex in blanket for p in ex}
        for p in people:
            if p["id"] not in out:
                out[p["id"]] = ({ASK_YES: ASK_NO, ASK_NO: ASK_YES}.get(rest, UNCLEAR) if p["id"] in excepted else rest)
    return out


def given_away(task):
    """Kevin's words when he rejected an AI task because someone else has it (30 Sep 2026, TENANT ROOMS:
    "Roy is dealing with this directly"), or "" for any other task."""
    if sel(task["fields"].get(TK["outcome"])) != "Rejected":
        return ""
    return str(task["fields"].get(TK["feedback"]) or "").strip() or "rejected"


def heard_day(lead):
    return parse_day(lead["fields"].get(L["heardFrom"])) or created_day(lead)


def keepwarm_leads(data, day):
    stop, out = suppressed(data), []
    for l in data["leads"]:
        f = l["fields"]
        if (is_legacy(l) or sel(f.get(L["stage"])) not in QUALIFIED_STAGES or not f.get(L["consent"])
                or not f.get(L["email"]) or email_of(f.get(L["email"])) in stop):
            continue
        last = parse_day(f.get(L["lastContacted"])) or created_day(l)
        heard = heard_day(l)
        if last and (day - last).days >= KEEPWARM_AFTER_DAYS and heard and (day - heard).days < ARCHIVE_AFTER_DAYS:
            out.append(l)
    return out[:TO_EACH_MAX]


def keepwarm_card(data, day):
    leads = keepwarm_leads(data, day)
    if not leads:
        return None
    to, seen = [], set()
    for l in leads:
        e = email_of(l["fields"].get(L["email"]))
        if e not in seen:
            seen.add(e)
            to.append(e)
    body = ("Hello,\n\nYou registered with Agile Lets for a room. Are you still looking?\n\n"
            f"- If yes, reply YES. If anything has changed, fill in the form again: {form_link('Other')}\n"
            "- If you have found somewhere, reply NO and we will stop contacting you.")
    last = [parse_day(l["fields"].get(L["lastContacted"])) for l in leads]
    return {"kind": "keepwarm", "town": "", "name": f"{PREFIXES['keepwarm']}room list check {fmt_day(day)}",
            "description": f"Tenant-finding chain: ask {len(to)} people who registered for a room whether they still need one.",
            "output": email_block(to, "Are you still looking for a room?", body,
                                  track_record(last, "check-in to these people (Tenant Leads, Last Contacted)"),
                                  f"sending this email separately to each of the {len(to)} people above from {SENDER}."),
            "ids": [l["id"] for l in leads], "emails": to,
            "plainTask": f"Check in with {len(to)} people on our room list to see if they still need a room.",
            "plainApprove": "Each person gets the same short email separately asking them to reply YES or NO."}


# ─── adverts (Roy) ───────────────────────────────────────────────────
# Wording rules (researched 25 Sep 2026, brain Knowledge/tenant-finding-channels.md):
#   * age is outside the Equality Act's letting rules (s.32(1)), so "aged 35 or over" is lawful,
#     but Facebook's Commerce Policy bans any age preference, so the Facebook copy carries none;
#   * "Universal Credit welcome" is lawful (Renters' Rights Act 2025 s.34 bans "No DSS");
#   * never "no children" (s.33): a room "suits one adult".
ADVERT_CHANNELS = (
    ("OpenRent", "OpenRent (free listing; turn on 'DSS Preferred'. It bans links in the text, and the landlord tick on "
                 "its last page is Kevin's yes. Contact name Roy)", True),
    ("Gumtree", "Gumtree (Flats and Houses, rooms to rent; free, from the info@ account. A link in the text is a paid "
                "extra, so this version has none. If the price box takes whole pounds only, put {box}. Contact name "
                "Roy)", True),
    ("Other", "Find My Move (free; tick 'Suitable for DSS')", True),
    ("DSS Move", "DSS Move (dssmove.co.uk, £3 a month per home, stop any time; Kevin pays. At least 3 photos of the real "
                 "room and house: its terms say the photos must be accurate and the house must hold its gas, "
                 "electrical and energy certificates. It hides links and phone numbers in the text, so this version "
                 "has none: enquiries come through DSS Move. Its price box takes whole pounds: put {box}, because a "
                 "box lower than the exact rent would break the rent law)", True),
    ("Facebook", "Facebook: Marketplace and the {town} community groups, from the Agile Lets page or your own. "
                 "Facebook bans age preferences, so this version does not mention age", False),
)


def listing_blockers(data, opens):
    """{property: [what it still lacks]} for houses with a room ready to tell people about that may not go
    on a site whose terms make the landlord confirm the gas, electrical and energy certificates (DSS Move,
    terms read 1 Dec 2026)."""
    rb = room_blockers(data, [o for o in opens if o.get("ready")])
    need = ("GSC", "EICR", "EPC")
    out = {}
    for pid, r in rb.items():
        page = (data.get("book") or {}).get(pid)
        holds = (page or {}).get("holds") or {}
        lacks = [BLOCKER_SHORT[t] for t in need if (holds.get(t) or {}).get("state") not in ("in date", "due")]
        if not page or lacks:
            out[r["property"]] = lacks or ["no compliance record"]
    return out


# Sites that hide or refuse a link in the advert text: people answer through the site, and Roy's reply
# carries the form (Kevin, 1 Dec 2026: Roy is the contact on every advert).
NO_LINK_CHANNELS = ("OpenRent", "Gumtree", "DSS Move")
# SpareRoom is gone: on 1 Dec 2026 it removed our advert four minutes after it was posted and closed the
# account ("only available to a specific client group"). Our text said the room was for someone "on
# Universal Credit" and quoted the housing rate. So the copy says the room is SUITABLE for a Universal
# Credit tenant, never that it is only for one, and never quotes the rate.
#
# One template per house (Kevin, 1 Dec 2026: "save them as a template and then apply them to every site").
# It lives in the private project, never in this public repo. A house without one gets the plain words
# below. A template with no {rent} in it is refused: every advert states one exact rent.
ADVERT_TEMPLATES = os.path.expanduser("~/Projects/kevin-hq/property/room-advert-template.json")
APPLY_BY_MESSAGE = ("To apply, send a message with your age, your town now and the date you need to move. "
                    "Roy from Agile Lets replies with a two-minute form.")


def advert_template(prop):
    """Kevin's saved answers for this house, or None. Unreadable or without the exact rent = None, said aloud."""
    try:
        with open(ADVERT_TEMPLATES) as fh:
            t = json.load(fh).get(prop)
    except FileNotFoundError:
        return None
    except Exception as exc:                       # noqa: BLE001 — a bad file never stops the daily run
        print(f"advert template unreadable, plain words used: {exc}", file=sys.stderr)
        return None
    if t and "{rent}" not in "".join(t.get("text") or []):
        print(f"advert template for {prop} states no rent, plain words used", file=sys.stderr)
        return None
    return t


def advert_text(t, channel, rent, box, says_age, apply):
    """One site's text from a house's template. DSS Move carries no photo line: only real photos of the house
    go there, so a line about another house's photo would describe a photo that is not on the advert."""
    fill = {"{age}": " aged 35 or over" if says_age else "", "{rent}": rent, "{apply}": apply,
            "{box}": f" ({channel} shows whole pounds only, so the price says {box}.)" if channel == "DSS Move" else "",
            "{photo}": "" if channel == "DSS Move" else str(t.get("photo") or "")}
    out = []
    for para in t["text"]:
        for k, v in fill.items():
            para = para.replace(k, v)
        if para.strip():
            out.append(para.strip())
    return "\n".join(out)


def adverts_task(town, opens, day, blocked=None):
    """Advert copy for the rooms vacant and ready today, or None when there is none to advertise.
    blocked = listing_blockers: houses DSS Move may not carry until their certificates are in date.
    Kevin, 1 Dec 2026: every advert says the room is suitable for a Universal Credit tenant."""
    n, streets, when = rooms_line(opens)
    rent = room_rent(town, day)
    if not n or not rent:
        return None
    where = ", ".join(streets) or town
    blocks = []
    box = f"£{math.ceil(float(rent))}"
    houses = sorted({o["property"] for o in ready_rooms(opens) if o["property"]})
    template = advert_template(houses[0]) if len(houses) == 1 else None
    for channel, label, says_age in ADVERT_CHANNELS:
        who = "Suits one adult aged 35 or over" if says_age else "Suits one adult"
        # DSS Move and OpenRent print the town themselves.
        title = ("Room suitable for a Universal Credit tenant" if channel in NO_LINK_CHANNELS and channel != "Gumtree" else
                 f"Room to rent in {town}, aged 35+, suitable for a Universal Credit tenant" if says_age else
                 f"Room to rent in {town}, suitable for a Universal Credit tenant")
        apply = APPLY_BY_MESSAGE if channel in NO_LINK_CHANNELS else f"To apply, fill in our two-minute form: {form_link(channel)}"
        if template:
            title = (template.get("gumtree_title") if channel == "Gumtree" else template.get("title") if channel in NO_LINK_CHANNELS
                     else None) or title
            text = advert_text(template, channel, rent, box, says_age, apply)
        else:
            text = (f"Room in a shared house on {where}, {town}, {when}, suitable for a Universal Credit tenant. {who}. "
                    f"The rent is £{rent} a month."
                    + (f" DSS Move shows whole pounds only, so the price says {box}." if channel == "DSS Move" else "")
                    + f" {apply}")
        if channel == "DSS Move":
            held = "; ".join(f"{p}: {', '.join(x)}" for p, x in (blocked or {}).items())
            label += f"\nNOT YET: needs {held}" if held else ""
        blocks.append(f"{label.replace('{town}', town).replace('{box}', box)}\nTitle: {title}\nText: {text}")
    desc = (f"Rooms to fill: {'; '.join(o['label'] for o in ready_rooms(opens))}.\n\nAdvert copy. Where a site allows a link, "
            "its own form link shows which site brings people in. Photos: two of the room and one of the kitchen. If an advert "
            "is still live, leave it up and only post where it is not. Record each live advert on a TENANT ADVERTS "
            "task as a line: ADVERT LIVE: <site> <url> FROM <day> UNTIL <last day, if the site has one>\n\n"
            + "\n\n".join(blocks))
    return {"kind": "adverts", "town": town, "name": f"{PREFIXES['adverts']}{town} advert copy {fmt_day(day)}",
            "description": desc}


# ─── screening ───────────────────────────────────────────────────────
def lead_towns(areas):
    """Which of our let towns a lead's chosen areas can be served from."""
    towns = set()
    known = {x for n in NEAR.values() for x in n}
    for a in areas or []:
        for town, near in NEAR.items():
            if a in near:
                towns.add(town)
        if a not in known and a != "Other":
            towns.add(a)
    return towns


def screen(f, day, towns):
    """(stage, reason, extra fields) for a New sign-up. Pure: the rules Kevin set, nothing else."""
    extra = {}
    if not f.get(L["consent"]):
        return "Not suitable", "no consent to contact on the form", extra
    dob = parse_day(f.get(L["dob"]))
    if not dob:
        return "New", "no date of birth: ask at the first call", extra
    extra[L["turns35"]] = add_years(dob, 35).isoformat()
    if age_on(dob, day) < 35:
        return ("Waiting to turn 35", f"aged {age_on(dob, day)}; comes back on {fmt_day(add_years(dob, 35))}", extra)
    if sel(f.get(L["uc"])) == "No":
        return "Not suitable", "not on Universal Credit", extra
    if sel(f.get(L["single"])) == "No":
        return "Not suitable", "not moving in on their own", extra
    # Kevin, 25 Sep 2026: the form no longer asks which towns; every sign-up is for Haverhill.
    areas = lead_areas({"fields": f})
    if not lead_towns(areas) & towns:
        return "Not suitable", f"wants {', '.join(areas) or 'no town'}; we have no rooms there", extra
    note = "fits: 35+, on Universal Credit, living alone"
    if sel(f.get(L["uc"])) in ("Applying", "Unknown"):
        note += f" (Universal Credit: {sel(f.get(L['uc'])).lower()}, check at the viewing)"
    return "Qualified", note + "; " + cap_note(f), extra


# The benefit cap decides whether Universal Credit covers the rent (the Growth Plan's calculator:
# earnings over the threshold, LCWRA, PIP or DLA, or a carer element lift it). Capped people still
# qualify; Roy's list puts the exempt first and names the gap to check.
CAP_EXEMPT = ("LCWRA (health element in my UC)", "PIP or DLA", "Carer (carer element or Carer's Allowance)",
              "I work and earn £881+ a month")


def cap_state(f):
    v = sel(f.get(L["cap"]))
    return "exempt" if v in CAP_EXEMPT else "capped" if v == "None of these" else "unknown"


def cap_note(f):
    v, state = sel(f.get(L["cap"])), cap_state(f)
    if state == "exempt":
        return f"benefit cap: exempt ({v.split(' (')[0]})"
    if state == "capped":
        return "benefit cap: applies, so the rent may be short; check the gap, a CRF top-up covers it"
    return "benefit cap: not known, ask at the first call"


def match_tenant_by_name(data, text):
    """The one ACTIVE tenant whose full name is in the 'who told you' answer; None when zero or several."""
    want = f" {norm_name(text)} "
    hits = [t["id"] for t in data["tenants"] if sel(t["fields"].get(TN["status"])) == "Active"
            and norm_name(t["fields"].get(TN["name"])) and f" {norm_name(t['fields'].get(TN['name']))} " in want]
    return hits[0] if len(hits) == 1 else None


# ─── viewings (Roy) ──────────────────────────────────────────────────
def lead_line(lead, day):
    f = lead["fields"]
    dob = parse_day(f.get(L["dob"]))
    bits = [str(f.get(L["name"]) or "?"), f"aged {age_on(dob, day)}" if dob else "age not given: ask",
            str(f.get(L["phone"]) or ""), str(f.get(L["email"]) or ""),
            f"move by {fmt_day(parse_day(f.get(L['moveBy'])))}" if f.get(L["moveBy"]) else "",
            sel(f.get(L["situation"])), f"heard via {sel(f.get(L['heard']))}" if f.get(L["heard"]) else "",
            cap_note(f), f"registered {fmt_day(created_day(lead))}"]
    return ", ".join(b for b in bits if b)


def viewings_text(town, opens, leads, day):
    desc = f"Rooms open in {town}: {'; '.join(o['label'] for o in opens)}.\n\n"
    if leads:
        desc += ("These people registered and fit (aged 35+, on Universal Credit, living alone). Please call or "
                 "text each one this week to book a viewing:\n"
                 + "\n".join(f"{i}. {lead_line(l, day)}" for i, l in enumerate(leads, 1)) + "\n\n")
    return desc + "Reply to this email with what happened to each person: booked, not interested, or no answer."


def viewings_task(data, town, opens, leads, day):
    # People the benefit cap cannot touch first: their rent is covered in full.
    leads = sorted(leads, key=lambda l: {"exempt": 0, "unknown": 1, "capped": 2}[cap_state(l["fields"])])
    return {"kind": "viewings", "town": town, "name": f"{PREFIXES['viewings']}{town} people to call {fmt_day(day)}",
            "description": viewings_text(town, opens, leads, day), "leadIds": [l["id"] for l in leads],
            "count": len(leads)}


def pastmail_leads(data, town, day):
    """The next card's people: the first TO_EACH_MAX of pastmail_pool."""
    return pastmail_pool(data, town, day)[:TO_EACH_MAX]


def pastmail_pool(data, town, day):
    """Past applicants to email, once each (Kevin, 30 Sep 2026): aged 35 or over TODAY by their date of
    birth, a usable email, the town they asked for, never on an earlier card, never an opt-out, never
    someone who is now our tenant. On Universal Credit then first, then the most recent application."""
    held = suppressed(data)
    ours = {email_of(t["fields"].get(TN["email"])) for t in data["tenants"]}
    done = {i for t in chain_tasks(data, "pastmail") for i in chain_ids(t)}
    # An address already emailed is done too: two old rows can share one address.
    emailed = {email_of(l["fields"].get(L["email"])) for l in data["leads"] if l["id"] in done}
    pool = []
    for l in data["leads"]:
        f = l["fields"]
        if not is_legacy(l) or sel(f.get(L["stage"])) != "Past applicant" or l["id"] in done or f.get(L["lastContacted"]):
            continue
        dob, e = parse_day(f.get(L["dob"])), email_of(f.get(L["email"]))
        if not (dob and age_on(dob, day) >= 35) or not (e and ADDR_RE.fullmatch(e)) or e in held or e in ours or e in emailed:
            continue
        if town in lead_towns(lead_areas(l)):
            pool.append(l)
    pool.sort(key=lambda l: str(l["fields"].get(L["legacyRef"]) or ""), reverse=True)
    pool.sort(key=lambda l: sel(l["fields"].get(L["uc"])) != "Yes")
    out, seen = [], set()
    for l in pool:                      # one email per address
        e = email_of(l["fields"].get(L["email"]))
        if e not in seen:
            seen.add(e)
            out.append(l)
    return out


def pastmail_card(data, town, opens, day):
    """Past applicants are emailed ONCE each, with a number of rooms, so with no room vacant and ready
    today there is no card (None): nobody is used up on an email with nothing to offer."""
    n, streets, when = rooms_line(opens)
    rent = room_rent(town, day)
    leads = pastmail_leads(data, town, day) if n and rent else []
    if not leads:
        return None
    to = [email_of(l["fields"].get(L["email"])) for l in leads]
    where = " and ".join(streets) or town
    body = (f"Hello,\n\nYou applied to Agile Lets for a room a few years ago. We have {n} room{'s' if n != 1 else ''} "
            f"{when} in {town}, in {'a shared house' if n == 1 else 'shared houses'} on {where}, for single adults "
            f"aged 35 or over. The rent is £{rent} a month{' for each room' if n != 1 else ''}, which is the "
            "one-bedroom housing rate. Universal Credit welcome.\n\n"
            f"If you still need a room, fill in our two-minute form:\n{form_link('Past applicant')}\n\n"
            "If you no longer need one, reply STOP and we will take you off our list.")
    return {"kind": "pastmail", "town": town, "name": f"{PREFIXES['pastmail']}{town} {fmt_day(day)}",
            "description": f"Tenant-finding chain: email {len(to)} people who applied for a room in 2017 to 2021 and are "
                           "35 or over by date of birth, once each (Kevin, 30 Sep 2026: email only, never a text).\n\n"
                           + rooms_evidence(opens),
            "output": email_block(to, f"Rooms in {town}: are you still looking?", body,
                                  track_record(sent_days(chain_tasks(data, "pastmail")),
                                               "past applicant email (TENANT PAST APPLICANTS cards)"),
                                  f"sending this email separately to each of the {len(to)} people above from {SENDER}."),
            "ids": [l["id"] for l in leads], "emails": to,
            "plainTask": f"Email {len(to)} people who applied for a room with us in 2017 to 2021 and are now 35 or over.",
            "plainApprove": "Each person gets the same short email separately, with our form link and STOP to opt out."}


def adverts_live(data):
    """[(site, url, first day, last day or None)] from the newest TENANT ADVERTS task that records any. The
    newest line for a page wins, so a renewal is one more line with a later UNTIL."""
    for t in sorted(chain_tasks(data, "adverts"), key=lambda t: t.get("createdTime") or "", reverse=True):
        found = {}
        for site, url, since, until in ADVERT_RE.findall(str(t["fields"].get(TK["notes"]) or "")):
            found[url] = (site, url, parse_day(since) or created_day(t), parse_day(until))
        if found:
            return list(found.values())
    return []


def advert_text_up(page):
    """Does this page still offer the room? A page that says it was taken down does not, whatever else is on it."""
    return "Haverhill" in page and not ADVERT_GONE_RE.search(page)


def advert_up(url):
    """True when the advert page opens, still shows Haverhill and still offers the room. False when it is gone
    (404/410, the town no longer on the page, or the page says it is taken down: ADVERT_GONE_RE). None when the
    site would not say (blocked or down): never a guess."""
    try:
        req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0 (Macintosh) tenant-leads advert check"})
        with urllib.request.urlopen(req, timeout=20) as r:
            return advert_text_up(r.read().decode("utf-8", "replace"))
    except urllib.error.HTTPError as exc:
        return False if exc.code in (404, 410) else None
    except Exception:                              # noqa: BLE001 — unknown, shown as unknown
        return None


# ─── bonus ───────────────────────────────────────────────────────────
def bonus_due(data, lead):
    """The day the referred tenant's first rent landed, or None."""
    f = lead["fields"]
    if sel(f.get(L["stage"])) != "Became tenant" or not links(f.get(L["referredTenant"])):
        return None
    if sel(f.get(L["bonus"])) in ("On payment run", "Paid"):
        return None
    tenants = {t["id"]: t["fields"] for t in data["tenants"]}
    tenancies = {t["id"]: t["fields"] for t in data["tenancies"]}
    for tid in links(f.get(L["tenant"])):
        for ty in links((tenants.get(tid) or {}).get(TN["tenancies"])):
            d = parse_day((tenancies.get(ty) or {}).get(TY["firstPayment"]))
            if d:
                return d
    return None


# ─── replies ─────────────────────────────────────────────────────────
def new_text(body):
    """The words the person wrote, above the quoted email."""
    m = QUOTE_RE.search(body or "")
    return (body[:m.start()] if m else (body or "")).strip()[:600]


def is_auto_reply(headers, subject):
    h = {k.lower(): str(v or "").lower() for k, v in (headers or {}).items()}
    return (h.get("auto-submitted", "no") not in ("", "no") or "x-autoreply" in h or "x-autorespond" in h
            or ("list-unsubscribe" in h and "in-reply-to" not in h)
            or h.get("precedence") in ("auto_reply", "bulk", "junk") or bool(AUTO_SUBJECT_RE.search(subject or "")))


def classify_reply(subject, body, headers=None):
    """'stop' | 'check' | 'yes' | 'no' | None. 'check' = maybe an opt-out: shown for a person to decide."""
    if is_auto_reply(headers, subject):
        return None
    text = new_text(body)
    lines = [ln.strip() for ln in text.splitlines() if ln.strip()]
    while lines and GREETING_RE.match(lines[0]) and not STOP_LOOSE_RE.search(lines[0]):
        lines = lines[1:]                     # "Hi Roy," on its own line
    first = lines[0] if lines else ""
    # "Hi, please stop" / "Hello - STOP" / "Hi Roy stop emailing me": peel a greeting and up to two
    # words (a name) off the front, and test what is left.
    words = first.split()
    tries = [first]
    if words and re.match(r"^\W*(hi|hello|hey|dear|good\s+(morning|afternoon|evening))\b", first, re.I):
        tries += [" ".join(words[k:]) for k in (1, 2, 3) if len(words) > k]
    if any(STOP_LINE_RE.match(t) for t in tries):
        return "stop"
    if STOP_LOOSE_RE.search(text[:400]):
        return "check"
    if "still looking" in str(subject or "").lower():
        if YES_LINE_RE.match(first):
            return "yes"
        if NO_LINE_RE.match(first):
            return "no"
    return None


def replies_seen():
    """Message ids already acted on or read. A bad file is a failure of the replies step only."""
    try:
        with open(REPLIES_SEEN) as fh:
            d = json.load(fh)
    except FileNotFoundError:
        return set()
    except ValueError as exc:
        raise RuntimeError(f"the replies seen-file is unreadable ({exc}); fix or remove {REPLIES_SEEN}")
    return set(d.get("seen", []) if isinstance(d, dict) else d)


def save_replies_seen(ids):
    """Atomic: a half-written seen file would make every reply act again (python-scripts rule)."""
    os.makedirs(os.path.dirname(REPLIES_SEEN), exist_ok=True)
    tmp = REPLIES_SEEN + ".tmp"
    with open(tmp, "w") as fh:
        json.dump({"seen": sorted(ids)[-5000:]}, fh)
    os.replace(tmp, REPLIES_SEEN)


def list_replies():
    """Replies to the chain's emails (and any STOP) in info@ over the last 30 days, via the Gmail worker."""
    spec = importlib.util.spec_from_file_location("tl_tri", os.path.join(HERE, "inbound-triage.py"))
    tri = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(tri)
    try:
        msgs, truncated = tri.worker_list(q=REPLY_QUERY, account=SENDER, max_pages=12)
    except SystemExit as exc:          # the triage transport exits on any worker problem
        raise RuntimeError(f"could not read info@ replies: {getattr(tri, '_last_fail', {}) or exc}")
    # Gmail lists newest first, so a cut drops the oldest, which a daily run has already read. What
    # was read is still processed (the seen file makes that safe); the cut is reported, not fatal.
    return msgs, truncated


# ─── Roy's updates ───────────────────────────────────────────────────
def roy_lines(notes_text):
    """[(header, date, words)] Roy wrote on a task, oldest first. The header (minute + request id)
    is the line's own key: it is how a line is read ONCE."""
    out = []
    for header, d, words in ROY_LINE_RE.findall(str(notes_text or "")):
        try:
            out.append((header, datetime.strptime(d, "%d %b %Y").date(), words.strip()))
        except ValueError:
            continue
    return out


def list_roy_mail():
    """Roy's replies to his task emails, sent to info@ from his own Gmail (Kevin, 6 Oct 2026: that is how
    he works). Nothing wrote them onto his tasks after that day, so for eight weeks the chain took him
    for silent while his 3 Nov answer sat in info@ (found 1 Dec 2026)."""
    tri = module("tri")
    try:
        msgs, _ = tri.worker_list(q='newer_than:%dd from:%s subject:"a task is yours - TENANT"'
                                    % (ROY_MAIL_WINDOW_DAYS, module("ad").ROY_EMAIL), account=SENDER, max_pages=6)
    except SystemExit as exc:
        raise RuntimeError(f"could not read Roy's replies in info@: {getattr(tri, '_last_fail', {}) or exc}")
    return msgs


def roy_outcome(text):
    """One reading of Roy's words: a ROY_NEGATIVE / ROY_POSITIVE label, UNCLEAR, or None (nothing said)."""
    found, rest = set(), str(text or "").replace("\u2019", "'")      # "isn’t" as typed on a phone
    for label, rx in ROY_NEGATIVE:
        if rx.search(rest):
            found.add(label)
            rest = rx.sub(" ", rest)
    negated = bool(ROY_NEGATION.search(rest))
    for label, rx in ROY_POSITIVE:
        if rx.search(rest):
            found.add(UNCLEAR if negated else label)
            break
    if len(found) > 1:
        return UNCLEAR
    return next(iter(found), None)


def name_spans(text, lead, others):
    """Where Roy's text names this person: the full name (middle names allowed), or the first name
    alone when it is written with a capital, is not an everyday word, and is no part of anyone
    else's name on the same list (a first name can be someone else's surname)."""
    parts = norm_name(lead["fields"].get(L["name"])).split()
    if not parts:
        return []
    spans = []
    if len(parts) >= 2:
        # One middle name at most, and never a joining word: "John and Mary Smith" is not John Smith.
        full = re.compile(r"\b%s\W+(?:(?!(?:and|or|with|to)\b)[a-z]+\W+)?%s\b" % (re.escape(parts[0]), re.escape(parts[-1])), re.I)
        spans += [m.span() for m in full.finditer(text)]
    first = parts[0]
    elsewhere = {tok for o in others if o["id"] != lead["id"] for tok in norm_name(o["fields"].get(L["name"])).split()}
    if len(first) >= 3 and first not in COMMON_WORD_NAMES and first not in elsewhere:
        for m in re.finditer(r"\b%s\b" % re.escape(first), text, re.I):
            if m.group(0)[0].isupper() and not any(a <= m.start() < b for a, b in spans):
                spans.append(m.span())
    return sorted(spans)


def roy_says(words, lead, others):
    """What Roy's words say about one person on his list: a label, UNCLEAR, or None (not named).

    Each sentence that names them is read. When it names someone else too, only the words from
    this person's name up to the next person's name count ("John booked and Mary no answer"); when
    those say nothing, the whole sentence does ("Booked John and Mary for Tuesday"). Two different
    readings, or a mention with nothing readable, is UNCLEAR: nothing moves and a person reads it."""
    words = str(words or "").replace("\u2019", "'")
    segments = [x for x in re.split(r"\n+|;|(?<=[.!?])\s+|,\s+(?=[A-Z])|\s+but\s+", words) if x.strip()]
    named, readings = False, set()
    for seg in segments:
        mine = name_spans(seg, lead, others)
        if not mine:
            continue
        named = True
        theirs = sorted(a for o in others if o["id"] != lead["id"] for a, _ in name_spans(seg, o, others))
        if theirs:
            part = " ".join(seg[a:min((x for x in theirs if x >= b), default=len(seg))] for a, b in mine)
            reading = roy_outcome(part) or roy_outcome(seg)
        else:
            reading = roy_outcome(seg)
        readings.add(reading or UNCLEAR)
    if not named:
        return None
    return readings.pop() if len(readings) == 1 else UNCLEAR


def roy_state_file():
    """{"read": {line key: day read}, "unclear": {line key: {...}}}. A bad file is a failure of the
    roy step only, never a silent re-read of every line (that would undo hand corrections)."""
    try:
        with open(ROY_SEEN) as fh:
            d = json.load(fh)
    except FileNotFoundError:
        return {"read": {}, "unclear": {}}
    except ValueError as exc:
        raise RuntimeError(f"Roy's seen-file is unreadable ({exc}); fix or remove {ROY_SEEN}")
    return {"read": dict(d.get("read") or {}), "unclear": dict(d.get("unclear") or {})}


def save_roy_state(state):
    """Atomic, like the replies seen-file (python-scripts rule)."""
    os.makedirs(os.path.dirname(ROY_SEEN), exist_ok=True)
    tmp = ROY_SEEN + ".tmp"
    with open(tmp, "w") as fh:
        json.dump(state, fh, indent=1, sort_keys=True)
    os.replace(tmp, ROY_SEEN)


def approved_as_email(task):
    """False when the version Kevin approved was not an email: a card he questioned that came back as a
    recommendation to send nothing (28 Oct and 16 Nov 2026) is closed, not unsent."""
    kinds = SUBMITTED_RE.findall(str(task["fields"].get(TK["notes"]) or ""))
    return not kinds or kinds[-1] == "Correspondence"


# ─── Roy's daily enquiry list (Kevin, 20 Nov 2026) ───────────────────
def ordinal(n):
    n = int(n)
    return f"{n}{'th' if 11 <= n % 100 <= 13 else {1: 'st', 2: 'nd', 3: 'rd'}.get(n % 10, 'th')}"


def roy_list_people(leads):
    """Everyone still waiting: a list stage and never a past applicant. Newest record first."""
    on = [l for l in leads if sel(l["fields"].get(L["stage"])) in ROY_LIST_STAGES and not is_legacy(l)]
    return sorted(on, key=lambda l: l.get("createdTime") or "", reverse=True)


def roy_list_entry(i, lead, day):
    f = lead["fields"]
    ng = "not given"
    dob = parse_day(f.get(L["dob"]))
    age = f"yes ({age_on(dob, day)})" if dob and age_on(dob, day) >= 35 else f"no ({age_on(dob, day)})" if dob else ng
    uc = UC_WORDS.get(sel(f.get(L["uc"])), ng)
    ucday = f.get(L["ucDay"])
    try:
        ucday = f"the {ordinal(ucday)}" if ucday not in (None, "") and 1 <= int(ucday) <= 31 else ng
    except (TypeError, ValueError):
        ucday = ng
    came = ", ".join(x for x in (sel(f.get(L["heard"])), str(f.get(L["referredName"]) or "").strip()) if x) or ng
    rec = parse_day(lead.get("createdTime"))
    return "\n".join([
        f"{i}. {str(f.get(L['name']) or '').strip() or ng}",
        f"- 35 or over: {age}",
        f"- Universal Credit claim: {uc}",
        f"- Mobile: {str(f.get(L['phone']) or '').strip() or ng}",
        f"- Date of birth: {dob.strftime('%-d %B %Y') if dob else ng}",
        f"- Email: {str(f.get(L['email']) or '').strip() or ng}",
        f"- UC payment day: {ucday}",
        f"- Came from: {came}" + (f", recorded {fmt_day(rec)}" if rec else ""),
    ])


def roy_list(leads, seen, day):
    """(subject, body, new_ids, waiting_ids). `seen` is the seen file, or None on the first run, when
    nobody is called new. Never carries Notes or Screening Notes."""
    people = roy_list_people(leads)
    listed = set((seen or {}).get("listed") or [])
    first = seen is None
    new = [l for l in people if not first and l["id"] not in listed]
    waiting = [l for l in people if first or l["id"] in listed]
    subject = f"Room enquiries: {fmt_day(day)} ({len(new)} new, {len(waiting)} waiting)"
    parts = ["Hi Roy,", "Your daily list of room enquiries. Anything we were not told says not given."]
    if first:
        parts.append("This is the first daily list.")
    parts.append("NEW SINCE YESTERDAY'S LIST")
    parts.append("\n\n".join(roy_list_entry(i + 1, l, day) for i, l in enumerate(new))
                 if new else "Nobody new since yesterday's list.")
    parts.append("STILL WAITING")
    parts.append("\n\n".join(roy_list_entry(i + 1, l, day) for i, l in enumerate(waiting))
                 if waiting else "Nobody else is waiting.")
    parts.append("If someone has found somewhere, is not interested or has a viewing booked, reply to this "
                 "email and we will update the list.")
    parts.append("Agile Lets (sent automatically every morning)")
    return subject, "\n\n".join(parts) + "\n", [l["id"] for l in new], [l["id"] for l in waiting]


def roy_list_seen():
    """The seen file, or None when there is none yet (the first list). Unreadable RAISES: the step fails
    and nothing is sent, rather than calling every old name new."""
    try:
        with open(ROY_LIST_SEEN) as fh:
            d = json.load(fh)
    except FileNotFoundError:
        return None
    except ValueError as exc:
        raise RuntimeError(f"Roy's list seen-file is unreadable ({exc}); fix or remove {ROY_LIST_SEEN}")
    if not isinstance(d, dict):
        raise RuntimeError(f"Roy's list seen-file is not an object; fix or remove {ROY_LIST_SEEN}")
    return d


def save_roy_list_seen(state):
    os.makedirs(os.path.dirname(ROY_LIST_SEEN), exist_ok=True)
    tmp = ROY_LIST_SEEN + ".tmp"
    with open(tmp, "w") as fh:
        json.dump(state, fh, indent=1, sort_keys=True)
    os.replace(tmp, ROY_LIST_SEEN)


# ─── the monitor ─────────────────────────────────────────────────────
def monitor(data, day, opens, run_notes):
    """Each step, the last time it happened, and what did NOT happen that should have.

    A trust surface that lists only successes cannot show a missing step, so every line
    carries its own absence rule (feedback: trust surfaces report absence).
    """
    towns = by_town(opens)
    # The emails that name rooms (mail-out, past applicants, referral) and the adverts only go for a
    # room vacant and ready today, so their absence is only a gap in a town that has one.
    ready = ready_by_town(towns)
    free = ready_rooms(opens)
    steps = []

    def step(key, label, last, state, note):
        steps.append({"key": key, "label": label, "last": last.isoformat() if last else None,
                      "state": state, "note": note})

    step("openings", "Openings found", day if opens else None, "ok" if opens else "idle",
         (f"{sum(o['rooms'] for o in free)} room(s) free to tell people about"
          + (": " + "; ".join(o["label"] for o in free) if free else "")
          + (f". Not counted in any email: " + "; ".join(f"{o['label']} ({o['why']})" for o in opens if not o.get("ready"))
             if len(free) < len(opens) else "")) if opens
         else "No void, notice or adopted room move right now.")

    live = bool(data.get("linkLive"))
    step("link", "Form link opens the form", day if live else None,
         "ok" if live else "fail" if opens else "warn",
         f"{SHORT_BASE} and its channel links open the sign-up form." if live else
         f"{SHORT_BASE} does not open the sign-up form, so no email or advert is going out"
         + (" while rooms need tenants." if opens else "."))

    unpriced = [t for t in (ready or {t: [] for t in HOME_TOWNS}) if not room_rent(t, day)]
    step("rent", "Exact rent in every email and advert", day if not unpriced else None, "fail" if unpriced else "ok",
         (f"No exact rent on file for {', '.join(unpriced)}, so nothing written goes out there (the law asks for one "
          "figure): set ROOM_RENTS and RENT_VALID_TO from the new housing rates." if unpriced else
          "; ".join(f"{t} £{room_rent(t, day)} a month" for t in (ready or HOME_TOWNS)) + f", to {fmt_day(RENT_VALID_TO)}"))

    # Adverts (Kevin, 30 Sep 2026: we post them, not Roy): each recorded advert's page still shows the room.
    ads, checks = adverts_live(data), data.get("advertChecks") or {}
    ended = [f"{site} ({url}, ended {fmt_day(until)})" for site, url, _, until in ads
             if until and until < day and checks.get(url) is not False]
    down = [f"{site} ({url})" for site, url, _, _ in ads if checks.get(url) is False] + ended
    soon = [f"{site} by {fmt_day(until)}" for site, url, _, until in ads
            if until and day <= until <= day + timedelta(days=ADVERT_RENEW_DAYS) and checks.get(url) is not False]
    unsure = [site for site, url, _, until in ads if checks.get(url) is None and not (until and until < day)]
    up = [a for a in ads if checks.get(a[1]) is not False and not (a[3] and a[3] < day)]
    if not ads:
        step("adverts", "Adverts live", None, "fail" if free else "idle",
             "No advert recorded as live" + (" while rooms need tenants: post them (copy: tenant-leads.py adverts)" if free else "."))
    else:
        since = max(d for _, _, d, _ in ads)
        step("adverts", "Adverts live", since, "fail" if free and not up else "warn" if down or soon or unsure else "ok",
             "; ".join((["No advert is live while rooms need tenants"] if free and not up else [])
                       + (["Gone: " + ", ".join(down)] if down else []) + (["Renew free: " + ", ".join(soon)] if soon else [])
                       + (["Could not check: " + ", ".join(unsure)] if unsure else []))
             or f"Live since {fmt_day(since)}: " + ", ".join(site for site, _, _, _ in ads))

    for kind, label, every in (("mailout", "Referrer mail-out", MAILOUT_EVERY_DAYS),
                               ("referral", "Tenant referral email", REFERRAL_EVERY_DAYS)):
        tasks = chain_tasks(data, kind)
        last = max((created_day(t) for t in tasks), default=None)
        bad, warn, info = [], [], []
        watch = [(t, every) for t in ready]
        if kind == "mailout":
            # The home towns get the "register now" mail-out every 28 days whatever the room count
            # (HOME_TOWNS, mailout_cards). Watching only towns with a ready room left nothing watched on a
            # day with none, so a stopped mail-out read as fine (review of PR 951, 16 Nov 2026).
            watch += [(t, MAILOUT_QUIET_EVERY_DAYS) for t in HOME_TOWNS if t not in ready]
        for town, town_every in watch:
            if kind == "mailout":
                # The chain's own clock: is some referrer near this town on a card, or emailed lately?
                # Told = an email actually went (Last Emailed) or a card is waiting / being sent. A card
                # closed without sending (rejected, or tidied away) is NOT telling anyone.
                near = referrers_near(data, town)
                pending = referrers_busy(data, day, pending_only=True)
                told = [r for r in near if r["id"] in pending or ((lambda d: d and (day - d).days <= town_every + 2)
                                                                  (parse_day(r["fields"].get(R["lastEmailed"]))))]
                if near and not told:
                    bad.append(f"{town}: no referrer near it emailed in {town_every + 2} days")
                continue
            nothing_to_send = False
            if kind == "referral":
                # Roy's say (Kevin, 30 Sep 2026): a list he has not answered is an absence; when he has
                # said to leave everyone alone there is nothing to send, and that is not a gap.
                g = referral_gate(data, town, day)
                quiet = [c for c in g["open"] if (day - (created_day(c) or day)).days > 3
                         and not roy_lines(c["fields"].get(TK["notes"]))]
                if quiet:
                    warn.append(f"{town}: Roy has not said which tenants to email (asked {fmt_day(created_day(quiet[0]))})")
                says = [sel(t["fields"].get(TN["referralAsk"])) for t in g["candidates"]]
                info.append(f"{town}: Roy says ask {says.count(ASK_YES)}, leave {says.count(ASK_NO)} alone, "
                            f"{len(g['unanswered'])} not answered")
                nothing_to_send = bool(g["open"]) or (not says.count(ASK_YES) and not g["unanswered"])
            newest = max((created_day(t) for t in chain_tasks(data, kind, town)), default=None)
            if (not newest or (day - newest).days > town_every + 2) and not nothing_to_send:
                (warn if kind == "referral" else bad).append(f"{town}: none in {town_every + 2} days")
        waiting = [t for t in tasks if is_open(t) and (day - created_day(t)).days > 3]
        if waiting:
            warn.append(f"{len(waiting)} open more than 3 days")
        if kind == "mailout":
            closed = [t for t in tasks if not is_open(t) and (day - created_day(t)).days <= every
                      and not SENT_RE.search(str(t["fields"].get(TK["notes"]) or ""))]
            if closed:
                warn.append(f"{len(closed)} closed without sending in the last {every} days")
        state = "fail" if bad else "warn" if warn else ("ok" if last else "idle")
        step(kind, label, last, state, "; ".join(bad + warn + info) or (f"last {fmt_day(last)}" if last else "none yet"))

    pm = chain_tasks(data, "pastmail")
    sent_pm = {i for t in pm if SENT_RE.search(str(t["fields"].get(TK["notes"]) or "")) for i in chain_ids(t)}
    left = sum(len(pastmail_pool(data, town, day)) for town in ready)
    slow = [t for t in pm if is_open(t) and (day - created_day(t)).days > 3]
    step("pastmail", "Past applicants emailed", max((created_day(t) for t in pm), default=None),
         "warn" if slow else "ok" if pm else "idle",
         (f"{len(slow)} card(s) waiting more than 3 days; " if slow else "")
         + f"{len(sent_pm)} emailed so far, {left} still to email, one card a week while rooms are open")

    unsent, partial = [], []
    for kind in EMAIL_KINDS:
        for t in chain_tasks(data, kind):
            f = t["fields"]
            notes = str(f.get(TK["notes"]) or "")
            approved_at = parse_day(f.get(TK["approvedAt"]))
            if sel(f.get(TK["outcome"])) in APPROVED and approved_at and (day - approved_at).days >= 1 \
                    and not SENT_RE.search(notes) and approved_as_email(t):
                (partial if PARTIAL_RE.search(notes) else unsent).append(str(f.get(TK["name"]) or t["id"]))
    sends = sent_days(data["tasks"])
    unsure = [str(t["fields"].get(TK["name"]) or t["id"]) for kind in EMAIL_KINDS for t in chain_tasks(data, kind)
              if "UNCERTAIN" in str(t["fields"].get(TK["notes"]) or "") and (day - created_day(t)).days <= 14]
    step("sent", "Approved emails actually sent", max(sends, default=None),
         "fail" if unsent or partial else "warn" if unsure else ("ok" if sends else "idle"),
         "; ".join((["Approved but not sent after a day: " + ", ".join(unsent)] if unsent else [])
                   + (["Stopped part way: " + ", ".join(partial)] if partial else [])
                   + (["Some addresses may not have received it: " + ", ".join(unsure)] if unsure else []))
         or "Every approved card has a SENT stamp.")

    real = [l for l in data["leads"] if not is_legacy(l)]
    newest = max((created_day(l) for l in real), default=None)
    recent = [l for l in real if (day - created_day(l)).days <= 14]
    first_mail = min(sent_days(chain_tasks(data, "mailout")), default=None)
    asking = (day - first_mail).days if first_mail else None
    if recent:
        state, note = "ok", f"{len(recent)} in the last 14 days"
    elif free and asking is not None and asking > 30 and not (newest and (day - newest).days <= 30):
        state, note = "fail", f"rooms open and no sign-up in 30 days, {asking} days after the first mail-out"
    elif free and asking is not None and asking > 14:
        state, note = "warn", "rooms open and no sign-up in 14 days"
    else:
        state, note = "idle", "No sign-ups yet" + (f"; the first mail-out went {fmt_day(first_mail)}" if first_mail else "")
    step("leads", "New sign-ups", newest, state, note)

    blank = [l for l in real if not sel(l["fields"].get(L["stage"])) and (day - created_day(l)).days >= 2]
    no_dob = [l for l in real if sel(l["fields"].get(L["stage"])) == "New"]
    step("screening", "Sign-ups screened", day, "fail" if blank else "warn" if no_dob else "ok",
         (f"{len(blank)} sign-up(s) with no stage after 2 days: the screen step is not running" if blank else
          f"{len(no_dob)} sign-up(s) gave no date of birth: ask at the first call" if no_dob else
          "Every sign-up has a stage."))

    roy = chain_tasks(data, "viewings")
    unhanded = [l for l in real if sel(l["fields"].get(L["stage"])) == "Qualified"
                and lead_towns(lead_areas(l)) & set(towns)]
    with_roy = [l for l in real if sel(l["fields"].get(L["stage"])) == "With Roy"]
    open_roy = {t["id"] for t in roy if is_open(t)}
    past_with_roy = [l for l in data["leads"] if is_legacy(l) and sel(l["fields"].get(L["stage"])) == "Past applicant"
                     and set(links(l["fields"].get(L["royTask"]))) & open_roy]
    step("viewings", "Viewings list to Roy", max((created_day(t) for t in roy), default=None),
         "fail" if unhanded else "ok" if roy else "idle",
         (f"{len(unhanded)} qualified people for an open town not yet with Roy" if unhanded else
          f"Roy has {len(with_roy)} sign-up(s) and {len(past_with_roy)} past applicant(s) to call"))

    # Roy's replies: an unreadable line, and a list he has said nothing on for a week, are absences.
    unclear = [v for v in ((data.get("royState") or {}).get("unclear") or {}).values()
               if (day - (parse_day(v.get("first")) or day)).days < ROY_UNCLEAR_SHOW_DAYS]
    lists = roy + chain_tasks(data, "refcheck")
    said = [when for t in lists for _, when, _ in roy_lines(t["fields"].get(TK["notes"]))]
    quiet = [t for t in lists if is_open(t) and (day - (created_day(t) or day)).days > 7
             and not roy_lines(t["fields"].get(TK["notes"]))]
    booked = [l for l in data["leads"] if sel(l["fields"].get(L["stage"])) == BOOKED]
    msgs = []
    if unclear:
        msgs.append(f"{len(unclear)} reply(ies) from Roy moved nobody (on "
                    f"{', '.join(sorted({v.get('task', '?') for v in unclear}))}): read them on the task")
    if quiet:
        msgs.append(f"no word from Roy on {len(quiet)} list(s) older than 7 days")
    step("roy", "Roy's updates read", max(said, default=None), "warn" if msgs else "ok" if said else "idle",
         "; ".join(msgs) if msgs else (f"{len(booked)} viewing(s) booked" if said else "No reply from Roy on a list yet."))

    # Rooms: marketing never waits for them (Kevin's model), but nobody new moves in until each house
    # is legal for the people it will hold. Amber while anything is open; red once someone has been
    # securing a room for 14 days in a town whose houses still have a blocker.
    rb = room_blockers(data, opens)
    blocked = [r for r in rb.values() if r["blockers"]]
    securing = [l for l in data["leads"] if sel(l["fields"].get(L["stage"])) == SECURING]
    stuck = [l for l in securing if (day - (heard_day(l) or day)).days >= 14
             and any(r["town"] in (lead_towns(lead_areas(l)) or {r["town"]}) for r in blocked)]
    renew = [f"{r['property']}: {'; '.join(r['renewals'])}" for r in rb.values() if r["renewals"]]
    note = ("Before anyone new moves in: " + "; ".join(f"{r['property']}: {', '.join(r['blockers'] + r['works'])}"
                                                       for r in blocked)
            if blocked else "Every house with an open room holds what it needs." if rb else "No open room to check.")
    rtasks = chain_tasks(data, "rooms")
    # A house whose last AI task Kevin rejected because someone else has it (30 Sep 2026: "Roy is
    # dealing with this directly") is owned, by that person: named here, never "nobody".
    elsewhere = {}
    for pid, r in rb.items():
        mine = [t for t in rtasks if pid in chain_ids(t)]
        newest = max(mine, key=lambda t: t.get("createdTime") or "", default=None)
        if r["blockers"] and newest and not is_open(newest) and given_away(newest):
            elsewhere[r["property"]] = given_away(newest).rstrip(".")
    unowned = [r["property"] for pid, r in rb.items() if r["blockers"] and r["property"] not in elsewhere
               and not any(is_open(t) and pid in chain_ids(t) for t in rtasks)]
    if unowned:
        note = f"Nobody is working on {', '.join(unowned)}. " + note
    elif blocked:
        ai = [r["property"] for r in blocked if r["property"] not in elsewhere]
        if ai:
            note += f". AI Compliance holds a task for {', '.join(ai)}"
        if elsewhere:
            note += ". Not the AI's: " + "; ".join(f"{h} (Kevin: {why})" for h, why in elsewhere.items())
    if stuck:
        note = f"{len(stuck)} securing a room for 14+ days while its house is not legal to move into. " + note
    if renew:
        note += ". Renewing soon: " + "; ".join(renew)
    step("rooms", "Rooms legal to move into", day if rb else None,
         "fail" if stuck or unowned else "warn" if blocked else ("ok" if rb else "idle"), note)

    tasks_by, cards_by = by_lead(data, "movein"), by_lead(data, "docs")
    no_task = [l for l in securing if l["id"] not in tasks_by]
    no_card = [l for l in securing if l["id"] not in cards_by and can_email(data, l)]
    slow = [l for l in securing if (day - (heard_day(l) or day)).days > SECURING_WARN_DAYS]
    back = [l for l in securing if DOCS_REPLIED in str(l["fields"].get(L["notes"]) or "")]
    mi = chain_tasks(data, "movein")
    unmatched_docs = [d for d in data.get("docs") or [] if sel(d["fields"].get(D["status"])) == "No match"]
    step("movein", "Move-ins", max((created_day(t) for t in mi), default=None),
         "fail" if no_task or (no_card and bool(data.get("linkLive"))) else "warn" if slow or unmatched_docs
         else "ok" if securing else "idle",
         "; ".join(([f"{len(no_task)} securing a room with no move-in task for Roy"] if no_task else [])
                   + ([f"{len(no_card)} securing a room with no documents email raised"] if no_card else [])
                   + ([f"{len(unmatched_docs)} document form(s) matched nobody: see Tenant Documents"]
                      if unmatched_docs else [])
                   + [f"{len(securing)} securing a room: documents back from {len(back)}"
                      + (f"; {len(slow)} waiting over {SECURING_WARN_DAYS} days" if slow else "") if securing
                      else "Nobody is securing a room yet."]))

    kw = chain_tasks(data, "keepwarm")
    due = keepwarm_leads(data, day)
    last_kw = max((created_day(t) for t in kw), default=None)
    step("keepwarm", "Keep-warm check-in", last_kw,
         "warn" if due and (not last_kw or (day - last_kw).days > KEEPWARM_EVERY_DAYS + 3) else "ok" if last_kw else "idle",
         f"{len(due)} people due a check-in" if due else "Nobody due a check-in.")

    flagged = checks_waiting(data)
    step("optouts", "Possible opt-outs to check", None, "warn" if flagged else "ok",
         ("Replies that may ask us to stop, held off every email list until someone decides: "
          + "; ".join(f'{email_of(f.get(O["email"]))} said "{str(f.get(O["how"]) or "")[:80]}"' for f in flagged)
          + ". In the Email Opt-outs table, set Decision to Opted out or Not an opt-out.") if flagged else "None waiting.")

    try:
        rl = roy_list_seen()
        last = parse_day((rl or {}).get("lastSent"))
        rl_note = (f"{rl.get('lastNew', 0)} new, {rl.get('lastWaiting', 0)} waiting" if last else
                   "Not sent yet.")
        step("roy-list", "Roy's daily enquiry list", last,
             "ok" if last == day else "warn" if last else "idle", rl_note)
    except RuntimeError as exc:
        step("roy-list", "Roy's daily enquiry list", None, "fail", str(exc)[:300])

    owed = [l for l in data["leads"] if bonus_due(data, l)]
    step("bonus", "£50 referral bonuses", None, "warn" if owed else "ok",
         f"{len(owed)} bonus(es) earned but not on the Payment Run" if owed else "None earned and unlisted.")

    stages, sources = {}, {}
    for l in data["leads"]:
        f = l["fields"]
        s = sel(f.get(L["stage"])) or "(blank)"
        stages[s] = stages.get(s, 0) + 1
        if not is_legacy(l):
            h = sel(f.get(L["heard"])) or "Not given"
            sources[h] = sources.get(h, 0) + 1
    worst = "fail" if any(s["state"] == "fail" for s in steps) else "warn" if any(s["state"] == "warn" for s in steps) else "ok"
    mon = {"asAt": day.isoformat(), "worst": worst, "steps": steps, "openings": opens,
            "stages": stages, "sources": sources, "funnel": funnel(data, day), "roomsLine": blockers_line(rb),
            "referrers": sum(1 for r in data["refs"]
                             if sel(r["fields"].get(R["status"])) == "Active" and r["fields"].get(R["email"])),
            "optOuts": len(suppressed(data)), "run": run_notes}
    mon["briefLine"] = brief_line(mon)
    return mon


def brief_line(mon):
    """The one line for Kevin's 09:00 brief (Kevin, 25 Sep 2026: "One line daily"): is it working, the
    results, and what stops anyone moving in. The brief adds the colour and the staleness check."""
    fails = [x for x in mon["steps"] if x["state"] == "fail"]
    warns = [x for x in mon["steps"] if x["state"] == "warn"]
    head = (f"NOT WORKING: {fails[0]['label']}: {fails[0]['note'][:160].rstrip('.')}" if fails
            else f"working, {len(warns)} to watch ({', '.join(x['label'] for x in warns)})" if warns else "working")
    fn = mon.get("funnel") or {}
    nums = (f"Last {fn.get('days', FUNNEL_DAYS)} days: {fn.get('told', 0)} referrers told, {fn.get('signedUp', 0)} signed up. "
            f"Now: {fn.get('qualified', 0)} qualified, {fn.get('viewings', 0)} viewing(s) booked, "
            f"{fn.get('securing', 0)} securing a room, {fn.get('movedIn', 0)} moved in so far")
    rooms = mon.get("roomsLine") or ""
    return f"{head}. {nums}." + (f" Before anyone moves in: {rooms}." if rooms else "")


def payload_json(mon, limit=95000):
    """The monitor as JSON that always parses: shed the long parts rather than cut mid-string."""
    text = json.dumps(mon)
    for drop in ("run", "openings"):
        if len(text) <= limit:
            break
        mon = dict(mon, **{drop: [f"{len(mon.get(drop) or [])} entries dropped to fit"]})
        text = json.dumps(mon)
    return text if len(text) <= limit else json.dumps({"asAt": mon["asAt"], "worst": mon["worst"], "steps": mon["steps"][:16],
                                                       "briefLine": mon.get("briefLine", "")})


# ─── writing ─────────────────────────────────────────────────────────
_MODS = {}


def module(key):
    """agent-dispatch.py (submit, handover, Roy's address, the Compliance id) and inbound-triage.py
    (the Gmail transport, for Roy's replies), each loaded
    once and called IN PROCESS, so there is no command line to get wrong."""
    files = {"ad": "agent-dispatch.py", "tri": "inbound-triage.py", "se": "send-email.py"}
    if key not in _MODS:
        spec = importlib.util.spec_from_file_location("tl_" + key, os.path.join(HERE, files[key]))
        m = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(m)
        _MODS[key] = m
    return _MODS[key]


def call_in_process(fn, *a, **k):
    """Run another script's command in this process. Returns its last JSON line; raises on refusal."""
    buf = io.StringIO()
    try:
        with contextlib.redirect_stdout(buf):
            rc = fn(*a, **k)
    except SystemExit as exc:
        if exc.code not in (0, None):
            raise RuntimeError(f"{exc.code if not isinstance(exc.code, int) else 'exit ' + str(exc.code)} "
                               f"{buf.getvalue()[-300:]}".strip())
        rc = 0
    out = buf.getvalue()
    if isinstance(rc, int) and rc != 0:
        raise RuntimeError(f"exit {rc}: {out[-300:]}")
    lines = [ln for ln in out.splitlines() if ln.strip().startswith("{")]
    return json.loads(lines[-1]) if lines else {}


class Writer:
    """Every write the chain makes, in one place, so --dry-run is honest."""

    def __init__(self, dry_run):
        self.dry = dry_run
        self.plan = []

    def note(self, what):
        self.plan.append(what)

    def patch(self, table, rows, what):
        merged = {}
        for r in rows:            # one row per record: a lead reached twice in a run is written once
            merged.setdefault(r["id"], {}).update(r["fields"])
        rows = [{"id": i, "fields": f} for i, f in merged.items()]
        if not rows:
            return
        self.note(f"update {len(rows)} {what}")
        if self.dry:
            return
        for i in range(0, len(rows), 10):
            api("PATCH", table, {"records": rows[i:i + 10], "typecast": True})
            time.sleep(0.25)

    def patch_leads(self, rows):
        self.patch(T_LEADS, rows, "lead(s)")

    def opt_out(self, email, who, how, day, decision="Opted out"):
        self.note(f"{decision.lower()}: {who.lower()} {email.split('@')[-1]}")
        if self.dry:
            return None
        out = api("POST", T_OPTOUTS, {"records": [{"fields": {O["email"]: email, O["date"]: day.isoformat(),
                                                                   O["who"]: who, O["how"]: how, O["decision"]: decision}}],
                                          "typecast": True})
        return ((out.get("records") or [{}])[0]).get("id")

    def set_decision(self, email, decision, data):
        rows = [o for o in data.get("optouts", []) if email_of(o["fields"].get(O["email"])) == email and o.get("id")]
        self.note(f"{decision.lower()}: {email.split('@')[-1]} (was Check needed)")
        if self.dry:
            return
        if rows:
            api("PATCH", T_OPTOUTS, {"records": [{"id": o["id"], "fields": {O["decision"]: decision}} for o in rows]})
        else:     # the Check needed row has no id we know: record the decision as a row of its own
            api("POST", T_OPTOUTS, {"records": [{"fields": {O["email"]: email, O["date"]: today_london().isoformat(),
                                                             O["who"]: "Other", O["decision"]: decision,
                                                             O["how"]: "A clear STOP after an unclear reply"}}],
                                    "typecast": True})

    def create_task(self, name, description, notes=""):
        ad = None if self.dry else module("ad")
        fields = {TK["name"]: name, TK["status"]: "Today", TK["due"]: today_london().isoformat(),
                  TK["team"]: [ad.PROPERTY_REC_ID if ad else "recPROPERTYADMIN"], TK["desc"]: description}
        if notes:
            fields[TK["notes"]] = notes
        self.note(f"create task: {name}")
        if self.dry:
            return "recDRYRUN"
        # A DIRECT create, not create-agent-task.py. That gate is built for inbox tasks and did two
        # wrong things to the chain's own: its word pass folded a mail-out into the inbox task a
        # referrer's reply raised, and its track-record step (first live run, 25 Sep 2026) read the
        # Airtable base id inside the form link as a reference, pulling 72,000 characters of
        # unrelated history, a private legal email among them, into the Notes of two tasks bound
        # for Roy. The handover's tier-1 gate refused them, which is the only reason nothing
        # reached him. The chain dedupes its own tasks by lane and interval (due_again), and each
        # email card carries its own TRACK RECORD, so neither step is needed here.
        out = api("POST", T_TASKS, {"records": [{"fields": fields}]})
        tid = ((out.get("records") or [{}])[0]).get("id")
        if not tid:
            raise RuntimeError(f"the task '{name}' was not created: {str(out)[:200]}")
        return tid

    def raise_card(self, card):
        tid = self.create_task(card["name"], card["description"],
                               f"TENANT CHAIN IDS: {','.join(card.get('ids') or [])}")
        self.note(f"submit card {card['kind']} {card['town']} as Correspondence")
        if self.dry:
            return tid
        ad = module("ad")
        with tempfile.NamedTemporaryFile("w", suffix=".txt", delete=False) as fh:
            fh.write(card["output"])
            path = fh.name
        try:
            call_in_process(ad.cmd_submit, argparse.Namespace(
                task=tid, agent=ad.PROPERTY_REC_ID, type="Correspondence", output_file=path,
                plain_task=card["plainTask"], plain_approve=card["plainApprove"], tier1=False,
                siblings=None, coverage=None, receipt=None, attach=None))
        except RuntimeError as exc:
            # A refused card must not sit at Today under an agent: it would block the next
            # mail-out (due_again) and be handed to Compliance as work.
            api("PATCH", T_TASKS, {"records": [{"id": tid, "fields": {TK["status"]: "Cancelled", TK["notes"]:
                f"TENANT CHAIN IDS: \n\n{REFUSED_MARK}: the submit gate refused this card: {str(exc)[:500]}"}}]})
            raise
        finally:
            os.unlink(path)
        return tid

    def to_roy(self, task):
        tid = self.create_task(task["name"], task["description"], task.get("notes", ""))
        self.note(f"hand {task['kind']} {task['town']} to Roy")
        if not self.dry:
            ad = module("ad")
            out = call_in_process(ad.cmd_handover, argparse.Namespace(
                task=tid, to=ad.ROY_EMAIL,
                reason=task.get("reason") or "standing handover: tenant-finding adverts, viewings and move-in checks (Kevin, 25 Sep 2026)"))
            if out.get("NOT EMAILED"):
                raise RuntimeError(f"{task['name']} is Roy's but was NOT emailed to him: {out}")
        return tid

    def roy_texted(self):
        return roy_texted_file()

    def text_roy(self, lead, body, task_id, day):
        """One text to Roy about one applicant. Returns 'sent', 'off' (switch or number missing) or raises.
        The ledger says 'intent' before the send, so a crash mid-send never texts him twice."""
        number = ""
        try:
            with open(ROY_MOBILE_FILE) as fh:
                number = uk_mobile(fh.read().strip())
        except FileNotFoundError:
            pass
        if not number or not os.path.exists(TEXT_SWITCH):
            self.note(f"NOT texted Roy about {first_name(lead)}: " + ("his mobile is not on file" if not number
                                                                        else "text sending is switched off"))
            return "off"
        self.note(f"text Roy about {first_name(lead)}")
        if self.dry:
            return "dry"
        state = roy_texted_file()
        state[lead["id"]] = {"ts": datetime.now(timezone.utc).isoformat(), "event": "intent"}
        save_roy_texted(state)
        se = module("se")
        try:
            sent = se.worker_call(se.SEND_URL, {"to": f"{number.lstrip('+')}@sms.clicksend.com", "from": SENDER,
                                                "subject": "Agile Lets", "text": body})
        except SystemExit as exc:
            state[lead["id"]]["event"] = "failed" if se.NOT_SENT_RE.search(str(exc)) else "uncertain"
            save_roy_texted(state)
            raise RuntimeError(f"text to Roy about {first_name(lead)} {state[lead['id']]['event']}: {str(exc)[:200]}")
        state[lead["id"]].update(event="sent", messageId=str((sent or {}).get("id") or ""))
        save_roy_texted(state)
        if task_id:
            live = api("GET", f"{T_TASKS}/{task_id}", params={"returnFieldsByFieldId": "true"}).get("fields") or {}
            line = (f"[{datetime.now().strftime('%d %b %Y %H:%M')} — tenant-leads] TEXTED Roy about "
                    f"{first_name(lead)} on his mobile ending {number[-3:]}, as well as this email")
            api("PATCH", f"{T_TASKS}/{task_id}", {"fields": {TK["notes"]: (str(live.get(TK["notes"]) or "").rstrip()
                                                                          + "\n\n" + line).strip()[-90000:]}})
        return "sent"

    def seen_replies(self):
        return replies_seen()

    def mark_replies_seen(self, ids):
        if not self.dry:
            save_replies_seen(ids)

    def roy_state(self):
        return roy_state_file()

    def roy_list_seen(self):
        return roy_list_seen()

    def create_lead(self, fields):
        self.note(f"create lead ({EMAIL_ENQUIRY})")
        if self.dry:
            return "recDRYRUN"
        out = api("POST", T_LEADS, {"records": [{"fields": fields}], "typecast": True,
                                    "returnFieldsByFieldId": True})
        rid = ((out.get("records") or [{}])[0]).get("id")
        if not rid:
            raise RuntimeError(f"the lead was not created: {str(out)[:200]}")
        return rid

    def update_lead(self, rid, fields, notes_seen):
        """Fill-blanks update, keyed by field id on both sides. A Notes value that reads blank by id
        while the listing showed text is a STOP (28 Sep 2026: a PATCH wiped three Descriptions)."""
        self.note(f"update lead {rid}")
        if self.dry:
            return
        cur = api("GET", f"{T_LEADS}/{rid}", params={"returnFieldsByFieldId": "true"})
        if not isinstance(cur, dict) or not isinstance(cur.get("fields"), dict):
            # An error reply is not a lead with blank Notes (CLAUDE.md, 4 Nov 2026): never PATCH on it.
            raise RuntimeError(f"STOP: {rid} read-back returned no fields: {str(cur)[:200]}; nothing written")
        now_notes = str(cur["fields"].get(L["notes"]) or "")
        if notes_seen.strip() and not now_notes.strip():
            raise RuntimeError(f"STOP: {rid} Notes read blank by id but the listing showed text; nothing written")
        if now_notes.strip() != notes_seen.strip():
            raise RuntimeError(f"STOP: {rid} Notes changed since the read; rerun")
        api("PATCH", T_LEADS, {"records": [{"id": rid, "fields": fields}], "typecast": True})

    def save_roy_list_seen(self, state):
        if not self.dry:
            save_roy_list_seen(state)

    def roy_list(self, key, subject, body):
        """Roy's daily enquiry list, through send-email.py roy-list (it can only mail Roy)."""
        self.note(f"email Roy: {subject}")
        if self.dry:
            self.plan.append(body)
            return
        import subprocess
        p = subprocess.run([sys.executable, os.path.join(HERE, "send-email.py"), "roy-list", "--key", key,
                            "--subject", subject], input=body, capture_output=True, text=True, timeout=180)
        if p.returncode != 0:
            raise RuntimeError("Roy's list not sent: " + (p.stderr.strip() or p.stdout.strip())[:300])

    def save_roy_state(self, state):
        if not self.dry:
            save_roy_state(state)

    def bonus_row(self, lead, referrer_name, new_tenant, first_rent, day):
        # Run Date is left alone: it is the Friday scan's own proof of life, and a
        # bonus row stamped on a weekday would make a dead scan read as current.
        self.note(f"£{BONUS_AMOUNT} bonus on the Payment Run")
        if self.dry:
            return
        key = f"referral-bonus:{lead['id']}"
        have = api("GET", T_INVOICES, params={"filterByFormula": f"{{Gmail Message ID}}='{key}'", "pageSize": 1})
        if have.get("records"):
            return
        api("POST", T_INVOICES, {"records": [{"fields": {
            INV["payee"]: referrer_name, INV["amount"]: float(BONUS_AMOUNT), INV["status"]: "Unpaid",
            INV["description"]: f"Tenant referral bonus: {new_tenant} moved in, first rent {fmt_day(first_rent)}",
            INV["msgId"]: key, INV["emailDate"]: day.isoformat(),
            INV["due"]: day.isoformat(), INV["source"]: "Tenant referral",
            INV["notes"]: "Raised by the tenant-finding chain (scripts/tenant-leads.py). Kevin pays; nothing is automated."}}],
            "typecast": True})

    def status_row(self, mon, detail, failed):
        self.note("write the tenant-chain status row")
        now = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")
        fields = {ES["key"]: STATUS_KEY, ES["kind"]: "report", ES["label"]: "Tenant-finding chain",
                  ES["schedule"]: "Daily 08:10", ES["status"]: "Failed" if failed else "Worked",
                  ES["lastRun"]: now, ES["detail"]: detail[:9000], ES["payload"]: payload_json(mon),
                  ES["updated"]: now}
        if not failed:
            fields[ES["lastWorked"]] = now
        if self.dry:
            return
        have = api("GET", T_ESTATE, params={"filterByFormula": f"{{Key}}='{STATUS_KEY}'", "pageSize": 1})
        recs = have.get("records") or []
        if recs:
            api("PATCH", T_ESTATE, {"records": [{"id": recs[0]["id"], "fields": fields}], "typecast": True})
        else:
            api("POST", T_ESTATE, {"records": [{"fields": fields}], "typecast": True})


# ─── the daily run ───────────────────────────────────────────────────
STEPS = ("replies", "roy", "screen", "mail-out", "past-mail", "referral", "viewings", "move-in", "docs-in", "rooms",
         "keep-warm", "settle", "convert", "bonus", "archive", "roy-list")


def run(data, day, w, only=None, replies=None, roy_inbox=None):
    """Run every step (or only one). One failing step is recorded and the rest still run.

    `replies` is a callable returning Gmail messages (list_replies on a real run); `roy_inbox` the same
    for Roy's replies (list_roy_mail on a real run, nothing when only `replies` is given, as tests do)."""
    roy_inbox = roy_inbox or (list_roy_mail if replies is None else list)
    notes, failures = [], []

    def guard(label, fn):
        try:
            r = fn()
            if r:
                notes.append(f"{label}: {r}")
        except Exception as exc:                       # noqa: BLE001 — recorded, reported, exit non-zero
            failures.append(f"{label}: {str(exc)[:300]}")

    scope_ok = True
    try:
        opens = openings(data, day)
        ours = let_towns(data)
    except Exception as exc:                           # noqa: BLE001 — recorded; the rest still runs
        # The scope control failed: record it so the status row carries the reason today,
        # and still run the steps that do not depend on openings (replies, screening, bonus).
        failures.append(f"openings: {str(exc)[:300]}")
        opens, ours, scope_ok = [], set(HOME_TOWNS), False
    towns = by_town(opens)
    # The towns with a room vacant and ready today: the only ones an email that names rooms goes out
    # for (past applicants, the referral bonus). Roy's list, move-ins and the rooms check use every opening.
    ready = ready_by_town(towns)
    ours |= set(towns)       # a town with an opening is one we let in, even through a take-back
    # Nothing carrying the form link goes out until the short link opens the form (Kevin, 25 Sep
    # 2026: no long link, and never a dead one). Viewings and move-ins are phone and in person.
    link_ok = bool(data.get("linkLive"))
    HELD = f"held: {SHORT_BASE} does not open the sign-up form yet"

    def do_replies():
        got = (replies or list_replies)()
        msgs, truncated = got if isinstance(got, tuple) else (got, False)
        seen = w.seen_replies()
        # One decision per address, the strictest row winning: Opted out, then Check needed, then cleared.
        rank = {"Opted out": 0, CHECK_NEEDED: 1, NOT_AN_OPTOUT: 2}
        on_table = {}
        for o in data.get("optouts", []):
            e, d = email_of(o["fields"].get(O["email"])), sel(o["fields"].get(O["decision"])) or "Opted out"
            if e and (e not in on_table or rank.get(d, 0) < rank.get(on_table[e], 0)):
                on_table[e] = d
        stop = {e for e, d in on_table.items() if d == "Opted out"}
        refs = {email_of(r["fields"].get(R["email"])): r for r in data["refs"] if r["fields"].get(R["email"])}
        leads = {}
        for l in data["leads"]:
            leads.setdefault(email_of(l["fields"].get(L["email"])), []).append(l)
        tenants = {email_of(t["fields"].get(TN["email"])) for t in data["tenants"]}
        lead_rows, ref_rows, new_seen = [], [], set()

        def who_is(addr):
            return ("Referrer" if addr in refs else "Lead" if addr in leads else
                    "Tenant" if addr in tenants else "Other")

        def act(sender, verdict, subject, m, h, via=""):
            """One reply, one address: record what it asks. Returns 1 when something was acted on.
            via = the colleague who wrote, when the address is the one we emailed, not the replier."""
            if verdict == "check":
                if on_table.get(sender) in (None, NOT_AN_OPTOUT):     # a new doubt after a clearance is asked again
                    said = new_text(m.get("body") or m.get("snippet") or "")[:300]
                    whose = f"{via} wrote in the thread we sent to this address, and MAY" if via else "MAY"
                    rid = w.opt_out(sender, who_is(sender), f"{whose} be asking us to stop, in reply to \"{subject}\": "
                                    f"\"{said}\"", day, decision=CHECK_NEEDED)
                    on_table[sender] = CHECK_NEEDED
                    data.setdefault("optouts", []).append({"id": rid, "fields": {
                        O["email"]: sender, O["decision"]: CHECK_NEEDED, O["how"]: said}})
                return 0
            mine = [l for l in leads.get(sender, []) if sel(l["fields"].get(L["stage"])) != "Became tenant"]
            if verdict == "stop":
                if sender not in stop and on_table.get(sender) == CHECK_NEEDED:
                    w.set_decision(sender, "Opted out", data)
                elif sender not in stop:
                    w.opt_out(sender, who_is(sender), f"Replied STOP to \"{subject}\" ({h.get('date') or m.get('date', '')})", day)
                    data.setdefault("optouts", []).append({"fields": {O["email"]: sender, O["decision"]: "Opted out"}})
                stop.add(sender)
                on_table[sender] = "Opted out"
                if sender in refs:
                    ref_rows.append({"id": refs[sender]["id"], "fields": {R["status"]: "Opted out"}})
                # A tenant who opts out keeps Became tenant: the bonus owed to whoever referred them stands.
                lead_rows.extend({"id": l["id"], "fields": {L["stage"]: "Opted out", L["screening"]:
                                  f"{fmt_day(day)}: replied STOP; never contacted again"}} for l in mine)
            # A past applicant answers the past-applicant email now (Kevin, 30 Sep 2026), so they count too.
            elif verdict == "no":
                lead_rows.extend({"id": l["id"], "fields": {L["stage"]: "Not looking", L["heardFrom"]: day.isoformat(),
                                  L["screening"]: f"{fmt_day(day)}: replied NO to our email"}} for l in mine)
            elif verdict == "yes":
                lead_rows.extend({"id": l["id"], "fields": {L["heardFrom"]: day.isoformat()}} for l in mine)
            return 1

        acted = 0
        # Oldest first, so a later clear STOP always has the last word over an earlier unclear reply.
        for m in sorted(msgs, key=lambda x: x.get("internalDate") or 0):
            mid = m.get("id") or ""
            if mid and mid in seen:
                continue
            h = m.get("headers") or {}
            subject = h.get("subject") or m.get("subject") or ""
            replier = next(iter(ADDR_RE.findall(str(h.get("from") or m.get("from") or ""))), "").lower()
            verdict = classify_reply(subject, m.get("body") or m.get("snippet") or "", h)
            if mid:
                new_seen.add(mid)
            # A person securing a room answering the documents email: noted on their record, so the
            # monitor can say whose documents are back. The attachments stay in info@ for Roy.
            if (replier and replier != SENDER and verdict not in ("stop", "check")
                    and "what we need to hold it" in subject.lower()):
                for l in leads.get(replier, []):
                    lf = l["fields"]
                    if sel(lf.get(L["stage"])) == SECURING and DOCS_REPLIED not in str(lf.get(L["notes"]) or ""):
                        note = (str(lf.get(L["notes"]) or "").rstrip() + f"\n{DOCS_REPLIED} {fmt_day(day)}").strip()
                        lead_rows.append({"id": l["id"], "fields": {L["notes"]: note, L["heardFrom"]: day.isoformat()}})
                        lf[L["notes"]] = note
                        acted += 1
            # Roy's own mail to info@ is a colleague at work, never someone on our lists asking us to stop.
            if not replier or replier in (SENDER, module("ad").ROY_EMAIL.lower()) or not verdict:
                continue
            acted += act(replier, verdict, subject, m, h)
            # A STOP (or a maybe) from a colleague's address, in the thread of an email we sent to a
            # team inbox, MAY speak for that inbox: one person leaving is not the whole team leaving.
            # The inbox goes on the table as Check needed, held off every list until a person decides
            # (known gap closed, review, 25 Sep 2026).
            emailed = (data.get("sentThreads") or {}).get(m.get("threadId") or "")
            if emailed and emailed != replier and verdict in ("stop", "check"):
                act(emailed, "check", subject, m, h, via=replier)
        merged = {}                    # one row per lead: a batch may not name a record twice
        for r in lead_rows:
            merged.setdefault(r["id"], {}).update(r["fields"])
        lead_rows = [{"id": i, "fields": f} for i, f in merged.items()]
        for r in lead_rows:
            next((l for l in data["leads"] if l["id"] == r["id"]), {"fields": {}})["fields"].update(r["fields"])
        w.patch(T_REFS, ref_rows, "referrer(s)")
        w.patch_leads(lead_rows)
        w.mark_replies_seen(seen | new_seen)
        if truncated:
            notes.append("replies: the read was cut at 300 messages; the oldest were left for tomorrow")
        return f"{acted} repl(ies) acted on" if acted else ""

    def do_roy():
        """Roy's replies on his viewing lists move the people on them (known gap closed, 25 Sep 2026).
        Each line of his is read ONCE (roy-seen.json), so an old line never undoes a stage someone
        has since corrected by hand or another step has moved. A line that names nobody, or names
        someone without a clear meaning, moves nothing and shows on the monitor for a person to read."""
        state = w.roy_state()
        read, unclear = state.setdefault("read", {}), state.setdefault("unclear", {})
        # First his emailed replies go onto the task each one answers, once each (the message id is on
        # the line), so the reading below, the monitor and anyone opening the task all see his words.
        ours_by_id, noted = {t["id"]: t for t in data["tasks"]}, {}
        for tid, mid, when, words in roy_mail.parse(roy_inbox(), module("ad").ROY_EMAIL):
            t = ours_by_id.get(tid)
            old = str(t["fields"].get(TK["notes"]) or "") if t else ""
            if not t or roy_mail.has_line(old, mid):
                continue
            if not old.strip():             # never rebuild a Notes that reads blank (28 Sep 2026)
                failures.append(f"roy: {t['fields'].get(TK['name']) or tid} reads with blank Notes, so his reply was not added")
                continue
            t["fields"][TK["notes"]] = noted[tid] = f"{old.rstrip()}\n\n{roy_mail.line(mid, when, words)}"
        w.patch(T_TASKS, [{"id": i, "fields": {TK["notes"]: n}} for i, n in noted.items()], "task(s) with Roy's reply added")
        rows = {}
        for t in chain_tasks(data, "viewings"):
            lines = roy_lines(t["fields"].get(TK["notes"]))
            on_list = [l for l in data["leads"] if t["id"] in links(l["fields"].get(L["royTask"]))]
            for header, when, words in lines:
                key = f"{t['id']}|{header}"
                if key in read:
                    continue
                read[key] = day.isoformat()
                named, doubts = 0, []
                for l in on_list:
                    verdict = roy_says(words, l, on_list)
                    if not verdict:
                        continue
                    named += 1
                    f = l["fields"]
                    if verdict == UNCLEAR:
                        doubts.append(str(f.get(L["name"]) or l["id"]))
                        continue
                    if sel(f.get(L["stage"])) in ("Became tenant", "Opted out", "Archived"):
                        continue
                    fields = {L["screening"]: f"{fmt_day(when)}: Roy: {verdict.lower()}"}
                    if verdict in ("Not looking", "Not suitable", BOOKED, SECURING):
                        fields[L["stage"]] = verdict
                    if verdict in (BOOKED, "Interested", SECURING):
                        fields[L["heardFrom"]] = when.isoformat()
                    if verdict == "Interested" and is_legacy(l):
                        fields[L["screening"]] += " (ask them to fill in the form: no consent is on file for texts or emails)"
                    if any(f.get(k) != v for k, v in fields.items()):
                        rows.setdefault(l["id"], {}).update(fields)
                        f.update(fields)
                if not named or doubts:
                    unclear[key] = {"first": day.isoformat(), "task": str(t["fields"].get(TK["name"]) or t["id"]),
                                    "said": words[:200], "people": doubts}
        # His answers on a referral check list (Kevin, 30 Sep 2026): ask this tenant, or leave them alone.
        tenants = {x["id"]: x for x in data["tenants"]}
        said, closed = {}, []
        for t in chain_tasks(data, "refcheck"):
            ids = [i for i in sorted(chain_ids(t)) if i in tenants]
            people = [{"id": i, "fields": {L["name"]: tenants[i]["fields"].get(TN["name"])}} for i in ids]
            for header, when, words in roy_lines(t["fields"].get(TK["notes"])):
                key = f"{t['id']}|{header}"
                if key in read:
                    continue
                read[key] = day.isoformat()
                verdicts = roy_ask_verdicts(words, people)
                doubts = [str(p["fields"][L["name"]] or p["id"]) for p in people if verdicts.get(p["id"]) == UNCLEAR]
                clear = {i: v for i, v in verdicts.items() if v in (ASK_YES, ASK_NO)}
                for i, v in clear.items():
                    if sel(tenants[i]["fields"].get(TN["referralAsk"])) != v:
                        said[i] = {TN["referralAsk"]: v}
                        tenants[i]["fields"][TN["referralAsk"]] = v
                if not clear or doubts:
                    unclear[key] = {"first": day.isoformat(), "task": str(t["fields"].get(TK["name"]) or t["id"]),
                                    "said": words[:200], "people": doubts}
            answers = [sel(tenants[i]["fields"].get(TN["referralAsk"])) for i in ids]
            if is_open(t) and ids and all(answers):
                notes_text = str(t["fields"].get(TK["notes"]) or "").rstrip()
                done_note = (f"{notes_text}\n\n[{fmt_day(day)} — tenant-leads] Roy has answered for all {len(ids)}: "
                             f"{answers.count(ASK_YES)} to ask, {answers.count(ASK_NO)} to leave alone.")
                closed.append({"id": t["id"], "fields": {TK["status"]: "Completed", TK["notes"]: done_note}})
                t["fields"].update({TK["status"]: "Completed", TK["notes"]: done_note})
        for k in [k for k, v in unclear.items() if (day - (parse_day(v.get("first")) or day)).days > 30]:
            del unclear[k]
        w.save_roy_state(state)
        data["royState"] = state
        w.patch_leads([{"id": i, "fields": f} for i, f in rows.items()])
        w.patch(T_TENANTS, [{"id": i, "fields": f} for i, f in said.items()], "tenant(s) Roy answered for")
        w.patch(T_TASKS, closed, "referral check(s) closed")
        out = ([f"{len(noted)} of his replies added to their tasks"] if noted else []) + \
              ([f"{len(rows)} lead(s) moved by Roy's replies"] if rows else []) + \
              ([f"Roy answered for {len(said)} tenant(s)"] if said else [])
        return ", ".join(out)

    def do_screen():
        if not scope_ok:
            # Without the list of towns we let in, "we have no rooms there" would be a guess, and it
            # is never revisited. Leave sign-ups blank today; the monitor flags them after 2 days.
            return "skipped: the towns we let in could not be read"
        rows = []
        for l in data["leads"]:
            f = l["fields"]
            stage = sel(f.get(L["stage"]))
            if stage == "Waiting to turn 35":
                turns = parse_day(f.get(L["turns35"]))
                if turns and turns <= day:
                    # A past applicant never becomes a consented lead by a birthday: phone only.
                    nxt = "Past applicant" if is_legacy(l) or not f.get(L["consent"]) else "New"
                    rows.append({"id": l["id"], "fields": {L["stage"]: nxt, L["screening"]:
                                 f"{fmt_day(day)}: turned 35 on {fmt_day(turns)}"}})
                    f[L["stage"]] = nxt
                    stage = nxt
            if is_legacy(l) or stage not in ("", "New"):
                continue
            new, why, extra = screen(f, day, ours)
            fields = {L["stage"]: new, L["screening"]: f"{fmt_day(day)}: {why}", **extra}
            if not f.get(L["heardFrom"]):
                fields[L["heardFrom"]] = (created_day(l) or day).isoformat()
            if new == "Qualified" and f.get(L["referredName"]) and not f.get(L["referredTenant"]):
                tid = match_tenant_by_name(data, f.get(L["referredName"]))
                if tid:
                    fields[L["referredTenant"]] = [tid]
            # The same person on the 2017-2021 list has now signed up WITH consent: retire the old row.
            # Same person = two of phone, email and full name agree (a shared phone or a recycled
            # number alone is not enough), and only a sign-up that gave consent retires anything.
            if f.get(L["consent"]):
                for old in data["leads"]:
                    of = old["fields"]
                    if (is_legacy(old) and sel(of.get(L["stage"])) not in ("Archived", "Became tenant")
                            and same_person(f, of) >= 2):
                        rows.append({"id": old["id"], "fields": {L["stage"]: "Archived", L["screening"]:
                                     f"{fmt_day(day)}: signed up again on the form as {f.get(L['name']) or 'a new sign-up'}"}})
                        of[L["stage"]] = "Archived"
            if new != stage or any(f.get(k) != v for k, v in fields.items() if k != L["screening"]):
                rows.append({"id": l["id"], "fields": fields})
                f.update(fields)
        w.patch_leads(rows)
        return f"{len(rows)} lead(s) moved" if rows else ""

    def do_mailouts():
        if not link_ok:
            return HELD
        for town in towns:
            if not referrers_near(data, town):
                failures.append(f"mail-out {town}: no active referrer with an email near {town}")
        cards = mailout_cards(data, towns, day)
        for card in cards:
            w.raise_card(card)
        return ", ".join(c["name"][len(PREFIXES["mailout"]):] for c in cards)

    def do_pastmail():
        """Past applicants by email, one card a week per town while a room is vacant and ready (Kevin, 30 Sep 2026)."""
        if not link_ok:
            return HELD
        done = []
        for town, os_ in ready.items():
            if due_again(chain_tasks(data, "pastmail", town), PAST_EMAIL_EVERY_DAYS, day)[0]:
                card = pastmail_card(data, town, os_, day)
                if card:
                    w.raise_card(card)
                    done.append(f"{town}: {len(card['emails'])} past applicant(s)")
        return ", ".join(done)

    def do_referrals():
        if not link_ok:
            return HELD
        done = []
        for town, os_ in ready.items():
            if not due_again(chain_tasks(data, "referral", town), REFERRAL_EVERY_DAYS, day)[0]:
                continue
            # Roy says who we may email first (Kevin, 30 Sep 2026); the card waits for his answer.
            gate = referral_gate(data, town, day)
            if gate["ask"]:
                t = refcheck_task(data, town, gate["ask"], day)
                tid = w.to_roy(t)
                # The monitor reads this run's data: show it the list just sent, not "none sent".
                data["tasks"].append({"id": tid, "createdTime": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z"),
                                      "fields": {TK["name"]: t["name"], TK["status"]: "Today", TK["notes"]: t["notes"]}})
                done.append(f"{town}: Roy asked about {len(gate['ask'])} tenant(s)")
            if gate["wait"]:
                continue
            card = referral_card(data, town, os_, day)
            if card:
                w.raise_card(card)
                done.append(town)
        return ", ".join(done)

    def do_viewings():
        done, rows, handed = [], [], set()
        for town, os_ in sorted(towns.items(), key=lambda kv: -sum(o["rooms"] for o in kv[1])):
            mine = chain_tasks(data, "viewings", town)
            if any(created_day(t) == day for t in mine):
                continue          # one list per town per day; today's new people go tomorrow
            held = suppressed(data)
            fresh = [l for l in data["leads"] if not is_legacy(l) and l["id"] not in handed
                     and email_of(l["fields"].get(L["email"])) not in held
                     and sel(l["fields"].get(L["stage"])) == "Qualified" and town in lead_towns(lead_areas(l))]
            # Past applicants are emailed now, not phoned by Roy (Kevin, 30 Sep 2026): sign-ups only.
            if not fresh:
                continue
            tid = w.to_roy(viewings_task(data, town, os_, fresh, day))
            for l in fresh:
                rows.append({"id": l["id"], "fields": {L["stage"]: "With Roy", L["royTask"]: [tid],
                                                       L["lastContacted"]: day.isoformat()}})
            handed |= {l["id"] for l in fresh}
            done.append(f"{town} ({len(fresh)} new)")
        w.patch_leads(rows)
        # Then a text to Roy for every applicant on an open viewings list he has not been texted about:
        # today's new people, and anyone already waiting on him (Kevin, 2 Dec 2026).
        moved = {r["id"]: r["fields"] for r in rows}
        open_lists = {t["id"] for t in chain_tasks(data, "viewings") if is_open(t)} | set(
            x for r in rows for x in r["fields"][L["royTask"]])
        texted, sent, off = w.roy_texted(), [], []
        for l in data["leads"]:
            f = dict(l["fields"], **moved.get(l["id"], {}))
            task = next((x for x in links(f.get(L["royTask"])) if x in open_lists), None)
            prior = (texted.get(l["id"]) or {}).get("event")
            if sel(f.get(L["stage"])) != "With Roy" or not task or prior in ("sent", "intent", "uncertain"):
                continue
            how = w.text_roy(dict(l, fields=f), roy_text_body(dict(l, fields=f), day), task, day)
            (off if how == "off" else sent).append(first_name(l))
        if sent:
            done.append(f"Roy texted about {', '.join(sent)}")
        if off:
            done.append(f"Roy NOT texted about {', '.join(off)} (no mobile on file, or texts switched off)")
        return ", ".join(done)

    def do_movein():
        """Everyone securing a room gets Roy's move-in task and, when they can be emailed, one documents
        card for Kevin's queue. Each is made ONCE per person: the lead id rides in the task's IDS line."""
        tasks, cards = by_lead(data, "movein"), by_lead(data, "docs")
        rb = room_blockers(data, opens)
        made = []
        for l in data["leads"]:
            if sel(l["fields"].get(L["stage"])) != SECURING:
                continue
            t = movein_task(data, l, opens, rb, day)
            if l["id"] not in tasks:
                w.to_roy(dict(t, notes=f"TENANT CHAIN IDS: {l['id']}"))
                made.append(f"move-in task for {first_name(l)}")
            card = docs_card(data, l, t["town"], day) if l["id"] not in cards and can_email(data, l) else None
            if card:
                w.raise_card(card)
                made.append(f"documents email for {first_name(l)}")
        return ", ".join(made)

    def do_docs_in():
        """Each second-form submission: linked to its person, their record stamped, and the check handed to
        AI Compliance (read the UC statement, take up the reference: an email is a card for
        Kevin). A submission whose id matches nobody is marked No match and shown on the monitor."""
        leads = {l["id"]: l for l in data["leads"]}
        done, doc_rows, lead_rows = [], [], []
        for d in data.get("docs") or []:
            f = d["fields"]
            if sel(f.get(D["status"])) in ("Linked", "No match"):
                continue
            l = leads.get(str(f.get(D["leadId"]) or "").strip())
            if not l:
                doc_rows.append({"id": d["id"], "fields": {D["status"]: "No match"}})
                done.append("1 with no matching person")
                continue
            doc_rows.append({"id": d["id"], "fields": {D["lead"]: [l["id"]], D["status"]: "Linked"}})
            lf = l["fields"]
            if DOCS_REPLIED not in str(lf.get(L["notes"]) or ""):
                note = (str(lf.get(L["notes"]) or "").rstrip() + f"\n{DOCS_REPLIED} {fmt_day(day)} (form)").strip()
                lead_rows.append({"id": l["id"], "fields": {L["notes"]: note, L["heardFrom"]: day.isoformat()}})
                lf[L["notes"]] = note
            who = str(lf.get(L["name"]) or f.get(D["name"]) or "this person")
            ref = f"{f.get(D['refName']) or 'not given'} ({f.get(D['refContact']) or 'no contact'}, their {sel(f.get(D['refIs'])).lower() or 'referee'})"
            w.create_task(f"{PREFIXES['check']}{who} {fmt_day(day)}",
                          f"{who} is securing a room and sent the second form (Tenant Documents {d['id']}).\n\n"
                          "1. Read the UC statement attached there: it must show their name and a housing "
                          "element. Note the amount and the statement date.\n"
                          f"2. Take up the reference: {ref}. Ask them to confirm how they know {who} and whether "
                          "they would recommend them as a tenant. That email is a card for Kevin.\n"
                          "3. Report back here. Roy does the right-to-rent check in person and the signing on "
                          "his move-in task; never either of those here.",
                          f"TENANT CHAIN IDS: {l['id']},{d['id']}")
            done.append(f"documents from {first_name(l)}")
        w.patch(T_DOCS, doc_rows, "document submission(s)")
        w.patch_leads(lead_rows)
        return ", ".join(done)

    def do_rooms():
        """Each house with an opening that is not legal to move into gets ONE task for AI
        Compliance; a fresh one only after the last closed 14 days ago and the house is still not legal."""
        made = []
        for pid, r in room_blockers(data, opens).items():
            if not r["blockers"]:
                continue
            mine = [t for t in chain_tasks(data, "rooms") if pid in chain_ids(t)]
            if any(is_open(t) for t in mine) or any((day - (created_day(t) or day)).days < ROOMS_TASK_EVERY_DAYS for t in mine):
                continue
            # Kevin rejected the last one because someone else has the house (30 Sep 2026: "Roy is
            # dealing with this directly"): no fresh AI task. The blockers stay on the monitor daily.
            if mine and given_away(max(mine, key=lambda t: t.get("createdTime") or "")):
                continue
            t = rooms_task(pid, r, day)
            w.create_task(t["name"], t["description"], t["notes"])
            made.append(r["property"])
        return ", ".join(made)

    def do_keepwarm():
        if not link_ok:
            return HELD
        if due_again(chain_tasks(data, "keepwarm"), KEEPWARM_EVERY_DAYS, day)[0]:
            card = keepwarm_card(data, day)
            if card:
                w.raise_card(card)
                return "raised"
        return ""

    def do_settle():
        lead_rows, ref_rows, task_rows = [], [], []
        for t in data["tasks"]:
            f = t["fields"]
            notes_text = str(f.get(TK["notes"]) or "")
            m = SENT_RE.search(notes_text)
            ids = IDS_RE.search(notes_text)
            if not m or SETTLED_MARK in notes_text or not ids:
                continue
            sent = datetime.strptime(m.group(1), "%d %b %Y").date().isoformat()
            rid = [x.strip() for x in ids.group(1).split(",") if x.strip()]
            name = str(f.get(TK["name"]) or "")
            if name.startswith(PREFIXES["mailout"]):
                ref_rows += [{"id": x, "fields": {R["lastEmailed"]: sent}} for x in rid]
            elif any(name.startswith(PREFIXES[k]) for k in ("keepwarm", "docs", "pastmail")):
                lead_rows += [{"id": x, "fields": {L["lastContacted"]: sent}} for x in rid]
            task_rows.append({"id": t["id"], "fields": {TK["notes"]: notes_text.rstrip() + f"\n\n{SETTLED_MARK} {fmt_day(day)}"}})
        w.patch(T_REFS, ref_rows, "referrer(s)")
        w.patch_leads(lead_rows)
        w.patch(T_TASKS, task_rows, "sent card(s) settled")
        return f"{len(task_rows)} sent card(s) settled" if task_rows else ""

    def do_convert():
        tenants = [t for t in data["tenants"] if sel(t["fields"].get(TN["status"])) in ("Active", "Pending")]
        rows = []
        for l in data["leads"]:
            f = l["fields"]
            if sel(f.get(L["stage"])) not in ("Qualified", "With Roy", BOOKED, SECURING, "Past applicant", "New",
                                               EMAIL_ENQUIRY):
                continue
            keys = {digits(f.get(L["phone"])), email_of(f.get(L["email"]))} - {""}
            for t in tenants:
                tf = t["fields"]
                tkeys = {digits(tf.get(TN["phone"])), email_of(tf.get(TN["email"]))} - {""}
                if keys & tkeys and (parse_day(t.get("createdTime")) or day) >= (created_day(l) or day) - timedelta(days=1):
                    fields = {L["stage"]: "Became tenant", L["tenant"]: [t["id"]],
                              L["screening"]: f"{fmt_day(day)}: became a tenant ({tf.get(TN['name'])})"}
                    if links(f.get(L["referredTenant"])):
                        fields[L["bonus"]] = "Due"
                    rows.append({"id": l["id"], "fields": fields})
                    f.update(fields)
                    break
        w.patch_leads(rows)
        return f"{len(rows)} became tenants" if rows else ""

    def do_bonus():
        tenants = {t["id"]: t["fields"] for t in data["tenants"]}
        rows = []
        for l in data["leads"]:
            first = bonus_due(data, l)
            if not first:
                continue
            f = l["fields"]
            ref = tenants.get(links(f.get(L["referredTenant"]))[0]) or {}
            new = next((str(tenants.get(x, {}).get(TN["name"]) or "") for x in links(f.get(L["tenant"]))), "")
            w.bonus_row(l, str(ref.get(TN["name"]) or "tenant"), new, first, day)
            rows.append({"id": l["id"], "fields": {L["bonus"]: "On payment run"}})
        w.patch_leads(rows)
        return f"{len(rows)} bonus(es) listed" if rows else ""

    def do_archive():
        rows = []
        for l in data["leads"]:
            if sel(l["fields"].get(L["stage"])) not in QUALIFIED_STAGES + (BOOKED,):
                continue
            heard = heard_day(l)
            if heard and (day - heard).days >= ARCHIVE_AFTER_DAYS:
                rows.append({"id": l["id"], "fields": {L["stage"]: "Archived", L["screening"]:
                             f"{fmt_day(day)}: archived, nothing heard for {ARCHIVE_AFTER_DAYS} days"}})
        w.patch_leads(rows)
        return f"{len(rows)} archived" if rows else ""

    def do_roy_list():
        # Runs after screen and convert, so it lists today's state; it needs no openings and no scope.
        seen = w.roy_list_seen()                 # unreadable raises: the step fails, nothing is sent
        subject, body, new_ids, waiting_ids = roy_list(data["leads"], seen, day)
        w.roy_list(f"roy-list:{day.isoformat()}", subject, body)
        listed = set((seen or {}).get("listed") or []) | set(new_ids) | set(waiting_ids)
        w.save_roy_list_seen({"listed": sorted(listed), "lastSent": day.isoformat(),
                              "lastNew": len(new_ids), "lastWaiting": len(waiting_ids)})
        return f"list {'drafted (dry run)' if w.dry else 'sent'} to Roy: {len(new_ids)} new, {len(waiting_ids)} waiting"

    fns = dict(zip(STEPS, (do_replies, do_roy, do_screen, do_mailouts, do_pastmail, do_referrals, do_viewings,
                           do_movein, do_docs_in, do_rooms, do_keepwarm, do_settle, do_convert, do_bonus, do_archive,
                           do_roy_list)))
    for label in STEPS:
        if only in (None, label):
            guard(label, fns[label])
    return opens, notes, failures


# ─── record: an emailed room enquiry onto the leads table (Customer Service) ───
def read_leads():
    leads = fetch_all(T_LEADS)
    if len(leads) < 100:
        raise RuntimeError(f"control failed: leads read returned {len(leads)} rows (expected 100+); "
                           "the read is broken, not the table empty")
    return leads


def record_match(leads, a):
    """(lead, refusal). A phone or email match is the same person; a name-only match is a question."""
    phone, mail, name = digits(a.phone), email_of(a.email), norm_name(a.name)
    if a.lead:
        hit = [l for l in leads if l["id"] == a.lead]
        return (hit[0], None) if hit else (None, f"no lead {a.lead} on the leads table")
    hits = [l for l in leads if (phone and digits(l["fields"].get(L["phone"])) == phone)
            or (mail and email_of(l["fields"].get(L["email"])) == mail)]
    if len({l["id"] for l in hits}) > 1:
        return None, "two different leads match: " + " and ".join(sorted({l["id"] for l in hits}))
    if hits:
        return hits[0], None
    if a.new:
        return None, None
    named = [l for l in leads if name and norm_name(l["fields"].get(L["name"])) == name]
    if named:
        rid = named[0]["id"]
        return None, f"possible same person as {rid}: rerun with --lead {rid} or --new"
    return None, None


def record_fields(a):
    """The fields the arguments give, keyed by field id (blank arguments give nothing)."""
    f = {}
    if a.name:
        f[L["name"]] = a.name.strip()
    if a.phone:
        f[L["phone"]] = a.phone.strip()
    if a.email:
        f[L["email"]] = a.email.strip()
    if a.dob:
        dob = date.fromisoformat(a.dob)
        f[L["dob"]] = dob.isoformat()
        f[L["turns35"]] = add_years(dob, 35).isoformat()
    if a.uc:
        f[L["uc"]] = a.uc
    if a.uc_day:
        f[L["ucDay"]] = int(a.uc_day)
    if a.referred_by:
        f[L["referredName"]] = a.referred_by.strip()
    return f


def record(a, leads, w, day):
    """Returns (result dict, exit code). Writes through the Writer, so --dry-run writes nothing."""
    if a.uc_day is not None and not 1 <= int(a.uc_day) <= 31:
        return {"action": "refused", "lead": None, "kept": [], "why": "--uc-day must be 1 to 31"}, 2
    if a.dob:
        try:
            date.fromisoformat(a.dob)
        except ValueError:
            return {"action": "refused", "lead": None, "kept": [], "why": "--dob must be YYYY-MM-DD"}, 2
    lead, why = record_match(leads, a)
    if why:
        return {"action": "refused", "lead": None, "kept": [], "why": why}, 2
    stamp = f"[{fmt_day(day)} — record]"
    task = f" (task {a.task})" if a.task else ""
    given = record_fields(a)
    if lead is None:
        if a.stage:
            return {"action": "refused", "lead": None, "kept": [],
                    "why": "--stage sets the stage of an existing lead only (give --lead)"}, 2
        given[L["stage"]] = EMAIL_ENQUIRY
        given[L["heard"]] = a.heard or "Referrer"
        given[L["consent"]] = False
        given[L["notes"]] = f"{stamp} {a.note or 'room enquiry by email'}{task}"
        rid = w.create_lead(given)
        return {"action": "created", "lead": rid, "kept": [], "why": ""}, 0
    if a.stage and a.stage not in RECORD_STAGES:
        return {"action": "refused", "lead": lead["id"], "kept": [],
                "why": f"--stage may only be one of: {', '.join(RECORD_STAGES)}"}, 2
    f = lead["fields"]
    if a.heard:
        given[L["heard"]] = a.heard
    write, kept = {}, []
    for fid, val in given.items():
        have = f.get(fid)
        have_s = sel(have) if isinstance(have, dict) else have
        if have_s in (None, "", []):
            write[fid] = val
        elif str(have_s).strip().lower() != str(val).strip().lower():
            name = next((k for k, v in L.items() if v == fid), fid)
            kept.append(f"{name}: kept {have_s!r}, given {val!r}")
    if a.stage:
        write[L["stage"]] = a.stage
    notes_old = str(f.get(L["notes"]) or "")
    line = f"{stamp} {a.note or 'room enquiry by email'}{task}"
    if kept:
        line += " Kept as set: " + "; ".join(kept) + "."
    if a.stage:
        line += f" Stage set to {a.stage}."
    write[L["notes"]] = (notes_old.rstrip() + "\n" + line).strip()
    w.update_lead(lead["id"], write, notes_old)
    return {"action": "updated", "lead": lead["id"], "kept": kept, "why": ""}, 0


def summary(mon, failures):
    bad = [s for s in mon["steps"] if s["state"] in ("fail", "warn")]
    head = ("Working: every step on time." if not bad and not failures else
            f"{len([s for s in bad if s['state'] == 'fail'])} step(s) failing, "
            f"{len([s for s in bad if s['state'] == 'warn'])} to watch.")
    lines = [head] + [f"{s['label']}: {s['note']}" for s in bad] + [f"Run error, {f}" for f in failures]
    return "\n".join(lines)


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("cmd", choices=["run", "openings", "status", "adverts", "record"])
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--only", choices=STEPS, help="run one step (a manual re-run or a test); no status row")
    for opt in ("--name", "--phone", "--email", "--dob", "--referred-by", "--note", "--task", "--lead"):
        ap.add_argument(opt)
    ap.add_argument("--uc", choices=["Yes", "Applying", "No", "Unknown"])
    ap.add_argument("--uc-day", type=int)
    ap.add_argument("--heard", choices=["SpareRoom", "OpenRent", "Gumtree", "Facebook", "Referrer", "Tenant referral",
                                        "Past applicant", "Council", "Other"])
    ap.add_argument("--new", action="store_true")
    ap.add_argument("--stage")
    a = ap.parse_args(argv)
    day = today_london()
    if a.cmd == "record":
        if not a.name and not a.lead:
            ap.error("record needs --name (or --lead to update one)")
        if a.lead and a.new:
            ap.error("give --lead or --new, not both")
        result, code = record(a, read_leads(), Writer(a.dry_run), day)
        print(json.dumps(result))
        return code
    data = load(day)
    if a.cmd == "openings":
        print(json.dumps(openings(data, day), indent=2))
        return 0
    if a.cmd == "adverts":           # the copy to post, per town with rooms open (Kevin, 30 Sep 2026: we post them)
        for town, os_ in by_town(openings(data, day)).items():
            t = adverts_task(town, os_, day, listing_blockers(data, os_))
            print((t["description"] if t else f"{town}: no room is vacant and ready today, so no advert copy.\n"
                   + rooms_evidence(os_)) + "\n")
        return 0
    if a.cmd == "status":
        print(json.dumps(monitor(data, day, openings(data, day), []), indent=2))
        return 0
    w = Writer(a.dry_run)
    opens, notes, failures = run(data, day, w, only=a.only)
    if a.only:
        print(json.dumps({"only": a.only, "dryRun": a.dry_run, "plan": w.plan, "notes": notes,
                          "failures": failures}, indent=2))
        return 1 if failures else 0
    if not a.dry_run:
        roy_state = data.get("royState")
        data = load(day)          # the monitor reads what the run wrote, not what it meant to write
        data["royState"] = roy_state
    mon = monitor(data, day, opens, notes + [f"ERROR {f}" for f in failures])
    failed = bool(failures) or mon["worst"] == "fail"
    try:
        w.status_row(mon, summary(mon, failures), failed)
    except Exception as exc:                          # noqa: BLE001 — the row is the monitor; say so loudly
        failures.append(f"status row: {str(exc)[:300]}")
    print(json.dumps({"dryRun": a.dry_run, "plan": w.plan, "notes": notes, "failures": failures,
                      "worst": mon["worst"], "steps": [(s["key"], s["state"], s["note"]) for s in mon["steps"]]},
                     indent=2))
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
