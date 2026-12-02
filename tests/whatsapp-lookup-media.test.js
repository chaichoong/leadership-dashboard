// A MESSAGE WITH NO TEXT IS STILL A MESSAGE, AND A CAP IS NOT A WINDOW
// (finding 20261119-agent-dispatch-1367). On 19 Nov 2026 Kevin asked an agent to find the WhatsApp
// messages with photos or videos about a property. `lookup` skipped every row with no ZTEXT, so 8 of the
// 40 rows it read vanished, and `--limit 40` turned a 90-day window into 9 days of one busy chat — so the
// answer read as "nothing was said" and the task stood behind a TOOL wall for 11.9 days.
// These run the REAL lookup against a throwaway database with WhatsApp's table layout, never Kevin's
// chats. Nothing is sent, drafted or marked, and no network door is opened.
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(root, 'scripts/whatsapp-sweep.py');

// The full layout: ZWAMESSAGE carries ZMESSAGETYPE and the media lives in ZWAMEDIAITEM, joined on ZMESSAGE.
function db(sessions, messages, media, withMedia = true) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-media-'));
  const p = path.join(dir, 'ChatStorage.sqlite');
  execFileSync('python3', ['-c', `
import sqlite3, json, sys, time
a = json.loads(sys.stdin.read())
c = sqlite3.connect(${JSON.stringify(p)})
c.executescript("""CREATE TABLE ZWACHATSESSION (Z_PK INTEGER PRIMARY KEY, ZCONTACTJID TEXT, ZPARTNERNAME TEXT);
CREATE TABLE ZWAGROUPMEMBER (Z_PK INTEGER PRIMARY KEY, ZCONTACTNAME TEXT, ZMEMBERJID TEXT);
CREATE TABLE ZWAMESSAGE (Z_PK INTEGER PRIMARY KEY, ZTEXT TEXT, ZISFROMME INTEGER, ZMESSAGEDATE REAL, ZCHATSESSION INTEGER, ZGROUPMEMBER INTEGER, ZMESSAGETYPE INTEGER);""")
if a["withMedia"]:
    c.executescript("CREATE TABLE ZWAMEDIAITEM (Z_PK INTEGER PRIMARY KEY, ZMESSAGE INTEGER, ZMEDIALOCALPATH TEXT, ZVCARDSTRING TEXT, ZTITLE TEXT);")
now = time.time() - 978307200
for s in a["s"]: c.execute("INSERT INTO ZWACHATSESSION VALUES (?,?,?)", s)
for m in a["m"]:
    c.execute("INSERT INTO ZWAMESSAGE (Z_PK, ZTEXT, ZISFROMME, ZMESSAGEDATE, ZCHATSESSION, ZGROUPMEMBER, ZMESSAGETYPE) VALUES (?,?,?,?,?,NULL,?)",
              (m[0], m[1], m[2], now - m[3] * 86400, m[4], m[5]))
if a["withMedia"]:
    for x in a["media"]:
        c.execute("INSERT INTO ZWAMEDIAITEM (ZMESSAGE, ZMEDIALOCALPATH, ZVCARDSTRING, ZTITLE) VALUES (?,?,?,?)", x)
c.commit()
`], { input: JSON.stringify({ s: sessions, m: messages, media, withMedia }) });
  return p;
}

function lookup(dbPath, ...args) {
  try {
    const out = execFileSync('python3', [SCRIPT, 'lookup', ...args],
                             { env: { ...process.env, WHATSAPP_DB_PATH: dbPath }, encoding: 'utf8' });
    return { rc: 0, ...JSON.parse(out) };
  } catch (e) {
    return { rc: e.status, ...JSON.parse(e.stdout) };
  }
}

const SESSIONS = [[1, '447700900777@s.whatsapp.net', 'Jordan Fixture']];
// id, text, fromMe, daysAgo, chat, type. Type 0 is text; the photo and the video rows carry no text at all.
const MESSAGES = [
  [1, 'The gutter is leaking again', 0, 3, 1, 0],
  [2, null, 0, 3, 1, 1],
  [3, null, 0, 2, 1, 2],
  [4, 'Thanks, I will send someone', 1, 1, 1, 0],
];
const MEDIA = [
  [2, '/Message/Media/447700900777/2/gutter.jpg', 'image/jpeg', 'gutter.jpg'],
  [3, '/Message/Media/447700900777/3/roof.mp4', 'video/mp4', 'roof.mp4'],
];

