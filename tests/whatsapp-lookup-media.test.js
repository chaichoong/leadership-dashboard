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
