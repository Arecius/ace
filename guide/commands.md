# Commands

[← Back to the README](../README.md)

| Command                                                                    | What it does                                                                              |
| -------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `ace up [-w <workspace>] [service ...] [--branch repo:branch] [--build] [--variant <name>] [--set NAME=value] [--seed-strategy reflink\|overlay\|copy] [-f] [--json]` | Create the workspace if needed, clone and copy what is missing, start, run startup tasks. `--build` builds images even when an identical build exists. Seeds the volumes ace.yaml marks with `seed` that the workspace lacks; `-f` lets a full copy stop the source's service. |
| `ace stop [service ...] [-w <workspace>] [--json]`                         | Stop containers.                                                                          |
| `ace down [-w <workspace>] [--volumes] [--force] [--rmi local] [--json]`                           | Remove containers and networks; keep data volumes unless `--volumes` (`-v`).              |
| `ace status [-w <workspace>] [--json]`                                     | Show the state of each service. `ace ps` is the same.                                     |
| `ace logs [service] [--tail <count>] [--follow] [--raw] [-w <workspace>] [--json]` | Show logs, pretty-printed; `--raw` as written. |
| `ace restart [service ...] [-w <workspace>] [--json]`                      | Restart containers.                                                                       |
| `ace start [service ...] [-w <workspace>]`                                 | Start in the foreground.                                                                  |
| `ace open [endpoint] [--print] [-w <workspace>] [--json]`                  | Open an endpoint, or print its URL.                                                       |
| `ace run [task] [--shards <n>] [--no-wait] [-w <workspace>] [--json] [-- args...]` | List the tasks, or run one; a task with a `parallel` block runs in shards. `--no-wait` starts without waiting for the machine's slots. |
| `ace exec [-w <workspace>] [--json] <service> command [args...]`           | Run a command in a running service. Everything after the service is the command's.        |
| `ace workspace create <name> [--branch repo:branch] [--json]`              | Create a named workspace without starting it.                                             |
| `ace workspace list [--json]`                                              | List `default` and the named workspaces and the state of their stacks. Also `ls`.         |
| `ace workspace path <name>`                                                | Print a workspace's folder.                                                               |
| `ace workspace remove <name> [--delete-data] [--discard-source] [--yes]`   | Remove a named workspace. Also `rm`, with `-v` for `--delete-data` and `-f` for `--yes`.  |
| `ace workspace prune [--volumes] [-a] [-f]`                                | Remove this project's stacks whose folder is gone, and those with no container whose owner Ace cannot tell (listed apart); `--volumes` deletes their volumes, `-a` their built images. |
| `ace plan up [service ...] [--json]`                                       | Show what `ace up` would clone, copy and start, with the ports.                           |
| `ace plan task <task> [--json]`                                            | Show what a task would run.                                                               |
| `ace deploy <environment> <version\|branch> [--raw] [--json] [-- args...]` | Run the project's deploy script for that published commit.                                |
| `ace plan deploy <environment> <version\|branch> [--json] [-- args...]`    | Show what `ace deploy` would do, as of the last fetch.                                    |
| `ace deploys [environment] [--json]`                                       | List what was deployed, newest first, from `origin`; with an environment, run its status script. |
| `ace ops [environment] [--json]`                                           | List the ops tasks of every environment, or of one.                                       |
| `ace ops <environment> <task> [--yes] [--json] [-- args...]`               | Run one of the project's own scripts from the checkout as it is now.                      |
| `ace plan ops <environment> <task> [--yes] [--json] [-- args...]`          | Show what `ace ops` would run.                                                            |
| `ace help deploy <environment> [--json]`                                   | Print the help in the headers of the environment's scripts.                               |
| `ace help ops <environment> <task> [--json]`                               | Print the help in the header of the task's script.                                        |
| `ace doctor [--json]`                                                      | Report tools, workspaces, orphan stacks and bad markers, and warn about scripts with no help. |
| `ace skill install [--json]`                                               | Install the Ace skill for Claude Code and Codex.                                          |
| `ace slots [--json]`                                                       | Show the machine's CPUs that heavy tasks and shards hold, and which runs hold them.       |
| `ace images prune [--legacy] [--dry-run] [--json]`                                                | Remove this project's built images that no container uses; this checkout's default workspace stays.  |
| `ace volume import --from <project> [--map old=new] [--move] [--dry-run] [-f] [-w <workspace>] [--json]` | Copy the volumes of a stack that ran before Ace into this workspace's own; `--move` deletes each old one once its copy checks out. See [Volumes](volumes.md#bringing-data-from-a-stack-that-ran-before-ace). |

