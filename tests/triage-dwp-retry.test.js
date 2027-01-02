// Every inbox triage slot replays the DWP retry file (finding 20261118-agent-dispatch-1353, task
// rec0D9orcFuQmb8I6, Kevin 19 Nov 2026).
//
// A Universal Credit or DWP letter whose tenancy record failed waits in dwp_notice.py's retry file. Until this
// build nothing ran `dwp_notice.py retry`, so a failed record waited for ever. The runner now replays it after
// the claude run, writes the JSON to $SCRATCH (never $LOG: it carries subjects, and a failed row's "error"
// would trip slot-postrun's marker) and logs ONE counts-only line.
//
// The behaviour tests cut the real block out of scripts/inbound-triage-run.sh and run it with bash, with REPO
// pointing at a temp folder whose scripts/dwp_notice.py runs the REAL module with Airtable swapped out at the
// function level. Every name, record id and message id below is invented.
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdtempSync, mkdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPTS = resolve(ROOT, 'scripts');
const runnerSrc = readFileSync(resolve(SCRIPTS, 'inbound-triage-run.sh'), 'utf8');

function block() {
  const start = runnerSrc.indexOf('# >>> DWP RETRY');
  const end = runnerSrc.indexOf('# <<< DWP RETRY');
  if (start < 0 || end < 0) throw new Error('the DWP RETRY block is missing from the runner');
  return runnerSrc.slice(start, end);
}

