// Findings 20261119-agent-dispatch-1367 and 20261122-agent-dispatch-1417 (2 Dec 2026).
// 1367: the WhatsApp lookup skipped every row with no text, so photos and videos never reached the answer,
// and its newest-40 cap cut a 90-day window back to 9 days of one busy chat. Now a media row comes back
// with its type, kind and local file path, and the whole --days window is read, page by page.
// 1417: a queued lookup was answered outside claude, but its task sat behind a TOOL wall nothing woke, and
// the answer was deleted unread 72 hours later. Now the post-run clears that wall when the answer is filed, and
// ONLY that wall: TOOL, subject exactly whatsapp-lookup, its finding the one `block` files by itself, on an
// AI-held task that really queued the request (the attack on PR 1067 named three look-alike walls).
// These run the REAL script against a throwaway database with WhatsApp's table layout. Invented names only.
import { describe, it, expect } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(root, 'scripts/whatsapp-sweep.py');
const POSTRUN = path.join(root, 'scripts/slot-postrun.sh');

// messages: [text|null, fromMe, daysAgo, chatPk, msgType, mediaPathOrNull, mimeOrNull]
function db(sessions, messages, { media = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-media-'));
  const p = path.join(dir, 'ChatStorage.sqlite');
  execFileSync('python3', ['-c', `
import sqlite3, json, sys, time
a = json.loads(sys.stdin.read())
c = sqlite3.connect(${JSON.stringify(p)})
c.executescript("""CREATE TABLE ZWACHATSESSION (Z_PK INTEGER PRIMARY KEY, ZCONTACTJID TEXT, ZPARTNERNAME TEXT);
CREATE TABLE ZWAGROUPMEMBER (Z_PK INTEGER PRIMARY KEY, ZCONTACTNAME TEXT, ZMEMBERJID TEXT);
CREATE TABLE ZWAMESSAGE (Z_PK INTEGER PRIMARY KEY, ZTEXT TEXT, ZISFROMME INTEGER, ZMESSAGEDATE REAL, ZCHATSESSION INTEGER,
  ZGROUPMEMBER INTEGER, ZMESSAGETYPE INTEGER);""")
if a["media"]:
    c.execute("CREATE TABLE ZWAMEDIAITEM (Z_PK INTEGER PRIMARY KEY, ZMESSAGE INTEGER, ZMEDIALOCALPATH TEXT, ZVCARDSTRING TEXT, ZTITLE TEXT)")
now = time.time() - 978307200
for s in a["s"]: c.execute("INSERT INTO ZWACHATSESSION VALUES (?,?,?)", s)
for m in a["m"]:
    cur = c.execute("INSERT INTO ZWAMESSAGE (ZTEXT, ZISFROMME, ZMESSAGEDATE, ZCHATSESSION, ZGROUPMEMBER, ZMESSAGETYPE) VALUES (?,?,?,?,NULL,?)",
                    (m[0], m[1], now - m[2] * 86400, m[3], m[4]))
    if a["media"] and (m[5] or m[6]):
        c.execute("INSERT INTO ZWAMEDIAITEM (ZMESSAGE, ZMEDIALOCALPATH, ZVCARDSTRING) VALUES (?,?,?)", (cur.lastrowid, m[5], m[6]))
c.commit()
`], { input: JSON.stringify({ s: sessions, m: messages, media }) });
  return p;
}
function lookup(dbPath, ...args) {
  let env = { ...process.env, WHATSAPP_DB_PATH: dbPath };
  if (typeof args[args.length - 1] === 'object') env = { ...env, ...args.pop() };
  const r = spawnSync('python3', [SCRIPT, 'lookup', ...args], { env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return { rc: r.status, ...JSON.parse(r.stdout) };
}

const SESSIONS = [[1, '447700900123@s.whatsapp.net', 'Alex Example'], [2, '447700900456@s.whatsapp.net', 'Bea Sample']];

describe('finding 1367: a WhatsApp lookup returns photos and videos, with their type and file', () => {
  const MSGS = [
    ['Here is the damp patch', 0, 5, 1, 0, null, null],
    [null, 0, 5, 1, 1, 'Media/447700900123@s.whatsapp.net/a/b/photo1.jpg', 'image/jpeg'],
    [null, 0, 4, 1, 2, 'Media/447700900123@s.whatsapp.net/a/b/clip1.mp4', 'video/mp4'],
    [null, 0, 3, 1, 1, null, 'image/jpeg'],
    ['Thanks, passing to the team', 1, 2, 1, 0, null, null],
  ];

  it('a photo or video message is in the answer, never skipped', () => {
    const r = lookup(db(SESSIONS, MSGS), '--who', 'Alex Example');
    expect(r.rc).toBe(0);
    const msgs = r.chats[0].messages;
    expect(msgs).toHaveLength(5);                       // the old code returned 2: both text rows, no media
    expect(r.chats[0].media).toBe(3);
    const photo = msgs[1];
    expect(photo).toMatchObject({ type: 1, kind: 'image/jpeg', text: '' });
    expect(photo.mediaPath.endsWith('/Message/Media/447700900123@s.whatsapp.net/a/b/photo1.jpg')).toBe(true);
    expect(msgs[2]).toMatchObject({ type: 2, kind: 'video/mp4' });
    expect(msgs[3]).toMatchObject({ type: 1, kind: 'image/jpeg', mediaPath: null });
    expect(msgs[3].mediaNote).toMatch(/no local copy/);
    expect(msgs[0]).toEqual({ from: 'Alex Example', at: msgs[0].at, text: 'Here is the damp patch' });
    expect(r.mediaPathNote).toMatch(/for reference only.*cannot open or attach/);
  });

  it('a database with no media table still lists the media rows, and says the path was NOT CHECKED', () => {
    const r = lookup(db(SESSIONS, MSGS, { media: false }), '--who', 'Alex Example');
    expect(r.chats[0].messages).toHaveLength(5);
    expect(r.chats[0].messages[2]).toMatchObject({ type: 2, kind: 'video' });
    expect(r.chats[0].messages[2].mediaPath).toMatch(/^NOT CHECKED/);
    expect(r.mediaNote).toMatch(/^NOT CHECKED/);
  });
});

describe('finding 1367: the --days window bounds a lookup, not a newest-N cap', () => {
  // 600 messages over 90 days in one chat: the old default read the newest 40 (about 6 days) and dropped the rest.
  const busy = Array.from({ length: 600 }, (_, i) => [`message ${i}`, i % 2, (i * 89) / 600, 1, 0, null, null]);
  busy.push(['too old', 0, 120, 1, 0, null, null]);

  it('every message in the window comes back with no --limit, across many pages, in order, none twice', () => {
    const r = lookup(db(SESSIONS, busy), '--who', 'Alex Example', '--days', '90');
    expect(r.rc).toBe(0);
    const texts = r.chats[0].messages.map((m) => m.text);
    expect(texts).toHaveLength(600);
    expect(new Set(texts).size).toBe(600);
    expect(texts[0]).toBe('message 599');               // oldest first
    expect(texts).not.toContain('too old');
    expect(r.chats[0].truncated).toBeUndefined();
  });

  it('an explicit --limit still caps, and says so with the date reached and how to read further back', () => {
    const r = lookup(db(SESSIONS, busy), '--who', 'Alex Example', '--days', '90', '--limit', '40');
    expect(r.chats[0].messages).toHaveLength(40);
    expect(r.chats[0].truncated).toBe(true);
    // The exact moment reached, not a date: a date skipped the rest of the boundary day.
    expect(r.chats[0].continueWith).toMatch(/^--before \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?\+00:00$/);
    expect(r.chats[0].truncatedNote).toContain(r.chats[0].continueWith);
  });

  it('attack: following continueWith reads every message, none lost at the boundary, even 22 on one day', () => {
    // 22 messages on the same day, a minute apart: the old date-only --before made 12 of them unreachable.
    const day = Array.from({ length: 22 }, (_, i) => [`same day ${i}`, 0, 3 + i / 1440, 1, 0, null, null]);
    const p = db(SESSIONS, day);
    const seen = new Set();
    let args = ['--who', 'Alex Example', '--days', '30', '--limit', '5'];
    for (let i = 0; i < 20; i++) {
      const r = lookup(p, ...args);
      for (const m of r.chats[0].messages) seen.add(m.text);
      if (!r.chats[0].truncated) break;
      args = ['--who', 'Alex Example', '--days', '30', '--limit', '5', ...r.chats[0].continueWith.split(' ')];
    }
    expect(seen.size).toBe(22);
  });

  it('attack: one answer is capped by size, says truncated and gives the exact --before to read on', () => {
    const big = Array.from({ length: 400 }, (_, i) => [`${'x'.repeat(900)} ${i}`, 0, i / 10, 1, 0, null, null]);
    const r = lookup(db(SESSIONS, big), '--who', 'Alex Example', '--days', '90', { WHATSAPP_LOOKUP_MAX_CHARS: '100000' });
    const chat = r.chats[0];
    expect(chat.truncated).toBe(true);
    expect(chat.messages.length).toBeGreaterThan(50);
    expect(chat.messages.length).toBeLessThan(400);
    expect(JSON.stringify(r.chats).length).toBeLessThan(110000);
    expect(chat.messages[chat.messages.length - 1].text).toMatch(/ 0$/);       // the newest are the ones kept
    expect(chat.truncatedNote).toMatch(/size limit of 100 KB/);
    expect(chat.continueWith).toBe(`--before ${chat.readBackTo}`);
    expect(Date.parse(chat.messages[0].at)).toBe(Date.parse(chat.readBackTo)); // read back to exactly the oldest kept
  });

  it('--before reads the stretch older than a date, or up to and including a full timestamp', () => {
    const r = lookup(db(SESSIONS, [['new', 0, 1, 1, 0, null, null], ['older', 0, 20, 1, 0, null, null]]),
      '--who', 'Alex Example', '--days', '30', '--before', new Date(Date.now() - 10 * 86400000).toISOString().slice(0, 10));
    expect(r.chats[0].messages.map((m) => m.text)).toEqual(['older']);
    expect(lookup(db(SESSIONS, []), '--who', 'Alex Example', '--before', 'last week').rc).toBe(2);
    const p = db(SESSIONS, [['new', 0, 1, 1, 0, null, null], ['edge', 0, 5, 1, 0, null, null], ['older', 0, 20, 1, 0, null, null]]);
    const edge = lookup(p, '--who', 'Alex Example', '--days', '30').chats[0].messages.find((m) => m.text === 'edge').at;
    const r2 = lookup(p, '--who', 'Alex Example', '--days', '30', '--before', edge);
    expect(r2.chats[0].messages.map((m) => m.text)).toEqual(['older', 'edge']);   // the boundary message is repeated, never skipped
    expect(lookup(p, '--who', 'Alex Example', '--before', '2026-11-30T10:00:00').rc).toBe(2);   // no zone: refused
  });
});

describe('finding 1417: an answered lookup clears its own wall, and no other', () => {
  const AGENT = 'recAGENTxxxxxxxx1';
  const TASK = 'recTEST0000000001';
  const TRUE_WALL = { kind: 'TOOL', subject: 'whatsapp-lookup', why: 'WhatsApp lookup queued', finding: '20261122-agent-dispatch-9001' };
  const AUTO = { title: 'Agent blocked: whatsapp-lookup', where: "the robot's own setup (blocks agent work)" };
  // Runs the real lookup_wake against a fake dispatcher. o: blocker, second (the wall on the second read), notes2,
  // team, assignee, details, detailsErr, result (the filed answer; null = none).
  const wake = (o = {}) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-wake-'));
    const result = o.result === undefined ? { task: TASK, asked: '2026-11-22T13:05:00Z', answered: '2026-11-22T13:40:00Z', chats: [] } : o.result;
    if (result) fs.writeFileSync(path.join(dir, 'abc.json'), JSON.stringify(result));
    const cfg = { blocker: TRUE_WALL, notes2: 'notes', team: [AGENT], assignee: false, details: { [TRUE_WALL.finding]: AUTO }, ...o };
    if (!('second' in o)) cfg.second = cfg.blocker;
    const r = spawnSync('python3', ['-c', `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("ws", ${JSON.stringify(SCRIPT)})
ws = importlib.util.module_from_spec(spec); spec.loader.exec_module(ws)
o = json.loads(sys.argv[1])
calls, reads = [], [0]
class AD:
    ALL_AGENTS = {${JSON.stringify(AGENT)}: {}}
    def get_task(self, t):
        reads[0] += 1; return {"id": t, "read": reads[0]}
    def task_view(self, rec):
        return {"notes": "notes" if rec["read"] == 1 else o["notes2"], "read": rec["read"],
                "teamMemberIds": o["team"], "hasAssignee": o["assignee"]}
    def task_blocker(self, notes):
        return o["blocker"] if reads[0] == 1 else o["second"]
    def same_wall(self, a, b): return a == b
    def finding_details(self):
        if o.get("detailsErr"): raise RuntimeError("queue unreadable")
        return o["details"]
    def wake_blocked(self, task, b, reason, by=""):
        calls.append([task, b["subject"], by]); return True
rc = ws.lookup_wake(${JSON.stringify(TASK)}, "abc.json", ad=AD(), results_dir=${JSON.stringify(dir)})
print(json.dumps({"rc": rc, "calls": calls}))
`, JSON.stringify(cfg)], { encoding: 'utf8' });
    const lines = r.stdout.trim().split('\n');
    return { said: JSON.parse(lines[0]), ...JSON.parse(lines[lines.length - 1]), err: r.stderr };
  };

  it('the true wall (TOOL, subject whatsapp-lookup, its own auto-filed finding) is cleared once the answer is filed', () => {
    const r = wake();
    expect(r.calls).toEqual([[TASK, 'whatsapp-lookup', 'whatsapp-lookup']]);
    expect(r.rc).toBe(0);
    expect(r.said.woke).toBe(true);
  });

  it('attack: three look-alike WhatsApp walls, and walls of other kinds, are never touched', () => {
    for (const b of [
      { kind: 'TOOL', subject: 'whatsapp-sweep', why: 'database closed', finding: '20261122-agent-dispatch-9002' },
      { kind: 'TOOL', subject: 'agent-browser', why: 'WhatsApp Web will not load' },
      { kind: 'TOOL', subject: 'twilio', why: 'the WhatsApp message template is not approved' },
      { kind: 'SIGN-IN', subject: 'example.com', why: 'whatsapp' }, { kind: 'KEVIN', subject: 'payment', why: '' }, null]) {
      const r = wake({ blocker: b });
      expect(r.calls, JSON.stringify(b)).toEqual([]);
      expect(r.said.woke).toBe(false);
    }
  });

  it('attack: a lookup wall whose finding is a real filed fault is left for the fixer', () => {
    const r = wake({ details: { [TRUE_WALL.finding]: { title: 'WhatsApp lookup crashes on a group chat', where: 'scripts/whatsapp-sweep.py' } } });
    expect(r.calls).toEqual([]);
    expect(r.said.why).toMatch(/is a filed fault/);
    const unread = wake({ detailsErr: true });
    expect(unread.calls).toEqual([]);
    expect(unread.rc).toBe(1);
    expect(unread.said.why).toMatch(/^NOT CHECKED/);
  });

  it('attack: a task a person holds is never woken from here', () => {
    expect(wake({ assignee: true }).calls).toEqual([]);
    expect(wake({ team: ['recPERSONxxxxxxx1'] }).calls).toEqual([]);
    expect(wake({ team: [AGENT, 'recPERSONxxxxxxx1'] }).calls).toEqual([]);
    expect(wake({ team: [] }).calls).toEqual([]);
  });

  it('attack: no wake without a request this task really queued', () => {
    expect(wake({ result: null }).said.why).toMatch(/no filed answer/);
    expect(wake({ result: { task: 'recOTHER00000001', asked: 'x', answered: 'y' } }).said.why).toMatch(/another task/);
    expect(wake({ result: { task: TASK, chats: [] } }).said.why).toMatch(/no queued request/);
    expect(wake({ result: { task: TASK, asked: 'x', answered: 'y', served: 'z' } }).said.why).toMatch(/already given/);
    for (const o of [{ result: null }, { result: { task: TASK } }]) expect(wake(o).calls).toEqual([]);
  });

  it('attack: Notes that read blank on the second read, or a wall that moved, stop the write', () => {
    const blank = wake({ notes2: '' });
    expect(blank.calls).toEqual([]);
    expect(blank.rc).toBe(1);
    expect(blank.said.why).toMatch(/blank on the second read/);
    const moved = wake({ second: { ...TRUE_WALL, why: 'something else now' } });
    expect(moved.calls).toEqual([]);
    expect(moved.said.why).toMatch(/wall changed/);
  });

  it('the post-run asks for no cap, hands each filed answer to lookup-wake once, and keeps the verdict', () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-postrun-'));
    const wa = path.join(repo, 'wa');
    fs.mkdirSync(path.join(repo, 'scripts'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'monitoring'), { recursive: true });
    fs.mkdirSync(path.join(wa, 'requests'), { recursive: true });
    const calls = path.join(repo, 'calls.jsonl');
    fs.writeFileSync(path.join(repo, 'scripts/whatsapp-sweep.py'), `import json, sys
open(${JSON.stringify(calls)}, "a").write(json.dumps(sys.argv[1:]) + "\\n")
print(json.dumps({"woke": True, "task": "${TASK}", "why": "woken"}) if sys.argv[1] == "lookup-wake" else json.dumps({"chats": []}))
`);
    fs.writeFileSync(path.join(wa, 'requests', 'q1.json'), JSON.stringify({ task: TASK, who: 'Alex Example', days: 90, limit: null }));
    const log = path.join(repo, 'run.log');
    fs.writeFileSync(log, 'start\n');
    const marker = path.join(repo, 'marker');
    fs.writeFileSync(marker, '');
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-scratch-'));
    const env = { ...process.env, SLOT_POSTRUN_REPO: repo, WHATSAPP_LOOKUP_DIR: wa };
    const run = () => spawnSync('bash', [POSTRUN, 'test-job', '0', log, '1', marker, scratch, 'LEAKMARKER', 'BADMARKER'], { env, encoding: 'utf8' });
    expect(run().status).toBe(0);
    fs.writeFileSync(marker, '');
    expect(run().status).toBe(0);                       // a second slot: the answer is already handed over
    const argvs = fs.readFileSync(calls, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(argvs).toEqual([
      ['lookup', '--who', 'Alex Example', '--days', '90'],
      ['lookup-wake', '--task', TASK, '--result', 'q1.json', '--results-dir', path.join(wa, 'results')],
    ]);
    const filed = JSON.parse(fs.readFileSync(path.join(wa, 'results', 'q1.json'), 'utf8'));
    expect(filed.woken).toBeTruthy();
    expect(filed.wake).toMatchObject({ woke: true, why: 'woken' });
  });
});
