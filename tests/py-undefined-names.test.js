import { describe, it, expect } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CHECK = resolve(ROOT, 'tests/helpers/py_undefined_names.py');

// 13-14 Sep 2026: PR #399 deleted the INTRO_LOCAL constant from
// scripts/content-engine/render.py and left its four uses in intro_clip().
// Python raises NameError only when that function RUNS, so every long-episode
// render died one clip at a time ("render FAILED for 2057 Full.insv: name
// 'INTRO_LOCAL' is not defined") while the module imported cleanly, its
// selftest stayed green, and the publisher held three approved episodes
// behind the day that could not render. Two days of publishing lost, no alarm.
//
// This is the static half of that lesson: a name a module reads and never
// binds anywhere is a bug in waiting, whatever the tests happen to call.
// Back-tested against the #399 version of render.py, which reports
// ["INTRO_LOCAL"]; the repaired file reports [].
const ESTATE_SCRIPTS = [
  // 23 Dec 2026: deletes re-imported bank transactions (approved build rec3hrP7jaG36Xv5k)
  'scripts/delete-reimport-duplicates.py',
  'scripts/content-engine/render.py',
  // 2 Dec 2026: the brain page check, run inside the daily estate-drift job
  'scripts/brain-pages-check.py',
  // 20 Nov 2026: the build lane (an approved Build card gets built), run by the hand-back runs and the build slot
  'scripts/build-lane.py',
  // 13 Nov 2026: the clause a slot's "run OK" line carries, called from slot-postrun.sh
  'scripts/slot-tally.py',
  // 18 Nov 2026: the WhatsApp lookup slot-postrun.sh runs outside claude (finding 20261011-agent-dispatch-834)
  'scripts/whatsapp-sweep.py',
  'scripts/padel-emails.py',
  // 18 Nov 2026: the scorecard every agent chat opens with (UserPromptSubmit hook)
  'scripts/agent-scorecard.py',
  // 15 Oct 2026: the "Is the AI team healthy?" verdict, judged on the estate-status pass
  'scripts/ai_team_health.py',
  'scripts/first_time_approval.py',
  'scripts/session_handbacks.py',
  'scripts/key-register.py',
  // 21 Nov 2026: the sourcing search through eBay's Browse API (approved build recDPkv36UXe8QDD9)
  'scripts/ebay-search.py',
  // 22 Nov 2026: Freeform boards into the brain inbox, third half of the nightly apple-notes-bridge job
  'scripts/freeform-bridge.py',
  // 27 Nov 2026: a pen-drawn square on a Freeform board becomes a task (approved build)
  'scripts/freeform_actions.py',
  // 2 Dec 2026: Kevin's recent notes, one file per agent, built by agent-dispatch.py queue (PR 1061)
  'scripts/kevin_notes.py',
  // 1 Jan 2027: the one email contract, home of the room enquiry rule (approved build recOGFYwu0YZUiy3B)
  'scripts/agent_email_format.py',
  'scripts/approval_evidence.py',
  'scripts/adobe_sign_link.py',
  'scripts/calendar-write.py',
  'scripts/send-email.py',
  // 2 Dec 2026: Pingen layout pre-flight, run by send-letter.py prepare before any upload
  'scripts/letter_preflight.py',
  'scripts/send-letter.py',
  'scripts/rent_plans.py',
  'scripts/rent_cap.py',
  'scripts/text_check.py',
  'scripts/rent_form_chase.py',
  'scripts/rent_proof_of_residency.py',
  'scripts/tenant-link.py',
  'scripts/built_inventory.py',
  'scripts/sync-master-plan.py',
  'scripts/content-engine/publish.py',
  'scripts/content-engine/watch.py',
  'scripts/content-engine/approval.py',
  'scripts/content-engine/content_report.py',
  'scripts/content-engine/runpreneur_sync.py',
  'scripts/content-engine/youtube_studio.py',
  'scripts/content-engine/youtube_ads.py',
  'scripts/content-engine/facebook_share.py',
  // 24 Sep 2026: PR #545 left a second run_pending in platform_copy.py reading UNFILLED, which the same PR had removed;
  // the last definition wins in Python, so the night's copy step would have died with NameError behind `|| echo`
  'scripts/content-engine/platform_copy.py',
  'scripts/content-engine/spotify.py',
  'scripts/content-engine/qa.py',
  'scripts/content-engine/thumbnail.py',
  'scripts/agent-dispatch.py',
  'scripts/standing_holds.py',
  'scripts/certificate_watch.py',
  // 11 Nov 2026: the preferred list and the SOURCING card check
  'scripts/preferred-list.py',
  'scripts/agent_sourcing_format.py',
  'scripts/reroute-roy-admin.py',
  'scripts/secret_redact.py',
  'scripts/merge_card.py',
  'scripts/merge-approved.py',
  'scripts/fixer-merge.py',
  // 15 Nov 2026: the second reviewer fixer-merge.py asks before it merges
  'scripts/fixer-review.py',
  'scripts/handback-poll.py',
  'scripts/session-keepalive.py',
  'scripts/signin_hold.py',
  'scripts/secret-copy-guard.py',
  'scripts/create-agent-task.py',
  'scripts/job-queue.py',
  'scripts/estate-status.py',
  'scripts/findings.py',
  'scripts/loop-health.py',
  'scripts/drift-scan.py',
  'scripts/airtable-read.py',
  'scripts/transcripts-for-day.py',
  'scripts/build-reference-map.py',
  'scripts/agent-accuracy-report.py',
  'scripts/utilita-balance.py',
  'scripts/payment-run.py',
  'scripts/tenant-leads.py',
  'scripts/rent-check.py',
  'scripts/rent_new_tenant.py',
  'scripts/rent_form_plan.py',
  'scripts/send-text.py',
  'scripts/tenancy-record.py',
  // 19 Nov 2026: a DWP notice reaches the tenancy record in code, called from every triage act and note
  // (finding 20261118-agent-dispatch-1353)
  'scripts/dwp_notice.py',
  'scripts/inbound-triage.py',
  'scripts/cost-record.py',
  'scripts/rent_signed_check.py',
  'scripts/rent_roy_email.py',
  'scripts/roy-assistant.py',
  'scripts/roy_mail.py',
  'scripts/private-name-guard.py',
  'scripts/host-move.py',
  'scripts/magic-battery.py',
  'scripts/mac-nudge.py',
  // 22 Dec 2026: the phone doors' Claude sign-in, run hourly by mac-guard.sh
  'scripts/claude-login-watch.py',
  'scripts/home-battery.py',
  'scripts/uk-gigs.py',
  'scripts/sport-calendar.py',
  'scripts/merge-pr.py',
  // 2 Dec 2026: the one place gh is found for an unattended run (finding 20261128-agent-dispatch-1483)
  'scripts/tool_path.py',
  'scripts/merge-guard.py',
  'scripts/affected-pages.py',
  'scripts/rework-rate.py',
  'scripts/brain_vault.py',
  'scripts/drive-auth-check.py',
  'scripts/agent-estate-drift.py',
];

