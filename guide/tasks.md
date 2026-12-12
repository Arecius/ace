# Tasks

[← Back to the README](../README.md)

A task runs one command in a container of one service. Give it **exactly one** of:

- `argv`: the command and its arguments, as a list.
- `script`: a path to a file in the project, such as `bin/seed.sh`. It must be relative, with no
  `..` segment. Ace runs it as written; a name with no folder, `test.sh`, becomes `./test.sh`. Ace
  does not check that the file exists or is executable: the container runs it and reports its own
  error and exit code. Your Compose file must make the file visible in the container, as the [fuller example](examples.md#a-fuller-project)
  does with `./bin:/app/bin:ro`.

| Key                      | Default                                  | Meaning                                                                                                                       |
| ------------------------ | ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `service` (**required**) |                                          | The service the task runs in.                                                                                                 |
| `repository`             | none                                     | The repository its `environmentFiles` are relative to. Needed when the service maps to several.                               |
| `mode`                   | `run`                                    | `run`: a new container (`compose run --rm --no-deps`). `exec`: inside the running service (it must be up).                    |
| `interactive`            | `false`                                  | Attach the terminal. Not allowed with `--json`.                                                                               |
| `requires`               | `[]`                                     | Services started (and waited for) first.                                                                                      |
| `dependsOn`              | `[]`                                     | Tasks run first, once each.                                                                                                   |
| `forwardArgs`            | `append` for `script`, `none` for `argv` | `append` passes the words after `--` to the command.                                                                          |
| `targetedArgv`           | none                                     | For `argv` tasks only: the command used instead of `argv` when arguments are forwarded.                                       |
| `hostFiles`              | none                                     | `readOnly` or `readWrite`: mount the files given after `--`. See [Files from outside the project](#files-from-outside-the-project).|
| `environmentFiles`       | `[]`                                     | Files read into the task's environment, in order.                                                                             |
| `environment`            | `{}`                                     | Variables set for the task. They win over files.                                                                              |
| `timeoutSeconds`         | `600`                                    | Longest run, up to 86400.                                                                                                     |
| `parallel`               | none                                     | Run the task as several shards at once. See [Running a task in shards](#running-a-task-in-shards).                            |
| `cpus`                   | none                                     | CPUs held from the machine pool and enforced on its one-off container. See [Heavy tasks take turns](#heavy-tasks-take-turns). |
| `memory`                 | none                                     | With `cpus`: memory held from the pool and enforced on the one-off container (`2g`).                                          |

The environment reaches the container with `-e KEY=VALUE`.

What happens when a run times out, is cancelled or fails is in
[How a task run is cleaned up](task-cleanup.md).

## Files from outside the project

A task's container sees what the Compose file mounts into its service, usually the project. A
task that works on files from anywhere else on the machine (a download, an export on the desktop)
declares `hostFiles`:

```yaml
tasks:
  import: { service: web, argv: [bin/import], forwardArgs: append, hostFiles: readOnly }
```

```sh
ace run import -- ~/Downloads/customers.csv 2324
```

Each word after `--` that names an existing file or folder outside the project is mounted into the
task's container at the same path, and the command gets its absolute path. A relative path starts
at the folder `ace` was run from. Every other word passes as it is: an id, a flag (a word that
starts with `-` is never read as a path), a path inside the project.

- `readOnly`: the command can read the file. `readWrite`: it can also change or delete it; a
  folder given this way is writable with all it holds.
- Only what is named is mounted: a file's neighbours stay out of the container.
- `ace plan task import -- <files>` shows what would be mounted, under `mounts`, without running.
- `hostFiles` needs a task that takes arguments and runs once in a container of its own: with
  `mode: exec`, `parallel`, or without `forwardArgs: append` it is `task_host_files_invalid`.
- A path with a colon cannot be mounted (`host_file_path_invalid`).

## Running a task in shards

A test suite that grew to hundreds of tests can take long enough that you stop running it. Most of
that time one CPU works while the others wait. Add a `parallel` block to the task, and `ace run test`
starts several copies of it at once, called shards, in the same workspace stack. Each shard is a
one-off container of the task's service with two variables set:

- `ACE_SHARD`: which shard this is, from `1`.
- `ACE_SHARDS`: how many shards run.

Ace does not split the work. Your project decides what each shard runs, usually by test file:

```yaml
tasks:
  test:
    service: app
    script: bin/test.sh
    requires: [db]
    timeoutSeconds: 1800
    parallel:
      shards: auto # or a number from 1 to 64
      max: 6 # the most shards `auto` picks
      cpus: 1.5 # per shard; budgeted, and the container's CPU limit
      memory: 1g # per shard; budgeted, and the container's memory limit
      shardSetup: test:db # runs before each shard
      shardTeardown: test:db-drop # runs after each shard, always
  test:db:
    service: app
    script: bin/create-test-db.sh # a database per shard, named from ACE_SHARD
  test:db-drop:
    service: app
    script: bin/drop-test-db.sh
```

An example `bin/test.sh` that gives each shard every Nth test file:

```sh
#!/bin/sh
set -eu

# Arguments after `--` name the tests to run: run just those.
if [ "$#" -gt 0 ]; then
  exec bin/run-tests "$@"
fi

shard=${ACE_SHARD:-1}
shards=${ACE_SHARDS:-1}
files=$(find tests -name '*_test.*' | sort |
  awk -v k="$shard" -v n="$shards" '(NR - 1) % n == k - 1')

if [ -z "$files" ]; then
  echo "shard $shard of $shards: no test files"
  exit 0
fi

exec bin/run-tests $files
```

With 4 shards, shard 1 takes files 1, 5, 9..., shard 2 takes 2, 6, 10..., and so on. The files are
sorted first, so every shard sees the same list.

### How many shards run

How many shards run, first match wins:

1. `ace run test --shards 3` runs 3.
2. Words after `--` (`ace run test -- tests/cart_test.sh`) run 1 shard, since you named what to run.
3. A number in `shards` runs that many.
4. `auto` runs as many as fit, up to `max`: the machine's pool (see
   [Heavy tasks take turns](#heavy-tasks-take-turns)) divided by `cpus` (and the engine's memory
   divided by `memory`, when set), minus what other Ace runs on this machine hold right now.

To run the suite serially, as before, use `ace run test --shards 1`.

| Key                      | Default | Meaning                                                                                             |
| ------------------------ | ------- | --------------------------------------------------------------------------------------------------- |
| `parallel.shards`        | `auto`  | `auto`, or a number from 1 to 64.                                                                   |
| `parallel.max`           | `4`     | The most shards `auto` picks, 1 to 64.                                                              |
| `parallel.cpus`          | `1`     | CPUs per shard; fractions such as `0.5` are fine. Counted against the machine and set as the limit. |
| `parallel.memory`        | none    | Memory per shard, as Docker writes it (`512m`, `1g`, `1.5GB`). Counted and set as the limit.        |
| `parallel.shardSetup`    | none    | A task run before each shard, with that shard's `ACE_SHARD` and `ACE_SHARDS`.                       |
| `parallel.shardTeardown` | none    | A task run after each shard, with the same variables; it runs after a failure or Ctrl-C too.        |

### Setup and teardown

`shardSetup` and `shardTeardown` name other tasks, as `dependsOn` does (`task_unknown` when the task
is missing, `dependency_cycle` when it leads back). `task_parallel_invalid` refuses a `parallel`
block on an `interactive` task or on one with `mode: exec`, and an `interactive` `shardSetup` or
`shardTeardown`: each shard is a container of its own, and shards run side by side, so none of
them gets the terminal.

### While the shards run

While the shards run:

- **Every line is prefixed with its shard**, `[2/4]`, so the output of all shards can be read
  together.
- **No shard stops the others.** A failing shard does not cancel the rest, so one run shows every
  failure.
- **Ctrl-C or the task timeout ends every shard container and still runs the teardowns**, each
  bounded by its own timeout. Each shard's `timeoutSeconds` counts from when it holds its slots, so
  a shard waiting for other runs is not running out of time; when it comes, the shard's setup or
  task ends and shows as `timed out`, with `operation_timeout`. Ctrl-C also ends shards still
  waiting.
- **Each shard's container gets its CPU and memory limits** through a temporary Compose override for
  that run; your Compose files are not changed.

### Results

At the end Ace prints a table with each shard's result and a total line. A result is one of `ok`,
`failed` (the task exited non-zero), `setup failed`, `teardown failed`, `cancelled` (Ctrl-C) or
`timed out` (the task timeout). The command has one exit code: `0` when every shard passed,
otherwise non-zero with `task_shard_failed` (`124` with `operation_timeout`, `130` after Ctrl-C).
Each shard step that was ended holds its own container name the way a plain task does. After the
teardowns Ace also looks once more for containers of the shards that were ended and removes those
it finds. If one cannot be listed or removed, or a name cannot be held, the shard's errors and the
run's hold `cleanup_incomplete` and the run exits `6`, whatever ended it.
With `--json` the result holds each shard's outcome and how the number of shards was chosen.

If a `dependsOn` task fails, no shard starts. The run still fails with `task_shard_failed`, next to
the task's own error, and its first line says which task failed; with `--json` the shards block has
no results and `notStarted` names that task. Its `count` and `choice` are `null` for `auto`, which
is only worked out once the shards are about to start.

### The shared machine budget

All Ace processes on a machine share one CPU and memory budget, so two workspaces running their
suites at the same time do not both take the whole machine. They share it through a folder,
`$XDG_RUNTIME_DIR/ace/slots` (without that variable, an `ace-slots-<uid>` folder in the temporary
folder; `ACE_SLOTS_DIR` overrides both). Each shard, while it runs, listens on a holder socket
there, named for what it holds, and removes it when it ends; it first binds under a short-lived
binding name and renames it once it listens. If the process is killed first, its socket file stays,
but it counts for nothing, because nobody listens on it any more, and the next Ace run that reads
the folder removes it. An empty `pool.lock` file, which Ace locks for the moment it
takes to count and add a holder, and the folder itself stay. Ace records no durations and no
history of earlier runs.

## Heavy tasks take turns

Several workspaces, worktrees or projects can each start their test suite or end-to-end run at
the same moment, and together they ask more of the machine than it has: every run gets slower, none
finishes sooner, and timeouts and port races follow. Give a heavy task `cpus` (and `memory`, if you
like) and it takes turns with every other heavy run of yours on the machine, whichever project or
workspace started it:

```yaml
tasks:
  e2e:
    service: desktop
    script: bin/e2e.sh
    cpus: 4 # what one run of it really uses, its services included
  build:
    service: app
    argv: [npm, run, build]
    cpus: 2
  lint:
    service: app
    argv: [npm, run, lint] # no cpus: never waits
```

- **The pool** is three quarters of the Docker engine's CPUs (12 of 16), so the stack's own
  services, the desktop and the engine keep room. `ACE_HOST_CPUS=10` sets it for every run started
  from that shell; it is a setting of the machine, so it lives in the environment, not in
  `ace.yaml`. Memory is budgeted only for tasks that declare `memory`, against the engine's memory.
- **What a run holds:** a task with `cpus` holds them while it runs, its `dependsOn` tasks each
  their own while they run. A task with a `parallel` block holds `parallel.cpus` per shard, so a run
  of 4 shards at 3 CPUs holds 12. `cpus` beside `parallel`, or `memory` without `cpus`, is refused
  with `task_cost_invalid`. A task asking for more than the whole pool is refused with
  `slot_request_exceeds_capacity` before it waits.
- **Container limits:** a `mode: run` task gets its declared `cpus` and `memory` as Docker limits
  through a temporary Compose override used only for that run. Shards use `parallel.cpus` and
  `parallel.memory` per container. Long-running service containers keep their Compose settings;
  tasks without `cpus` get no additional limits.
- **Build concurrency:** Ace exports `ACE_TASK_CPUS` as the declared CPUs rounded down, at least
  `1` (per shard for parallel tasks). For example, a shell script can set
  `export CARGO_BUILD_JOBS="$ACE_TASK_CPUS"`. Ace does not set build-tool-specific variables.
  Tasks without a CPU declaration receive no Ace-provided `ACE_TASK_CPUS`.
- **Exec tasks:** `mode: exec` cannot limit an existing shared container. Its `cpus` and `memory`
  remain pool bookkeeping only; `ACE_TASK_CPUS` is still available to size jobs. This preserves
  existing manifests. Use `mode: run` when you need enforced container limits.
- **Count what the run really uses.** A test shard that also starts a database and object storage
  uses more than its test runner: count them all. The pool is only as good as these numbers.
- **A waiting run says so**, on stderr, with who holds the pool:
  `[e2e] waiting for a machine slot: 11 of 12 CPUs held by shop-review/test (4 shards), shop/build`,
  and `[e2e] got a machine slot after 42s` when it starts. Shards show the wait in their table's
  slot-wait column; `--json` carries it as `slotWaits` (per task) or per shard.
- **The timeout starts when the run holds its slots.** Waiting is not running; Ctrl-C ends a wait.
- **`ace run e2e --no-wait`** (or `ACE_NO_WAIT=1` in the environment) starts at once, even over the
  pool. What it holds still counts, so the next runs wait for it.
- **`ace slots`** lists what the pool holds and who holds it: the stack (project and workspace), the
  task, the shard, the CPUs and the process id. A run that was killed holds nothing: the system
  closes its socket, and it drops out of the list.
