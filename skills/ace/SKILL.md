---
name: ace
description: "Run a project's Docker Compose stack with Ace: one stack per Git worktree, a second copy of the stack on another branch, parallel work without port clashes, and the project's declared tasks (tests, migrations, consoles). Use it in a repository with an ace.yaml, or when asked to set one up from a Compose file; to start, stop or inspect services and read logs and URLs; and to work in named workspaces with `ace up -w <name>`. Ace finds the project from the current directory; no project selector is needed."
---

# Ace skill

Ace is a command-line tool for Docker Compose projects. One command, `ace up`, starts a project's
stack. `ace up -w <name>` starts a second copy of the project, on its own Git branch, with its own
containers and ports. Ace needs **Docker with Compose**; without it only a few read-only commands
work. Ace keeps no state between runs: every command reads `ace.yaml`, the folders, Git and Docker.
The one runtime exception: heavy tasks and shards share a slot folder that says only what running
Ace processes hold now (no durations, no history).

## When to use it

- The repository has an `ace.yaml` at its root (or you are asked to add one).
- You are asked to start, stop, inspect or restart the project's services, run its tests or
  migrations, or work on two branches at the same time.

Run `ace` from any folder inside the project. It finds `ace.yaml` by walking up from the current
directory. Inside a named workspace's folder it uses that workspace without `-w`.

## Setting a project up

A project that has a Compose file starts in the folder of that file:

```sh
ace plan init   # the ace.yaml it would write, and the Compose lines it asks you to change
ace init        # write it; it never edits the Compose file or overwrites an ace.yaml
```

Without a terminal, no volume is copied into new workspaces unless you say so: `--seed all`,
`--seed none` or `--seed <volume>,...`. Ask the user which; a copy of a large database is expensive.

Make the edits it prints, commit them and `ace.yaml` (a named workspace is a worktree of the commit
you are on), then `ace up`. Read [setup](references/setup.md) before writing or changing `ace.yaml`:
it points to the Compose files and rejects unknown keys.

## Daily commands

The commands that act on a stack take `-w <workspace>`; for `ace exec` it goes before the service.

| Command                                      | What it does                                                          |
| -------------------------------------------- | --------------------------------------------------------------------- |
| `ace up [service ...]`                       | Start what is missing, wait until ready, run startup tasks            |
| `ace status`                                 | Services, URLs of what runs, share tunnels                            |
| `ace logs [service] [--tail <n>] [--follow]` | Logs; 200 lines by default                                            |
| `ace restart [service ...]`                  | Restart containers                                                    |
| `ace stop [service ...]`                     | Stop containers                                                       |
| `ace down`                                   | Remove containers and networks; `--volumes` also deletes the data     |
| `ace open [endpoint] --print`                | The URL of the endpoint in this workspace                             |
| `ace run`                                    | List the project's declared tasks                                     |
| `ace run <task> [-- args...]`                | Run one; words after `--` reach a task that takes arguments           |
| `ace exec <service> command [args...]`       | A command in a running service                                        |
| `ace compose <command> [args...]`            | Any `docker compose` command on this stack, where Ace has none        |
| `ace plan up`, `ace plan task <task>`        | What would happen, without doing it                                   |
| `ace doctor`                                 | Read-only report: tools, `ace.yaml`, workspaces, what was left behind |

Use a declared task for tests, migrations and consoles when there is one. A task that prints
`waiting for a machine slot` is taking its turn, not hanging.

## Named workspaces

```sh
ace up -w feature             # ../<project id>-workspaces/feature, a worktree on branch ace/feature
                              # (below a repository's top: ../<repository>-workspaces/feature,
                              # a worktree of the whole repository)
ace run test -w feature
ace open -w feature --print   # its own URL
ace workspace list
ace workspace remove feature
```

- A new workspace is a worktree of the commit you are on, so commit first. Inside its folder,
  commands use it without `-w`; `-w default` is the main checkout.
- `workspace remove` refuses, and removes nothing, when the workspace has uncommitted or unpublished
  work (`--discard-source` to override), or data volumes (`--delete-data`), and it never removes
  `default`. Without `--yes` it asks to confirm; with no terminal it fails with
  `confirmation_required` (exit 2). It leaves the Git branch and says which one. Do not pass those
  flags without the user's say-so; they delete work.
- Ports are kept while a workspace's containers exist and may change after `ace down`. Always
  read the URL with `ace open --print` rather than assuming a port.

