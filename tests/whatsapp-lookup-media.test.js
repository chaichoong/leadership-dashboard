// Findings 20261119-agent-dispatch-1367 and 20261122-agent-dispatch-1417 (2 Dec 2026).
// 1367: the WhatsApp lookup skipped every row with no text, so photos and videos never reached the answer,
// and its newest-40 cap cut a 90-day window back to 9 days of one busy chat. Now a media row comes back
// with its type, kind and local file path, and the whole --days window is read, page by page.
// 1417: a queued lookup was answered outside claude, but its task sat behind a TOOL wall nothing woke, and
// the answer was deleted unread 72 hours later. Now the post-run clears that wall when the answer is filed.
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
  const r = spawnSync('python3', [SCRIPT, 'lookup', ...args], { env: { ...process.env, WHATSAPP_DB_PATH: dbPath }, encoding: 'utf8' });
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
    expect(r.chats[0].truncatedNote).toMatch(/--before \d{4}-\d{2}-\d{2}/);
  });

  it('--before reads the stretch older than a date', () => {
    const r = lookup(db(SESSIONS, [['new', 0, 1, 1, 0, null, null], ['older', 0, 20, 1, 0, null, null]]),
      '--who', 'Alex Example', '--days', '30', '--before', new Date(Date.now() - 10 * 86400000).toISOString().slice(0, 10));
    expect(r.chats[0].messages.map((m) => m.text)).toEqual(['older']);
    expect(lookup(db(SESSIONS, []), '--who', 'Alex Example', '--before', 'last week').rc).toBe(2);
  });
});

describe('finding 1417: an answered lookup clears its own wall, and no other', () => {
  const wake = (blocker, woke = 'yes') => {
    const r = spawnSync('python3', ['-c', `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("ws", ${JSON.stringify(SCRIPT)})
ws = importlib.util.module_from_spec(spec); spec.loader.exec_module(ws)
calls = []
class AD:
    def get_task(self, t): return {"id": t}
    def task_view(self, rec): return {"notes": "n"}
    def task_blocker(self, notes): return json.loads(sys.argv[1])
    def wake_blocked(self, task, b, reason, by=""):
        calls.append([task, b["subject"], by]); return sys.argv[2] == "yes"
rc = ws.lookup_wake("recTEST0000000001", "abc.json", ad=AD())
print(json.dumps({"rc": rc, "calls": calls}))
`, JSON.stringify(blocker), woke], { encoding: 'utf8' });
    const lines = r.stdout.trim().split('\n');
    return { said: JSON.parse(lines[0]), ...JSON.parse(lines[lines.length - 1]) };
  };

  it('a TOOL wall naming the WhatsApp lookup is cleared by the post-run that filed the answer', () => {
    const r = wake({ kind: 'TOOL', subject: 'whatsapp-lookup', why: 'WhatsApp lookup queued' });
    expect(r.calls).toEqual([['recTEST0000000001', 'whatsapp-lookup', 'whatsapp-lookup']]);
    expect(r.rc).toBe(0);
  });

  it('a sign-in, a Kevin step or another tool wall on the same task is never touched', () => {
    for (const b of [{ kind: 'SIGN-IN', subject: 'example.com', why: 'whatsapp' }, { kind: 'KEVIN', subject: 'payment', why: '' },
      { kind: 'TOOL', subject: 'gh', why: 'not on PATH' }, null]) {
      const r = wake(b);
      expect(r.calls).toEqual([]);
      expect(r.said.woke).toBe(false);
    }
  });

  it('the post-run asks for no cap and hands each filed answer to lookup-wake once', () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-postrun-'));
    const wa = path.join(repo, 'wa');
    fs.mkdirSync(path.join(repo, 'scripts'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'monitoring'), { recursive: true });
    fs.mkdirSync(path.join(wa, 'requests'), { recursive: true });
    const calls = path.join(repo, 'calls.jsonl');
    fs.writeFileSync(path.join(repo, 'scripts/whatsapp-sweep.py'), `import json, sys
open(${JSON.stringify(calls)}, "a").write(json.dumps(sys.argv[1:]) + "\\n")
print(json.dumps({"chats": [], "woke": True}))
`);
    fs.writeFileSync(path.join(wa, 'requests', 'q1.json'), JSON.stringify({ task: 'recTEST0000000001', who: 'Alex Example', days: 90, limit: null }));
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
      ['lookup-wake', '--task', 'recTEST0000000001', '--result', 'q1.json'],
    ]);
    expect(JSON.parse(fs.readFileSync(path.join(wa, 'results', 'q1.json'), 'utf8')).woken).toBeTruthy();
  });
});