describe('the runner calls the retry', () => {
  it('runs dwp_notice.py retry after the claude run and before slot-postrun.sh', () => {
    const claude = runnerSrc.indexOf('"$CLAUDE" -p');
    const retry = runnerSrc.indexOf('dwp_notice.py" retry');
    const postrun = runnerSrc.indexOf('"$REPO/scripts/slot-postrun.sh"');
    expect(claude).toBeGreaterThan(0);
    expect(retry).toBeGreaterThan(claude);
    expect(postrun).toBeGreaterThan(retry);
    expect(runnerSrc.indexOf('RC=$?')).toBeLessThan(retry);   // claude's rc is kept before the retry runs
  });

  it('keeps the retry JSON out of the log and never touches RC', () => {
    const b = block();
    expect(b).toMatch(/dwp_notice\.py" retry > "\$__DWP_OUT" 2>> "\$LOG"/);
    expect(b).toMatch(/__DWP_OUT="\$SCRATCH\/dwp-retry\.json"/);
    expect(b).not.toMatch(/dwp_notice\.py" retry[^\n]*>> "\$LOG" 2>&1/);
    expect(b).not.toMatch(/^\s*RC=/m);
    expect(b).toMatch(/\|\| true\s*$/);
  });
});

// The stand-in dwp_notice.py: the real module, Airtable faked, plus `seed` to queue one failed record.
const WRAPPER = `
import json, os, re, sys
from datetime import date
sys.path.insert(0, ${JSON.stringify(SCRIPTS)})
import dwp_notice as d
rc = d._rc()
TENANCIES, TENANTS = [], []
def tenant(tid, name):
    TENANTS.append({"id": tid, "fields": {rc.TN["name"]: name}})
def tenancy(tyid, ids):
    TENANCIES.append({"id": tyid, "fields": {rc.TY["tenants"]: ids, rc.TY["tenantStatus"]: ["Active"]}})
for i in range(24):
    tenant("recTNFILL%08d" % i, "Pat Filler%s" % chr(65 + i)); tenancy("recTYFILL%08d" % i, ["recTNFILL%08d" % i])
tenant("recTNALDER0000001", "Jo Alder"); tenancy("recTYALDER0000001", ["recTNALDER0000001"])
def fetch_all(table, params=None):
    return list(TENANCIES) if table == rc.T_TENANCIES else list(TENANTS)
def api(method, path, payload=None, params=None):
    if os.environ.get("FAKE_AIRTABLE_DOWN"):
        raise RuntimeError("Airtable POST comments 503: service unavailable")
    if method == "GET":
        return {"comments": []}
    return {"id": "comX1"}
d.fetch_all, d._api = fetch_all, api
if sys.argv[1:] == ["seed"]:
    body = ("Payment reference: Alder\\nWe received your application for direct rent payments for Jo Alder.\\n"
            "Your application has been approved and your payment is being set up.")
    subj = "Universal Credit Direct Payment Arrangement started"
    snd = "donotreply@universal-credit.service.gov.uk"
    ctx = {"sender": snd, "subject": subj, "internalDate": 1763000000000, "dwp": d.cache_entry(subj, body, snd)}
    try:
        d.record_from_triage("m1", ctx, date(2026, 11, 19))
    except d.RecordError:
        pass
    sys.exit(0)
sys.exit(d.main(sys.argv[1:]))
`;

function setup() {
  const box = mkdtempSync(join(tmpdir(), 'dwp-retry-'));
  mkdirSync(join(box, 'repo/scripts'), { recursive: true });
  mkdirSync(join(box, 'scratch'));
  writeFileSync(join(box, 'repo/scripts/dwp_notice.py'), WRAPPER);
  const env = {
    ...process.env, REPO: join(box, 'repo'), SCRATCH: join(box, 'scratch'), LOG: join(box, 'slot.log'),
    DWP_NOTICE_LEDGER: join(box, 'ledger.jsonl'), DWP_NOTICE_RETRY: join(box, 'retry.json'),
    INBOUND_TRIAGE_DIR: join(box, 'triage'),
  };
  return { box, env };
}

function seed(env) {
  const r = spawnSync('/usr/bin/python3', [join(env.REPO, 'scripts/dwp_notice.py'), 'seed'],
    { env: { ...env, FAKE_AIRTABLE_DOWN: '1' }, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(r.stderr);
}

// Runs the runner's own block, then a line after it, as the slot would carry on.
function runBlock(env) {
  const r = spawnSync('bash', ['-c', `set -u\n${block()}\necho "SLOT CARRIES ON"`], { env, encoding: 'utf8' });
  const log = existsSync(env.LOG) ? readFileSync(env.LOG, 'utf8') : '';
  return { status: r.status, stdout: r.stdout, log };
}

const queued = (env) => (existsSync(env.DWP_NOTICE_RETRY)
  ? Object.keys(JSON.parse(readFileSync(env.DWP_NOTICE_RETRY, 'utf8'))) : []);

describe('the retry step in a slot', () => {
  it('nothing queued: one line, queued=0', () => {
    const { env } = setup();
    const r = runBlock(env);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('SLOT CARRIES ON');
    expect(r.log.trim()).toBe('DWP RETRY: rc=0, queued=0, recorded=0, STILL QUEUED=0');
  });

  it('a failed record stays queued while Airtable is down, then the next slot records it and the file empties', () => {
    const { env } = setup();
    seed(env);
    expect(queued(env)).toEqual(['m1']);

    const down = runBlock({ ...env, FAKE_AIRTABLE_DOWN: '1' });
    expect(down.status).toBe(0);
    expect(down.stdout).toContain('SLOT CARRIES ON');
    expect(down.log).toContain('DWP RETRY: rc=1, queued=1, recorded=0, STILL QUEUED=1');
    expect(down.log).not.toContain('"error"');                // slot-postrun's marker never fires on it
    expect(down.log).not.toContain('Direct Payment');         // no subject reaches the log
    expect(queued(env)).toEqual(['m1']);

    const up = runBlock(env);
    expect(up.log.trim().split('\n').pop()).toBe('DWP RETRY: rc=0, queued=1, recorded=1, STILL QUEUED=0');
    expect(queued(env)).toEqual([]);
  });

  it('an unreadable retry file says NOT CHECKED and the slot still completes', () => {
    const { env } = setup();
    writeFileSync(env.DWP_NOTICE_RETRY, 'not json {');
    const r = runBlock(env);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('SLOT CARRIES ON');
    expect(r.log).toMatch(/DWP RETRY: NOT CHECKED \(could not read the result\), rc=2/);
    expect(r.log).not.toContain('"error"');
  });
});
