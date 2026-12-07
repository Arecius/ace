<!-- Part of the ace skill: ace skill install replaces this file, and removes it once the skill no longer has it. -->

## Tasks in shards

A task with a `parallel` block runs as N shards at once in the same workspace stack, each a one-off
container of the task's service with `ACE_SHARD` (1-based) and `ACE_SHARDS` set. Ace does not split
the work: the project's script picks its share, for example every Nth test file:

```sh
files=$(find tests -name '*_test.*' | sort |
  awk -v k="$ACE_SHARD" -v n="$ACE_SHARDS" '(NR - 1) % n == k - 1')
```

```yaml
tasks:
  test:
    service: app
    script: bin/test.sh
    parallel:
      shards: auto # default; or 1..64
      max: 4 # default; the cap for auto
      cpus: 1 # default; per shard, fractions allowed; budgeted and the container limit
      memory: 1g # optional; per shard, Docker size; budgeted and the container limit
      shardSetup: test:db # optional task run before each shard
      shardTeardown: test:db-drop # optional task run after each shard, also after failure or cancel
```

- How many: `--shards N` wins; words after `--` mean 1 shard; else the fixed `shards`; else `auto` =
  min(`max`, what fits in the machine's pool (below) and the engine's memory minus what other Ace
  runs on the machine hold now). Run serially with `ace run test --shards 1`.
- `shardSetup`/`shardTeardown` name declared tasks (`task_unknown`, `dependency_cycle` otherwise).
  `task_parallel_invalid`: `parallel` on an `interactive` task or one with `mode: exec`, or an
  interactive `shardSetup`/`shardTeardown`.
- No fail-fast: every shard runs to the end. Ctrl-C or the task timeout ends every shard container
  and still runs the teardowns (bounded by their own timeouts). Each shard's `timeoutSeconds` counts
  from when it holds its slots: shards it ends show `timed out` with `operation_timeout` (exit `124`).
  Each ended shard step holds its container name as a plain task does. After the teardowns the
  containers of ended shards are looked for once more and removed. If either fails,
  `cleanup_incomplete` is added and the run exits `6`.
- Output lines are prefixed `[k/n]`; then a table per shard (`ok`, `failed`, `setup failed`,
  `teardown failed`, `cancelled`, `timed out`) and a total line. One exit code: non-zero with
  `task_shard_failed` if a `dependsOn` task, any setup, shard or teardown failed. `--json` carries
  per-shard results and how n was chosen; when `dependsOn` failed, no shard started and the shards
  block names that task in `notStarted`.
- Every Ace process shares one machine-wide budget through the folder `$XDG_RUNTIME_DIR/ace/slots`
  (else `ace-slots-<uid>` in the temp folder; `ACE_SLOTS_DIR` overrides). It keeps an empty
  `pool.lock`, one holder socket per shard while it runs and a short-lived binding file while a
  holder starts; a shard removes its socket when it ends, and one left by a killed process counts
  for nothing and is removed by the next run that reads the folder. Never delete these files by
  hand. Without `XDG_RUNTIME_DIR` and `ACE_SLOTS_DIR`, finding the folder creates and deletes an
  empty `ace-uid-*` file in the temp folder to learn the user id.
- Shard containers get their `cpus`/`memory` limits from a temporary Compose override for that run;
  the project's Compose files are not changed.

## Heavy tasks take turns

A task with `cpus` (and optionally `memory`, which needs `cpus`) holds them from one pool shared by
every Ace run of the user on the machine, whatever the project or workspace; a task without `cpus`
never waits. Shards hold `parallel.cpus` each, so 4 shards at 3 CPUs hold 12. `cpus` beside
`parallel`, or `memory` alone: `task_cost_invalid`. More than the whole pool:
`slot_request_exceeds_capacity`.

- For `mode: run`, declared `cpus` and `memory` also limit the one-off container through a
  temporary Compose override used only for that run. Shards use `parallel.cpus` and
  `parallel.memory`. Long-running services keep their Compose settings; a task without `cpus`
  gets no additional limits.
- `ACE_TASK_CPUS` is the declared CPUs rounded down, at least `1`, per shard for parallel tasks.
  Use it in a task script, for example `export CARGO_BUILD_JOBS="$ACE_TASK_CPUS"`, to size build
  jobs. Ace does not set tool-specific variables or provide this variable without declared CPUs.
- `mode: exec` cannot limit an existing shared container: `cpus` and `memory` are bookkeeping
  only there, and `ACE_TASK_CPUS` still helps size jobs. Existing manifests stay valid; use
  `mode: run` for enforced container limits.
- The pool is three quarters of Docker's CPUs (12 of 16); `ACE_HOST_CPUS=<n>` in the environment
  sets it (`host_cpus_invalid` if not a number above zero).
- Declare what one run really uses, its services included (a test shard with its own database and
  object storage uses more than its runner).
- A waiting run prints `[task] waiting for a machine slot: 11 of 12 CPUs held by <stack>/<task> (4
shards), ...` on stderr, then `got a machine slot after Ns`. `--json` gives `slotWaits` per task;
  shards keep their slot-wait column. The task timeout starts when the run holds its slots. A task's
  image builds are `taskBuilds` in `--json` (`ace run`, and the report of `ace up` with startup
  tasks, beside the stack's own `builds`).
- `--no-wait` or `ACE_NO_WAIT=1` starts at once, even over the pool; what it holds still counts.
- `ace slots` shows the holders. A killed run holds nothing (the system closes its socket). As an
  agent, prefer waiting over `--no-wait`: the wait is the machine taking turns, not a hang.
