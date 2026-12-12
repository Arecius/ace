# When something fails

[← Back to the README](../README.md)

- Errors name the identifier, which tool refused (`git`, `docker`, `docker compose`) and the tool's
  own message. Read that message first.
- With `--json`, each error is an object: `{ "id": "stack_task_running", "task": "test" }`. Read
  `result.errors[].id`. Version 1 of the envelope printed the string `"stack_task_running:test"`;
  see [Errors in `--json`](commands.md#errors-in---json).
- Exit codes: `0` success; `2` the command or the project files are invalid; `3` something else
  refused (a workspace is dirty, a port is taken...); `4` Docker, Compose or a program could not
  run; `5` a task, deploy or ops script failed; `6` cleanup did not finish; `7` a deploy ran but its tag
  did not reach `origin`; `124` timed out; `130` cancelled.
- Every command is safe to run again after an interruption (Ctrl-C, a closed terminal, a crash). It
  continues from what exists.
- `ace up` on a stack that is already running says so, changes nothing and exits 0 (see [Daily use](workspaces.md#daily-use)). Two `ace up` for the **same** workspace started at the very same moment cannot
  see each other: both may call Compose, and Docker can refuse one with a name conflict. Ace looks
  at the containers again then. If the other command's stack is running, it is already up; if not, you get `stack_start_conflict` (exit 3) with Docker's own
  message: run `ace up` again. (In six real rounds of two simultaneous `ace up`, Docker never
  refused either; both succeeded.)
- `ace doctor` is read-only. Inside a project it reports: the Docker, Compose and Git versions; the
  manifest; for each workspace whether its Compose model passes Ace's checks; stacks whose workspace
  folder is gone, with their volumes and the commands that remove them; stacks with no container
  whose owner Ace cannot tell (`ownerUnknown`, with the date of its newest volume or network and a
  pointer to `ace workspace prune`, which lists it and removes it when you say yes; a stack of
  another worktree Git records for the repository, a checkout of its own or one of its workspaces,
  is that worktree's and is not listed while its folder is there); and workspace folders whose marker is unreadable or
  names another workspace; and a workspaces folder other checkouts of the project also use
  (`sharedWorkspaces`). Outside a project it reports only the tools.