describe('estate scripts read no name they never bind', () => {
  const out = JSON.parse(execFileSync('python3', [CHECK, ...ESTATE_SCRIPTS], { cwd: ROOT, encoding: 'utf8' }));
  for (const f of ESTATE_SCRIPTS) {
    it(`${f} binds every name it reads`, () => {
      expect(out[f], `${f} reads these names but never defines them`).toEqual([]);
    });
  }

  it('control: the checker sees a deleted constant (the #399 shape)', () => {
    const d = mkdtempSync(join(tmpdir(), 'undef-'));
    const p = join(d, 'broken.py');
    writeFileSync(p, 'import os\ndef f():\n    return os.path.join(INTRO_LOCAL, "x")\n');
    const r = JSON.parse(execFileSync('python3', [CHECK, p], { encoding: 'utf8' }));
    expect(r[p]).toEqual(['INTRO_LOCAL']);
  });
});

describe('content engine scripts define each top-level function once', () => {
  // the second definition silently replaces the first (platform_copy.run_pending, 24 Sep 2026)
  const out = JSON.parse(execFileSync('python3', ['-c', `
import ast, collections, glob, json
res = {}
for f in sorted(glob.glob("scripts/content-engine/*.py")):
    c = collections.Counter(n.name for n in ast.parse(open(f).read()).body if isinstance(n, (ast.FunctionDef, ast.ClassDef)))
    res[f] = sorted(k for k, v in c.items() if v > 1)
print(json.dumps(res))
`], { cwd: ROOT, encoding: 'utf8' }));
  it('no duplicate top-level def', () => {
    expect(Object.entries(out).filter(([, d]) => d.length)).toEqual([]);
  });
});
