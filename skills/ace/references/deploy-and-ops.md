<!-- Part of the ace skill: ace skill install replaces this file, and removes it once the skill no longer has it. -->

## Deploys

`ace deploy` runs the project's own script for one exact published commit. Ace resolves the ref,
makes the checks, starts the script and pushes one `deploy/` tag to origin; the script owns build,
copy, install, health check and rollback. Ace is not a deployment system: no rollback command, no locks between deploys, no
remote execution. A deploy needs no Docker unless its script does.

```yaml
deploy:
  homelab:
    script: scripts/deploy-homelab.sh # or argv: [...]; exactly one
    status: scripts/deploy-status.sh # optional; run by ace deploys <environment>
    environmentFiles: [.env.deploy] # read from the checkout; gitignored; missing is a refusal
    timeoutSeconds: 3600 # default 3600, at most 86400
    tags: push # default; local keeps the tag in the checkout, off makes none
    # repository: api             # picks the repository when the project declares several
```

- Run `ace plan deploy <environment> <ref>` first. It fetches nothing, runs nothing and reports every
  failed check.
- Refusals, in order: `deploy_environment_unknown`, `deploy_tree_dirty` (untracked files count,
  ignored ones do not), `deploy_fetch_failed`, `deploy_ref_unresolved`, `deploy_tag_differs` (origin
  has that tag at another commit: fetch it or use another ref), `deploy_commit_unpublished` (no branch
  or tag of origin reaches it: push it). `ace deploy` fetches with prune and reads origin's tags;
  `HEAD` is the checked-out commit, and revisions such as `HEAD~1` work. A plan stays offline: a
  `note` on the check says a commit only a local tag reaches is left for deploy to confirm. An
  environment file must be readable (`deploy_environment_file_unreadable`) and hold no NUL
  (`deploy_environment_value_refused`). A branch means `origin/<branch>`, and a local branch that differs from it is
  `deploy_branch_differs` (push or pull). A name that is both a tag and a branch is
  `deploy_ref_ambiguous`: write `refs/tags/<name>` or `origin/<name>`. A declared `repository` path
  must be a Git root of its own (`deploy_repository_missing`), and the folder the deploy runs from
  must exist at the commit (`deploy_folder_missing`). Tags under `deploy/` never publish a commit.
- The script runs on the host, from a temporary detached worktree of the commit in an `ace-deploy-*`
  folder of the temporary folder, so an old version uses its own script; `TMPDIR` moves it
  (`deploy_temp_unavailable`, `deploy_temp_not_executable`). Its stdin is closed. It gets the host environment, then the environment files,
  then `ACE_DEPLOY_ENV`, `ACE_DEPLOY_REF`, `ACE_DEPLOY_COMMIT`, `ACE_DEPLOY_VERSION` and
  `ACE_PROJECT_ROOT`. A variable starting with `LD_` or `DYLD_`, in any case, with a value is refused
  (`deploy_environment_refused`).
- Values from environment files never appear in plan output, `--json`, trace events or warnings.
- Exit `5` with `deploy_failed` is a failed script; `124` a timeout; `130` Ctrl-C.
- When the script has run to an end, on every result, Ace pushes
  `deploy/<environment>/<yyyymmddThhmmssZ, the start time>-<result>` to origin: lightweight, at the
  deployed commit, unforced. This is the only thing Ace pushes, and running `ace deploy` is the
  consent to it; a refusal pushes nothing, and `ace plan deploy` shows the prefix and pushes nothing.
  No local tag is made, but `git fetch` brings these tags into `git tag` lists. The push still runs
  after Ctrl-C or a timeout, within 2 minutes; a second Ctrl-C abandons it. A failed push is
  `deploy_tag_push_failed`, exit `7`, with the command to run by hand; a script's own failure keeps
  its exit code, with this added. A crash pushes no tag. If Ace's own output goes away (a closed
  pipe), the rest of it is dropped and the deploy still runs to its tag and cleanup.