## Results and exit codes

Use `--json` when you parse the result (one envelope on standard output); add `--quiet` to silence
progress events. Interactive tasks cannot be used with `--json`. Exit codes: `0` ok, `2` invalid
command or project files, `3` something refused, `4` Docker/Compose/program could not run, `5` a
task, deploy or ops script failed, `6` cleanup incomplete, `7` deploy tag not pushed, `124` timeout, `130` cancelled.

The envelope is `schemaVersion: 2`: `schemaVersion`, `invocationId`, `projectId`, `workspace`,
`operation`, `result`, `report`. `result` is `{ "success": true, "data": ... }` or
`{ "success": false, "errors": [...] }`. Each error is an object: `id` is the identifier, and the
other fields say what it is about, by name.

```json
{"success":false,"errors":[{"id":"service_unknown"}]}
{"success":false,"errors":[{"id":"stack_task_running","task":"test"}]}
{"success":false,"errors":[{"id":"variant_mismatch","running":"none","asked":"debug"}]}
```

Read `errors[].id` to know what failed; never split a string. Identifiers elsewhere in the data
(a shard's `errors`, a deploy plan's `checks[].error`, `wouldRefuse` of `ace plan ops`, `problem`
and `problems` of `ace volume import`, and in `ace doctor` the manifest `error`, a workspace's
`isolation` when it is not `"ok"`, a bad marker's `error`) are the same objects. Version 1 printed
each error as one string, `"id"` or `"id:data"`.

`report` also lists what a command changed besides what it names (the shared proxy, another
workspace's services, a branch checked out, snapshots deleted), with `--quiet` too; the fields are
in [commands](references/commands.md#changes-in-report).

## When a command fails

1. Read the output: it names the identifier, the tool that refused (`git`, `docker`,
   `docker compose`) and the tool's own message. Fix what the message says.
2. Run the command again. Every command is safe to re-run after an interruption and continues from
   what exists.
3. `ace up` saying "already up" means no container was changed: use `ace status`, `ace restart` or
   `ace open`. When it also says a definition changed (`data.definitionChanged`: `services`,
   `command`), only that command applies it; `ace restart` does not. `stack_start_conflict` means two `ace up` for the same workspace ran
   at the same moment and Docker refused a name: run it once more.
4. `ace doctor` reports the tool versions, the manifest, the isolation checks of each workspace,
   stacks whose workspace folder is gone (with the command that removes their containers and
   network; their volumes are listed with them, and their `deleteDataCommand` deletes data), stacks
   with no container whose owner is unknown (under `ownerUnknown`; never those of another worktree
   of the repository whose folder is there) and workspace folders with a bad marker.

## What not to do

- Do not run bare `docker` or `docker compose` commands against Ace stacks to start, stop or remove
  them; use `ace`. (Reading with `docker ps` or `docker logs` is fine.)
- Do not edit or delete the `.ace/` folder of a workspace; do not move a workspace folder by hand.
  Use `ace workspace remove`.
- Do not delete a workspace folder yourself: its stack keeps running (`ace doctor` lists it under
  `orphans`, with its volumes and two commands). Its `deleteDataCommand` deletes data, so ask the
  user before running it; once its containers are gone, the stack is listed under `ownerUnknown`.
- Do not add Compose content or helper files for Ace; do not search for Compose files: they are
  listed in `compose.files`.
- Do not pass `--delete-data` or `--discard-source` unasked.

## Read when

- [setup](references/setup.md): writing or changing `ace.yaml`, or the Compose file for it.
- [commands](references/commands.md): a command or option not shown above, volume seeding or import.
- [workspaces](references/workspaces.md): creating, pruning or troubleshooting workspaces.
- [proxy](references/proxy.md): `.localhost` domains, the shared proxy, cookies between copies.
- [sharing](references/sharing.md): publishing an endpoint on the internet with `ace share`.
- [debugging](references/debugging.md): breakpoints and debugger ports with `ace debug`.
- [heavy-tasks](references/heavy-tasks.md): tasks in shards, CPU and memory limits, waiting for slots.
- [builds](references/builds.md): a stale or rebuilt image, image and build cache cleanup.
- [deploy-and-ops](references/deploy-and-ops.md): `ace deploy`, `ace deploys` and `ace ops`.
- [cleanup](references/cleanup.md): timeouts, Ctrl-C, `cleanup_incomplete`, files written by root.
