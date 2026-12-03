// A test never writes the estate's real state folders (14 Nov 2026).
//
// Real code paths a test can reach (a keep-open, a filed status update, a verify, a block) append to
// the dispatcher's carry-out ledger through agent-dispatch.py's own ledger_append, at
// ~/knowledge-os/logs/agent-dispatch/carryout-intent.jsonl. That ledger decides which tasks rest and
// which are woken, so a test row in it is a real task woken (or a fake one listed) on Kevin's board.
// (Until 15 Nov 2026 the create gate's fold wrote there too; the rest fingerprint retired that.) agent-dispatch.py reads AGENT_DISPATCH_DIR at import; this sets it to a
// fresh temp folder in every test file, so every Python child a test starts with the inherited
// environment (`{ ...process.env }` or no env at all) writes there. A test that passes its own env
// without process.env must set it itself. merge-approved.py's MERGE_APPROVED_DIR gets the same, and so
// does fixer-review.py's FIXER_REVIEW_DIR (15 Nov 2026), whose records decide what the fixer may merge.
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

process.env.AGENT_DISPATCH_DIR = mkdtempSync(join(tmpdir(), 'od-test-agent-dispatch-'));
process.env.MERGE_APPROVED_DIR = mkdtempSync(join(tmpdir(), 'od-test-merge-approved-'));
process.env.FIXER_REVIEW_DIR = mkdtempSync(join(tmpdir(), 'od-test-fixer-review-'));
// The Content Engine's ledger, approvals and publishing state (3 Dec 2026, finding
// 20261203-phase-3-1559): a test stubbed approval.load_state and not approval.save_state, so its
// fixture episode landed in the live approvals.json and the hourly sync worked it every run.
// watch.py reads CONTENT_ENGINE_DIR at import and every other path there derives from it.
process.env.CONTENT_ENGINE_DIR = mkdtempSync(join(tmpdir(), 'od-test-content-engine-'));