Docker's spellings work too: `ace --version`, `--format json` for `--json`, `ace ps`, `workspace ls`
and `workspace rm`.

`ace compose <command> [args...]` runs any `docker compose` command on the workspace's stack (`ace
compose images`, `ace compose build`, `ace compose exec web sh`): Ace adds the project name, files
and environment, the terminal goes to Compose, and the exit code is Compose's. Compose's own options
before the command (`-p`, `-f`) are refused, so it cannot reach another stack. It skips Ace's own
checks (a live task run does not stop `ace compose down`): prefer the Ace command where one exists.
Variables from your shell don't reach Compose (`X=1 ace compose up -d` ignores `X`): Ace hands it
only its own, the project's `variables` and the running stack's variant; set one with `ace up --set`.

`--quiet` works on every command. `--json` prints one envelope (`schemaVersion`, `invocationId`,
`operation`, `projectId`, `workspace`, `result`, `report`) instead of readable output.

### Errors in `--json`

The envelope's `schemaVersion` is `2`. When a command fails, `result.errors` is a list of objects.
Each has an `id`, the identifier, and may have more fields that say what the error is about:

```json
{ "success": false, "errors": [{ "id": "service_unknown" }] }
{ "success": false, "errors": [{ "id": "stack_task_running", "task": "test" }] }
{ "success": false, "errors": [{ "id": "variant_mismatch", "running": "none", "asked": "debug" }] }
```

A script reads `errors[].id` and the named fields; it never splits a string. The same objects appear
wherever the data names an error: the `errors` of a shard, `checks[].error` of `ace plan deploy`,
`wouldRefuse` of `ace plan ops`, `problem` and `problems` of `ace volume import`, and the `rejected`
events on standard error. In `ace doctor`, a workspace's `isolation` is the word `"ok"` or a list of
these objects, and a tool's `message` is the tool's own text or one of these objects.

Version 1 printed each error as one string: `"service_unknown"`, `"stack_task_running:test"`. Check
`schemaVersion` if a script must read both.

What a person reads without `--json` did not change, and neither did the exit codes.

## Output

Every command prints its result on standard output as a few plain lines (a table for `ace status`).

- **Colour carries meaning only**, on a terminal: green is up or done, yellow is on its way or needs
  a look, red failed, dim is detail. `NO_COLOR` turns it off, and it is off when the output is not a
  terminal.
- **Program output can be piped as is.** After `ace logs`, `ace run <task>`, `ace exec` and
  `ace start` Ace adds nothing: what the program writes on standard output stays on standard output,
  its standard error on standard error.
- **Compose's progress lines are shortened** to the service and the step (`✓ web  started`);
  `ace up`, `stop`, `restart` and `down` print them on standard error as each step happens.
- **Logs are pretty-printed** by `ace logs` and `ace start`: a JSON line becomes
  `time  LEVEL  message  key=value …` in local time, other lines stay as written with level words
  such as `ERROR` coloured.
- **`--raw`** shows everything exactly as the programs wrote it.
- **`--json`** puts one envelope on standard output; the programs' output goes to standard error
  untouched, and Ace's progress events go to standard error as JSON lines (a step of Compose is a
  `compose_step` event with the line in `context.line`). Add `--quiet` to silence the events.
- **The working line.** When standard error is a terminal, a command that has printed nothing for a
  moment shows one line there with what it is doing and the seconds so far
  (`⠋ Starting the stack… 3s`). The line is removed before anything else is printed and when the
  command ends, so it never reaches a pipe, a file or `--json`, and it stays away once a task,
  `exec`, `logs` or a script writes its own output.
