# Ops tasks

[← Back to the README](../README.md)

Instead of typing Ansible or SSH lines by hand, you run `ace ops homelab backup`. Ace gives you the
verb, the listing, the plan and the help; your script owns how it reaches the server. Ace does not
connect to anything itself, and it keeps no record that a task ran: no file, no tag, no push.

```sh
ace ops                              # every environment with its tasks
ace ops homelab                      # the tasks of one environment
ace help ops homelab backup          # what the task does, from its script's header
ace plan ops homelab backup          # what would run; nothing runs
ace ops homelab backup               # asks, then runs it
ace ops homelab backup --yes -- --full
```

## Declaring tasks

Tasks go under the environment:

```yaml
deploy:
  homelab:
    script: scripts/deploy-homelab.sh
    environmentFiles: [.env.deploy]
    ops:
      backup:
        script: scripts/ops/backup.sh
        timeoutSeconds: 3600
      logs:
        script: scripts/ops/logs.sh
        readOnly: true
      disk:
        argv: [ssh, server, df, -h]
        summary: Show the disk use of the server.
        readOnly: true
```

| Field            | Default | Meaning                                                                                                                  |
| ---------------- | ------- | ------------------------------------------------------------------------------------------------------------------------ |
| `script`, `argv` | none    | Exactly one. A `script` is a relative path with no `..` segment; `argv` runs as written.                                  |
| `summary`        | none    | One line, on an `argv` task only (`ops_summary_invalid` on a `script`, whose summary comes from its header).             |
| `readOnly`       | `false` | A read-only task never asks for confirmation.                                                                            |
| `timeoutSeconds` | `600`   | At most `86400`. A task following output ends at this deadline too, so give it a long one.                               |

A task uses its environment's `environmentFiles`; there is no list per task. An `ops` block does not
change what `ace deploy` requires of the environment, so it still needs its `script` or `argv`.

## How a task runs

From the primary checkout as it is now, like a status script: no clean-tree
check, no ref, no worktree, no fetch. With a `repository`, from that repository's checkout. From a
named workspace it still runs on the primary checkout, and listings and plans read the same files
the run would use. It starts the way a deploy script does, through `/bin/sh` with its own shebang.
The script gets the host environment, the environment files, `ACE_DEPLOY_ENV`, `ACE_OPS_TASK` and
`ACE_PROJECT_ROOT`. Arguments after `--` are appended. Values from environment files never appear in
Ace's own output; what your script prints is its own.

Its standard input is your terminal. When standard input, standard output and standard error are all
the terminal, and there is no `--json`, the script takes Ace's place as the foreground job, exactly as
if you had typed it: it can `read` an answer, follow a log, or run a program that prompts on
`/dev/tty`, such as `ssh` or `sudo` asking for a password, and it sees a terminal on its output.
Ctrl-C goes straight to the script and its children, and Ace exits `130` whatever the script does
about it.

With `--json`, or when you redirect either stream, the output passes through Ace untouched: on
standard error with `--json`, with standard output carrying the envelope alone. If Ace's own output
goes away, the rest of it is dropped and the task runs to its end. The script then runs in a session
of its own: it can still `read` standard input, but `/dev/tty` does not open, so a program that
prompts there fails. Use keys or an SSH agent for such a run. The same holds without a terminal, or
when Ace itself was started in the background.

## Confirmation

A task that is not `readOnly` asks `Run backup on homelab? [y/N]` on a terminal.
`y` or `yes`, in any case, runs it; anything else stops it with `ops_declined` and runs nothing.
`--yes` skips the question. With no terminal, or with `--json`, and no `--yes`, it is refused with
`ops_confirmation_required`. `--yes` on a read-only task is accepted and does nothing.

## Refusals

Refusals come before the question, so nobody confirms a task that cannot start, in this order:

| Refused when                                                                 | Identifier                                                                                                                                                              |
| ---------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The environment or the task is not declared.                                 | `ops_environment_unknown`, `ops_task_unknown`                                                                                                                           |
| The script is missing, no regular file, or you cannot read and run it.       | `ops_script_missing`, `ops_script_not_executable`                                                                                                                       |
| An environment file or a variable cannot be used, by the rules of a deploy.  | `ops_environment_file_missing`, `ops_environment_file_unreadable`, `ops_environment_file_malformed`, `ops_environment_refused`, `ops_environment_value_refused`          |
| A task on a terminal has no usable temporary folder.                         | `ops_temp_folder_unusable`                                                                                                                                              |
| The task is not read-only and nobody can confirm it.                         | `ops_confirmation_required`                                                                                                                                             |

## Exit codes

A script that fails is `ops_failed`, exit `5`, with its exit code. A timeout is `operation_timeout`,
exit `124`, and Ctrl-C or a closed terminal is `operation_cancelled`, exit `130`. Each ends the script
and whatever it left running: `SIGTERM`, then `SIGKILL` after five seconds. A process that left the
script's process group, such as a daemon, is its own. A script that succeeds may leave a background
process running on purpose. `Ctrl-Z` on a task stops it for good: it ends as a failure.

## Planning

`ace plan ops <environment> <task> [-- args]` shows the command, the summary, whether it is
read-only, the environment file names and variable names, the timeout and what this very command
would do about the question: ask, not ask, or, with `--json` or no terminal and no `--yes`, be refused
with `ops_confirmation_required`. That last one is reported and the plan still exits `0`. A plan runs
nothing, and a plan that would be refused by a check shows every reason. Listings and plans take
`--json`.
Listings need no Docker, no network and no environment files.

## Help in a script's header

A script documents itself in the first comment block after the shebang, starting with
`# ace: <one-line summary>`:

```sh
#!/usr/bin/env bash
# ace: Back up the database and settings to the server.
#
# Usage: ace ops homelab backup -- [--full]
# Needs DEPLOY_HOST in .env.deploy.
```

The `# ace:` line is the line right after the shebang, or line one when there is none. A blank line
there, or an empty summary, means no help. The block ends at the first line that is not a `#` comment,
so any language with `#` comments works. Line endings may be CRLF, terminal control characters are
removed from what is printed, and a binary, unreadable or non-UTF-8 script simply has no help.

`ace help ops <environment> <task>` prints that header, or the `summary:` of an `argv` task, and
`ace help deploy <environment>` prints the deploy script's header and its status script's. Both read
the file in the current checkout, run nothing, read no environment file and need neither Docker nor
the network. `ace ops` shows the summary. `ace doctor` warns, without failing, about each declared
deploy, status or ops script with no header or that cannot be read, and each `argv` task with no
`summary:`.
