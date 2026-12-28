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
Own: <files/dirs this lane may change> (branch: team/<prefix>-<lane>)
Done when: <exact command or observable check>
Report: <repo>-team/reports/<task-id>.md — start with RESULT / UNVERIFIED, end with STATUS: done|blocked|failed — <one line>
```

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