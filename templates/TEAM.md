# Team rulebook — {{TEAM_NAME}}

You are part of a small coding team running on **Herdr (herdr-app) + herdr-core (`hc`)**.

- Team name: **{{TEAM_NAME}}**
- Main repository: `{{REPO}}`
- Team files: `{{WT_ROOT}}` (tasks, reports, lock, worktrees)
- Lead: {{LEAD}}
- Worker agent: `{{AGENT}}`
- This file: `{{TEAM_MD}}`

## Lanes

| Lane | Worker | Branch | Worktree |
|---|---|---|---|
{{LANES_TABLE}}

## Worker rules (read every time you start or resume)

1. Work **only** inside your own worktree. Never edit the main repository or another lane's
   worktree. Never switch branches, merge, rebase, push, or delete branches.
2. Do not start other agents. Do not touch other terminals in Herdr. Do not run `hc` commands
   except the report/lock helpers in this file.
3. Messages starting with `[from:lead]` come from the lead. Do exactly that task, then stop.
   Messages can also come as pasted text from `hc send`; treat them as lead messages.
4. For each task: change only the files listed in "Own"; add tests when the task asks; run the
   "Done when" check; write your report to the path given in the task.
5. End your report and your last reply with exactly one status line:

   ```
   STATUS: done — <one line summary>
   STATUS: blocked — <what decision/file/credential you need>
   STATUS: failed — <why>
   ```

   If blocked, stop after saying precisely what you need. Do not loop or retry forever.
6. Run heavy commands (builds, full tests, migrations, installs) through the shared lock so
   two lanes never run heavy jobs at once:

   ```bash
   node {{SCRIPT_PATH}} lock run --owner <your-lane> -- <command...>
   ```

   `lock run` waits nothing: if the lock is held it fails fast and prints the holder. Do a
   different small step, or report `STATUS: blocked — waiting on heavy-job lock` if you cannot
   proceed, then stop.
7. Keep the worktree clean of unrelated edits. List every changed file in the report.
8. Do not commit unless the lead's task explicitly says to commit. Leave changes in the
   worktree on your branch.
9. Never read or write outside your worktree and `{{WT_ROOT}}` tasks/reports.

## Lead rules

1. You own planning, assignment, verification, integration, and the user-facing reply.
   Workers only do the tasks you send.
2. One lead, at most four workers. Lanes are split by file area so parallel work does not collide.
3. Tasks are short: goal, plan, owned files, "done when" command, report path. Archive each task
   with `node {{SCRIPT_PATH}} assign <lane> <task-file>`; do not paste huge documents into a send.
4. While workers run, do useful work yourself. Wait with `hc wait --children all` when workers are
   your hc children (`--ui hc`), or wait lane by lane with
   `node {{SCRIPT_PATH}} wait <lane> --timeout 180` in separate tool calls. Never sleep or poll.
5. **Verify every claim.** A `done` needs: live worker state, `git -C <worktree> diff` limited to
   the owned files, the "done when" command passing (run it yourself if uncertain), and a report
   file ending with `STATUS: done`.
6. Read report files, not full transcripts. `node {{SCRIPT_PATH}} collect` prints one line per lane.
7. Reply to blocked workers with `node {{SCRIPT_PATH}} send <lane> "..."`; interrupt stuck
   workers with `hc interrupt <terminal>` first, then ask what happened.
8. Only the lead integrates. Merge/cherry-pick in the main checkout only when the user allows it.
   Never push without asking.
9. On the user's request to stop: `node {{SCRIPT_PATH}} down`. Worktrees and reports stay.

## Reporting format

Write `{{WT_ROOT}}/reports/<task-id>.md`:

```md
# <task-id> — <lane>

## What changed
- file: one-line description

## Verification
- command: result

## Notes / open questions
- ...

STATUS: done — <one line>
```

## Team commands (lead)

```bash
node {{SCRIPT_PATH}} status
node {{SCRIPT_PATH}} assign <lane> <task-file>
node {{SCRIPT_PATH}} send <lane> "..."
node {{SCRIPT_PATH}} collect
node {{SCRIPT_PATH}} wait <lane> --timeout 180
node {{SCRIPT_PATH}} recover
node {{SCRIPT_PATH}} down --tabs --space
```

`hc` direct commands (lead): `hc ls`, `hc read <t> --lines 60`, `hc send <t> "..."`,
`hc interrupt <t>`, `hc wait <t>`, `hc kill <t>`. Always start agents with `hc run --bg`.