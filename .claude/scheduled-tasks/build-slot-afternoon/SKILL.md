---
name: build-slot-afternoon
description: Second daily build slot (Kevin approved 4 Dec 2026). Does nothing until the merge-gate unit-test retry is live.
---

The afternoon build slot, approved by Kevin Brittain on 4 Dec 2026 ("All of them (five in total) if you think it's going to solve the problem."): two approved builds a day instead of one, once the merge gate re-runs a failed unit test once.

GUARD, FIRST AND ALONE: read ~/Library/CloudStorage/GoogleDrive-kevin@runpreneur.org.uk/My Drive/00 AI Context/Decisions/2026-12-04 Throughput review - five fixes approved, built after the Sunday reset.md. If it has no line starting "FIX 2 LIVE:", stop at once. Change nothing and report nothing. Also stop at once if the weekly all-models percent (mcp__ccd_session_mgmt__get_usage) plus 7 x days left to the reset is 100 or more: the robots need that allowance.

Otherwise, do exactly what the morning build slot does: read ~/.claude/scheduled-tasks/build-slot/SKILL.md and follow it in full, in ~/Projects/leadership-dashboard under its CLAUDE.md. That means its own open build PR first, never two builds at once, and up to 60 minutes. If the morning slot's build is still running (its worktree has commits in the last hour, or its PR is mid-merge), stop without building.