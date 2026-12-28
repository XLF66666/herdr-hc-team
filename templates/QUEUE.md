# Task queue — {{TEAM_NAME}}

Lead maintains this file. One line per task: id, lane, state (queued / assigned / done / blocked).

| Task ID | Lane | State | Notes |
|---|---|---|---|
| _(empty)_ | | | |

Assign a task:

```bash
node {{SCRIPT_PATH}} assign <lane> <task-file>
```

Rules: one active task per lane at a time; a lane must report `STATUS:` before the next task;
if blocked, answer with `send` or reassign.