- `tags: local` runs `git tag` in the checkout instead of the push (a failure is `deploy_tag_failed`,
  exit `7`), and `ace deploys` reads those local tags for it; `git push --tags` would publish them.
  `tags: off` makes no tag and lists no history. The plan's `tags` field says which.
- `ace deploys [environment]` reads `git ls-remote --tags origin 'refs/tags/deploy/*'`, never local
  tags, so every machine sees the same history; `deploy_history_unreachable` means origin could not
  be read, with no fallback. Unreadable tag names are skipped and counted.
- `ace deploys <environment>` then runs the `status` script from the checkout as it is now, for at
  most 60 seconds; plain `ace deploys` never does. A failure is a warning on stderr and exit `0`.
  `--json` has `status: { exitCode }`, or null when none is declared.

## Ops tasks

`ace ops` runs a project's own script for a job on a deploy environment, such as a backup. Ace gives
the verb, the listing, the plan and the help; the script owns how it reaches the server. Ace connects
to nothing itself and keeps no record that a task ran: no file, no tag, no push.

```yaml
deploy:
  homelab:
    script: scripts/deploy-homelab.sh
    environmentFiles: [.env.deploy]
    ops:
      backup: # script or argv, exactly one
        script: scripts/ops/backup.sh
        timeoutSeconds: 3600 # default 600, at most 86400
      logs:
        script: scripts/ops/logs.sh
        readOnly: true # never asks; default false
      disk:
        argv: [ssh, server, df, -h]
        summary: Show the disk use of the server. # argv only
        readOnly: true
```

- Before running one, read `ace ops <environment>`, `ace help ops <environment> <task>` and
  `ace plan ops <environment> <task> [-- args]`. None of them runs anything, and the plan reports
  every refusal at once and what that same command would do about the question. Listings and help need no Docker, no network and no environment files.
- A task that is not `readOnly` asks `Run backup on homelab? [y/N]` on a terminal, and anything but
  `y` or `yes` is `ops_declined`. An agent has no terminal: without `--yes` it gets
  `ops_confirmation_required`. Pass `--yes` only when the user asked for that task to run.
- It runs from the primary checkout as it is now, also from a named workspace, and from the
  `repository` of the environment when it has one. There is no clean-tree check, ref, worktree or
  fetch. It takes no `-w`.
- It gets the host environment, the environment's `environmentFiles`, `ACE_DEPLOY_ENV`, `ACE_OPS_TASK`
  and `ACE_PROJECT_ROOT`. Values from the files stay out of Ace's own output. stdin is the terminal;
  output passes through, on stderr with `--json`.
- Refusals, in order, before the question: `ops_environment_unknown`, `ops_task_unknown`,
  `ops_script_missing`, `ops_script_not_executable`, `ops_environment_file_missing`,
  `ops_environment_file_unreadable`, `ops_environment_file_malformed`, `ops_environment_refused`,
  `ops_environment_value_refused`, `ops_temp_folder_unusable` (on a terminal, with no writable
  `TMPDIR`), then `ops_confirmation_required`.
- Exit `5` with `ops_failed` is a failed script; `124` a timeout; `130` Ctrl-C. Each ends the script
  and what it left running in its process group. A script that succeeds may leave a process running.
- With stdin, stdout and stderr all on a terminal and no `--json`, the script is the foreground job,
  so `read` and programs prompting on `/dev/tty` (`ssh`, `sudo`) work. With `--json`, either stream
  redirected, or no terminal, which is an agent's case, `/dev/tty` cannot be opened: use an SSH agent
  or keys.

A script's help is the first comment block after the shebang:

```sh
#!/usr/bin/env bash
# ace: Back up the database and settings to the server.
#
# Usage: ace ops homelab backup -- [--full]
# Needs DEPLOY_HOST in .env.deploy.
```

The `# ace: <summary>` line comes right after the shebang, or on line one with no shebang. The block
ends at the first line that is not a `#` comment, so any language with `#` comments works; without
that first line a script has no help. `ace help deploy <environment>` prints the deploy script's
header and its status script's. `ace doctor` warns, and does not fail, about a deploy, status or ops
script with no header or that cannot be read, and an `argv` task with no `summary:`.
