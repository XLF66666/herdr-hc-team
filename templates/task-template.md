# Task template — copy and adapt

Assign with: `node scripts/team.mjs assign <lane> <this-file>`
Keep the body short. The assign command adds `[from:lead] TASK <id>`, the report path and the
STATUS rule automatically if you leave them out.

```md
Goal: <one sentence — the outcome, not the steps>
Decision level: reversible            # or "hard-to-undo" — then add "User confirmation: <quote + when>"
Plan:
- <approach bullet 1>
- <approach bullet 2>
Own: <files/dirs this lane may change, comma separated> (e.g. app/main.py, tests/**)
Done when: <one shell command that passes in your worktree; verify reruns it> (e.g. pytest -q)
Report: <repo>-team/reports/<task-id>.md — start with RESULT / UNVERIFIED, end with STATUS: done|blocked|failed — <one line>
```

`Own` and `Done when` are machine-checked: `assign` stores them with the task (plus the base commit
the lane branch starts from), and `verify <lane>` (also run automatically by `accept <lane>` for a
pass) fails if changed files fall outside `Own` — committed on the lane branch or still in the
worktree — or the `Done when` command exits non-zero. Paths may be files, directories, or globs
(`tests/**`, `src/*.ts`). `Done when` runs through the system shell (cmd.exe on Windows, `sh` on
Unix): keep it cross-shell or use `node -e "..."`. If a step really cannot be automated, say so in
the task and use `accept --force --note "why checked manually"` after checking yourself.

Good example:

```md
Goal: Add an `X-Request-Id` header to every API response and test it.
Decision level: reversible
Plan:
- Read app/main.py middleware and tests/test_health.py first.
- Add middleware that reuses an incoming header or generates a UUID4.
- Add tests for reuse and generation.
Own: app/main.py, tests/test_request_id.py
Done when: lock run --owner api -- pytest -q
Report: E:\lab-platform-team\reports\api-req-id.md — start with RESULT / UNVERIFIED, end with STATUS: done|blocked|failed — <one line>
```

Hard-to-undo example header:

```md
Decision level: hard-to-undo
User confirmation: "yes, drop the legacy export endpoint" — chat 2026-12-28
```

Hard-to-undo tasks are also audit-gated: an independent `auditor` lane reviews the result and
writes `AUDIT: PASS`; the lead records it with `accept <auditor> --audit-of <task-id>` before
accepting the target lane as pass.

Auditor task header (reviewer/auditor lanes stay read-only — no `Own` files):

```md
Goal: independently audit <task-id>
Audit of: <task-id>
Plan:
- Inspect the target worktree diff and task/report files; rerun its Done when command.
Done when: <command you rerun to verify, or leave out to skip the check>
```