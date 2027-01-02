// The roy-list gate (Kevin, 20 Nov 2026, approved build recCigVR9IC5dh1Sh).
//
// The tenant chain emails Roy one list of room enquiries every morning. This mode
// is a copy of self-note aimed at the head of property: no recipient can be given,
// the sender is always info@, one email per day key, and a tier-1 word refuses it.
//
// These drive the REAL send_roy_list with the worker replaced by a fake and the
// ledger pointed at a temp file. Roy's address is read from the roster
// (agent-dispatch.py ROY_EMAIL), never written here.
//
// Back-tested 13 Dec 2026 against origin/main (no roy-list mode): every case fails.
import { describe, it, expect } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(root, 'scripts', ['send', 'email'].join('-') + '.py');
const KEY = 'roy-list:2026-12-13';

function run(steps, opts = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'roy-list-'));
    const ledger = path.join(dir, 'roy-lists.jsonl');
    if (opts.rows) fs.writeFileSync(ledger, opts.rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
    const out = execFileSync('python3', ['-c', `
import importlib.util, json, sys
sys.argv = ["sender"]
spec = importlib.util.spec_from_file_location("se", ${JSON.stringify(SCRIPT)})
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
a = json.loads(sys.stdin.read())
m.ROY_LIST_LEDGER = a["ledger"]
calls = []
def fake_worker(url, payload=None):
    calls.append(payload)
    if a.get("failWith"):
        sys.exit(a["failWith"])
    return {"id": "msg-%d" % len(calls)}
m.worker_call = fake_worker
results = []
for s in a["steps"]:
    try:
        results.append(m.send_roy_list(s.get("key", "${KEY}"), s["subject"], s.get("body", "Hi Roy, list")))
    except SystemExit as e:
        results.append({"exit": str(e.code)})
ad = m.dispatch_module()
print(json.dumps({"results": results, "calls": calls, "roy": ad.ROY_EMAIL.strip().lower(),
                  "onRoster": ad.ROY_EMAIL.strip().lower() in ad.HUMANS, "property": m.PROPERTY_SENDER}))
`], { input: JSON.stringify({ ledger, steps, failWith: opts.failWith }), encoding: 'utf8' });
    const parsed = JSON.parse(out.trim());
    parsed.ledger = fs.existsSync(ledger)
        ? fs.readFileSync(ledger, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
    return parsed;
}

describe('send-email roy-list', () => {
    it("sends only to Roy's roster address, from info@", () => {
        const r = run([{ subject: 'Room enquiries: 13 Dec 2026 (1 new, 2 waiting)' }]);
        expect(r.onRoster).toBe(true);
        expect(r.calls).toHaveLength(1);
        expect(r.calls[0].to).toBe(r.roy);
        expect(r.calls[0].from).toBe(r.property);
        expect(r.property).toMatch(/^info@/);
        expect(r.results[0].sent).toBe(KEY);
        expect(r.ledger.map((row) => row.event)).toEqual(['intent', 'sent']);
    });

    it('offers no way to name a recipient', () => {
        const p = spawnSync('python3', [SCRIPT, 'roy-list', '--key', KEY, '--subject', 'Room enquiries: x',
            '--to', 'someone@example.com', '--dry-run'], { input: 'body', encoding: 'utf8' });
        expect(p.status).not.toBe(0);
        expect(p.stderr).toMatch(/unrecognized arguments: --to/);
    });

    it('refuses a wrong subject prefix, a wrong key and an empty body', () => {
        const r = run([
            { subject: 'Invoice overdue' },
            { subject: 'Room enquiries: x', key: 'anything' },
            { subject: 'Room enquiries: x', body: '  ' },
        ]);
        expect(r.results[0].exit).toMatch(/opens with 'Room enquiries:'/);
        expect(r.results[1].exit).toMatch(/roy-list:YYYY-MM-DD/);
        expect(r.results[2].exit).toMatch(/empty list/);
        expect(r.calls).toEqual([]);
    });

    it('never sends the same day twice', () => {
        const r = run([{ subject: 'Room enquiries: a' }, { subject: 'Room enquiries: a' }]);
        expect(r.calls).toHaveLength(1);
        expect(r.results[1].skipped).toBe(KEY);
    });

    it('refuses a tier-1 word', () => {
        const r = run([{ subject: 'Room enquiries: a', body: 'Hi Roy, the bailiff and the county court judgment' }]);
        expect(r.results[0].exit).toMatch(/tier-1/);
        expect(r.calls).toEqual([]);
    });

    it('refuses a day whose send died half way, and retries one the worker refused', () => {
        const died = run([{ subject: 'Room enquiries: a' }], { rows: [{ key: KEY, ts: 't', event: 'intent' }] });
        expect(died.results[0].exit).toMatch(/Check info@'s Sent first/);
        expect(died.calls).toEqual([]);

        const refused = run([{ subject: 'Room enquiries: a' }], { failWith: 'ERROR: worker 500: down' });
        expect(refused.results[0].exit).toMatch(/worker 500/);
        expect(refused.ledger.map((row) => row.event)).toEqual(['intent', 'failed']);

        const retry = run([{ subject: 'Room enquiries: a' }], {
            rows: [{ key: KEY, ts: 't', event: 'intent' }, { key: KEY, ts: 't', event: 'failed' }],
        });
        expect(retry.results[0].sent).toBe(KEY);
    });
});
