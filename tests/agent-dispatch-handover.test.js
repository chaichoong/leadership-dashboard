import { readFileSync } from 'node:fs';  // not `cat`: agent-dispatch.py passed execFileSync's 1 MB buffer on 1 Dec 2026
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DISPATCH = resolve(ROOT, 'scripts/agent-dispatch.py');

// 20260819-agent-dispatch-238.
//
// `route` accepts the 17 agent records only. `escalate` always means Kevin.
// So an APPROVED action of the form "reassign this to Mica" had no command that
// could carry it out: the approval stood, nothing moved, and the task came back
// round the queue every run. `handover` is that exit.
//
// The real cmd_handover runs with patch_task and get_task swapped for
// recorders, so no Airtable call happens and the assertions are against the
// payload the script would really send.
function handover({ to, reason = '', notes = '' }) {
  const script = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location('ad', ${JSON.stringify(DISPATCH)})
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
captured = {}
m.get_task = lambda tid: {"id": tid, "fields": {m.AF["notes"]: ${JSON.stringify(notes)}}}
def fake_patch(tid, fields):
    captured['task'] = tid
    captured['fields'] = fields
    return {}
m.patch_task = fake_patch
class A: pass
a = A(); a.task = 'recTEST'; a.to = ${JSON.stringify(to)}; a.reason = ${JSON.stringify(reason)}
try:
    m.cmd_handover(a)
    err = ''
except SystemExit as e:
    err = str(e)
print('@@@' + json.dumps({
    'captured': captured, 'error': err,
    'fieldMap': {k: v for k, v in m.AF.items()},
    'humans': m.HUMANS,
}))
`;
  const out = execFileSync('python3', ['-c', script], { encoding: 'utf8' });
  const parsed = JSON.parse(out.slice(out.indexOf('@@@') + 3));
  return { ...parsed, refused: Boolean(parsed.error) };
}

// Applies the real handover patch to a task record, then runs the real
// agent-linked test cmd_queue uses. A fields-only assertion would pass even if
// the filter changed shape underneath it.
function agentLinkedAfterHandover(to) {
  const script = `
import importlib.util, json
spec = importlib.util.spec_from_file_location('ad', ${JSON.stringify(DISPATCH)})
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
AGENT = "recQkO6BA4w5zqwZ4"
rec = {"id": "recTEST", "fields": {
    m.AF["name"]: "T",
    m.AF["teamMember"]: [{"id": AGENT}],
    m.AF["sentForApprovalBy"]: [{"id": AGENT}],
    m.AF["approvalOutcome"]: {"name": "Approved as-is"},
}}
m.get_task = lambda tid: rec
def fake_patch(tid, fields):
    for k, v in fields.items():
        rec["fields"][k] = v
    return {}
m.patch_task = fake_patch
class A: pass
a = A(); a.task = 'recTEST'; a.to = ${JSON.stringify(to)}; a.reason = ''
m.cmd_handover(a)
t = m.task_view(rec)
linked = (any(i in m.AGENTS for i in t["teamMemberIds"])
          or any(i in m.AGENTS for i in t["sentForApprovalByIds"]))
print('@@@' + json.dumps({"linked": linked}))
`;
  const out = execFileSync('python3', ['-c', script], { encoding: 'utf8' });
  return JSON.parse(out.slice(out.indexOf('@@@') + 3)).linked;
}

// 15 Sep 2026. Handing a task to someone who ALREADY holds it re-linked them,
// appended another note and re-emailed the work. The Task Manager counted
// Roy-held tickets as stuck every slot, so rec72wof6bUtaEKqJ and
// rec4kMUqLpQ0NlHAC each collected 34 handovers and nine more tickets 28-31.
function handoverAlreadyHeld(to, rec) {
  const script = `
import importlib.util, json, io, contextlib
spec = importlib.util.spec_from_file_location('ad', ${JSON.stringify(DISPATCH)})
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
captured = {}
m.get_task = lambda tid: {"id": tid, "fields": {m.AF["teamMember"]: [{"id": ${JSON.stringify(rec)}}],
                                                 m.AF["notes"]: "[10 Aug 2026 — agent-dispatch] Handed over to Roy Lavin"}}
def fake_patch(tid, fields):
    captured['fields'] = fields
    return {}
m.patch_task = fake_patch
import subprocess
sent = []
m.subprocess.run = lambda *a, **k: sent.append(a) or type('R', (), {'returncode': 0})()
class A: pass
a = A(); a.task = 'recTEST'; a.to = ${JSON.stringify(to)}; a.reason = 'again'
buf = io.StringIO()
with contextlib.redirect_stdout(buf):
    m.cmd_handover(a)
print('@@@' + json.dumps({'captured': captured, 'emails': len(sent),
                          'printed': json.loads(buf.getvalue().strip().splitlines()[-1])}))
`;
  const out = execFileSync('python3', ['-c', script], { encoding: 'utf8' });
  return JSON.parse(out.slice(out.indexOf('@@@') + 3));
}

describe('agent-dispatch handover', () => {
  it('is idempotent: a task the person already holds is reported, with nothing written and nothing sent', () => {
    const r = handoverAlreadyHeld('roy.lavin1978@gmail.com', 'reclbdjfVev3bqNHS');
    expect(r.captured, 'a second handover PATCHed the task again').toEqual({});
    expect(r.emails, 'Roy was emailed the same work again').toBe(0);
    expect(r.printed.alreadyHeld).toBe(true);
    expect(r.printed.name).toBe('Roy Lavin');
  });

  it('points Team Member and Assignee at the named human', () => {
    const r = handover({ to: 'micaa.work@gmail.com', reason: 'Kevin approved reassignment' });
    expect(r.refused, r.error).toBe(false);
    expect(r.captured.fields[r.fieldMap.teamMember]).toEqual([r.humans['micaa.work@gmail.com'].rec]);
    expect(r.captured.fields[r.fieldMap.assignee]).toEqual({ email: 'micaa.work@gmail.com' });
  });

  it('clears the agent link, or the task is worked again tomorrow', () => {
    const r = handover({ to: 'micaa.work@gmail.com' });
    const link = r.captured.fields[r.fieldMap.teamMember];
    expect(link).toHaveLength(1);
    expect(link[0]).toBe(r.humans['micaa.work@gmail.com'].rec);
  });

  // Ericamae left on 17 Sep 2026 (Team Members recEvm9wgsEnoNVZh: Active=false,
  // Status=Offboarded). Her HUMANS entry is gone, so a handover to her is
  // refused like any address that is not on the team, and nothing is written.
  it('refuses Ericamae, who left on 17 Sep 2026', () => {
    const r = handover({ to: 'atentaerica@gmail.com' });
    expect(Object.keys(r.humans)).not.toContain('atentaerica@gmail.com');
    expect(r.refused, 'a task was handed to someone who has left').toBe(true);
    expect(r.captured.fields, 'a refused handover still patched Airtable').toBeUndefined();
  });

  // 20260823-agent-dispatch-324. Team Member alone is NOT the agent population.
  // cmd_queue keeps a task if EITHER Team Member or Sent For Approval By points
  // at an agent, so clearing one of the two left the handover cosmetic:
  // rec79mCohnwb2PmpE came back into the worklist every single run, with Mica's
  // name on the task and an agent working it anyway.
  it('clears Sent For Approval By as well, which is the half that was missed', () => {
    const r = handover({ to: 'micaa.work@gmail.com' });
    expect(r.captured.fields[r.fieldMap.sentForApprovalBy],
      'the task stays in the queue agent-linked population for ever').toEqual([]);
  });

  it('clears the standing approval, so a re-route cannot re-execute it', () => {
    const r = handover({ to: 'micaa.work@gmail.com' });
    expect(r.captured.fields).toHaveProperty(r.fieldMap.approvalOutcome, null);
  });

  it('actually drops out of the agent-linked filter after the patch', () => {
    // Asserting the filter, not just the fields — the fields only matter
    // because of what cmd_queue does with them.
    const stillLinked = agentLinkedAfterHandover('micaa.work@gmail.com');
    expect(stillLinked, 'handed-over task is still agent-linked').toBe(false);
  });

  it('does NOT mark the task Completed — it changed hands, it is not done', () => {
    const r = handover({ to: 'micaa.work@gmail.com' });
    expect(Object.keys(r.captured.fields)).not.toContain(r.fieldMap.status);
    expect(Object.keys(r.captured.fields)).not.toContain(r.fieldMap.completion);
  });

  it('records who handed it over and why, without overwriting existing notes', () => {
    const r = handover({ to: 'micaa.work@gmail.com', reason: 'needs a phone call', notes: 'Kevin wrote this.' });
    const written = r.captured.fields[r.fieldMap.notes];
    expect(written).toContain('Kevin wrote this.');
    expect(written).toContain('Mica Albovias');
    expect(written).toContain('needs a phone call');
  });

  it('refuses an address that is not on the team, rather than writing it', () => {
    // Airtable accepts an unknown email without complaint, so the task would
    // point at nobody and look assigned.
    const r = handover({ to: 'someone@example.com' });
    expect(r.refused, 'an unknown address was written to a real task').toBe(true);
    expect(r.captured.fields, 'a refused handover still patched Airtable').toBeUndefined();
    expect(r.error).toMatch(/micaa\.work@gmail\.com/);
  });

  it('refuses an agent record ID — handover is for humans, route is for agents', () => {
    const r = handover({ to: 'recAnfU9fEaK8hFtk' });
    expect(r.refused).toBe(true);
  });

  it('is case-insensitive about the address, since Airtable is not consistent', () => {
    const r = handover({ to: 'Micaa.Work@Gmail.com' });
    expect(r.refused, r.error).toBe(false);
  });

  it('verify knows the handover kind, so handed-over work does not alarm', () => {
    const src = readFileSync(DISPATCH, 'utf8');
    const verify = src.slice(src.indexOf('def cmd_verify('));
    expect(verify, 'verify would report a handover as an unfinished action')
      .toMatch(/elif kind == "handover":/);
    // And it must check the human landed, not just accept the claim.
    expect(verify).toMatch(/HUMANS\.get\(to\)/);
  });

  it('the subcommand is wired into the parser and the dispatch table', () => {
    const help = execFileSync('python3', [DISPATCH, '--help'], { encoding: 'utf8' });
    expect(help).toContain('handover');
  });
});