describe('WhatsApp lookup returns media messages', () => {
  it('lists the photo and the video with their kind and the file WhatsApp holds them at', () => {
    const r = lookup(db(SESSIONS, MESSAGES, MEDIA), '--who', 'Jordan Fixture');
    expect(r.rc).toBe(0);
    expect(r.chats).toHaveLength(1);
    const msgs = r.chats[0].messages;
    expect(msgs).toHaveLength(4);                              // nothing is skipped for having no text
    const photo = msgs.find(m => (m.mediaPath || '').endsWith('gutter.jpg'));
    const video = msgs.find(m => (m.mediaPath || '').endsWith('roof.mp4'));
    expect(photo, 'the photo message').toBeTruthy();
    expect(photo.kind).toBe('image/jpeg');
    expect(photo.mediaTitle).toBe('gutter.jpg');
    expect(video, 'the video message').toBeTruthy();
    expect(video.kind).toBe('video/mp4');
    // A text message is unchanged: no kind, no media keys.
    const text = msgs.find(m => m.text === 'The gutter is leaking again');
    expect(text.kind).toBeUndefined();
    expect(text.mediaPath).toBeUndefined();
    expect(r.mediaNote).toBeUndefined();
  });

  it('says NOT CHECKED, never "no media", when the database holds no media table', () => {
    const r = lookup(db(SESSIONS, MESSAGES, MEDIA, false), '--who', 'Jordan Fixture');
    expect(r.rc).toBe(0);
    expect(r.chats[0].messages).toHaveLength(4);
    expect(r.mediaNote).toMatch(/^NOT CHECKED/);
    expect(r.chats[0].messages.filter(m => m.mediaPath === 'NOT CHECKED')).toHaveLength(2);
  });

  it('says a chat that filled the cap was not read to the end of the window, with the date it reached', () => {
    const many = [];
    for (let i = 0; i < 12; i++) many.push([i + 1, `message ${i}`, 0, i + 1, 1, 0]);
    const r = lookup(db(SESSIONS, many, []), '--who', 'Jordan Fixture', '--days', '90', '--limit', '5');
    expect(r.rc).toBe(0);
    const chat = r.chats[0];
    expect(chat.messages).toHaveLength(5);
    expect(chat.truncated).toBe(true);
    expect(chat.readBackTo).toMatch(/^\d{4}-\d{2}-\d{2}/);
    expect(chat.truncatedNote).toMatch(/not the whole 90 days/);
  });

  it('reads the whole window when it fits, and says nothing about truncation', () => {
    const r = lookup(db(SESSIONS, MESSAGES, MEDIA), '--who', 'Jordan Fixture', '--days', '90');
    expect(r.chats[0].truncated).toBeUndefined();
    expect(r.chats[0].truncatedNote).toBeUndefined();
  });
});

// THE SAME BUG WAS IN chat_context TOO (round 2 of PR #1056, found by the second reviewer). That query was
// copied from the old lookup and kept its `if not r["text"]: continue`, so the ten messages of context around
// a candidate dropped every photo, voice note and video in them — the very fault the lookup was fixed for,
// one function away. Driven through the real chat_context against the same throwaway database.
describe('the context around a candidate keeps its media messages', () => {
  function context(dbPath) {
    const code = `
import json, sqlite3, sys
sys.path.insert(0, ${JSON.stringify(path.join(root, 'scripts'))})
import importlib.util
spec = importlib.util.spec_from_file_location("ws", ${JSON.stringify(SCRIPT)})
ws = importlib.util.module_from_spec(spec); spec.loader.exec_module(ws)
conn = sqlite3.connect(${JSON.stringify(dbPath)})
conn.row_factory = sqlite3.Row
print(json.dumps(ws.chat_context(conn, 1, 10 ** 12)))
`;
    return JSON.parse(execFileSync('python3', ['-c', code], { encoding: 'utf8', timeout: 60000 })
      .trim().split('\n').pop());
  }

  // Two of the fixture rows share a timestamp, so nothing here depends on the order between them.
  it('lists the photo and the video as messages, with their kind, instead of dropping them', () => {
    const rows = context(db(SESSIONS, MESSAGES, MEDIA));
    expect(rows).toHaveLength(4);                       // all four, not the two that carry text
    expect(rows.map(r => r.text).sort()).toEqual(['', '', 'Thanks, I will send someone', 'The gutter is leaking again']);
    const kinds = rows.filter(r => r.kind).map(r => r.kind).sort();
    expect(kinds).toEqual(['no text (message type 1)', 'no text (message type 2)']);
    for (const r of rows) expect(Boolean(r.kind)).toBe(r.text === '');
  });

  it('a text message reads exactly as it did before, with no kind on it', () => {
    const rows = context(db(SESSIONS, MESSAGES, MEDIA));
    const theirs = rows.find(r => r.text === 'The gutter is leaking again');
    expect(theirs).toEqual({ from: 'Jordan Fixture', at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
                             text: 'The gutter is leaking again' });
    expect(rows.find(r => r.text === 'Thanks, I will send someone').from).toBe('kevin');
  });
});
