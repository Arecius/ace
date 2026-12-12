<!-- Part of the ace skill: ace skill install replaces this file, and removes it once the skill no longer has it. -->

## How a task run is cleaned up

When a `mode: run` task (including a dependency or shard) times out, is cancelled with
Ctrl-C or SIGTERM, or fails, Ace removes only containers whose inspected ownership labels match
that run and Compose project. All removals use immutable container IDs, so a replacement under a
reusable name is left alone. A timeout exits `124` with `operation_timeout`; cancellation exits
`130` with `operation_cancelled`. Cleanup failure adds `cleanup_incomplete` and exits `6`, with
`cleanupComplete: false` and the exact names in `cleanupPending` in the JSON report; the plain
output lists the same names, and says so when the command itself exited with code 0 and only
its cleanup is unproven (`childExitCode: 0` in the report).

Before starting each Compose client, Ace opens a live Docker events subscription filtered to the
step's unique name, operation label and project, and validates those attributes in each event.
It sends an HTTP/1.0 events request through `docker system dial-stdio`, which uses the selected
Docker context/host transport. Ace waits for the daemon's successful response headers before
starting Compose. There is no host-clock `--since` replay or event-history handshake assumption.
If subscription establishment fails, the Compose client is not started and cleanup is incomplete.

One-off Compose clients run in their own process groups, so terminal Ctrl-C reaches Ace without
ending the client directly. On cancellation or timeout, Ace waits up to 14 seconds for the step's
create event or the client's own exit. Only a witnessed create or expiry of that observation bound
allows Ace to signal a still-live client. Ace then sends SIGTERM, with SIGKILL after five seconds;
the shared cleanup budget is 20 seconds. An observed create supplies an immutable container ID:
Ace verifies ownership and removes that ID, or witnesses its matching destroy event after `--rm`.
The watch remains open through cleanup to observe destruction. Each shard follows the same rule.

If Ace has to end a client before witnessing its create, cleanup is always reported incomplete,
with that step's exact name in `cleanupPending`, even if a container subsequently appears and is
removed. Ace keeps the live watch until the remaining cleanup deadline and removes any witnessed
ID within that bound. An arbitrary request delayed past the deadline may still create a container;
Ace does not claim that a longer wait proves absence. An unavailable daemon, unhealthy watch,
unverified destruction or exhausted cleanup deadline also prevents a completed-cleanup claim.
A container Docker no longer has is proven gone by its destroy event, which can arrive a moment
after Docker forgets the container: Ace waits for it within the cleanup deadline.
Observer shutdown has a bounded allowance of up to one additional second after the cleanup bound.

The one model assumption for a natural client exit is that Docker API create is synchronous:
a Compose client that exits **on its own**, without Ace ending it, has received a response to every
create it submitted. A resulting container exists and its create is on the established watch,
or no create remains in flight. Under this model, a natural exit with no witnessed create can be
complete after Ace successfully holds and releases the unique name with a never-started stand-in.
There is no additional timed grace. A fake client that exits naturally and then submits or completes
a create seconds later is outside this model; Ace does not promise to prove that case impossible
by waiting. These guarantees require a functioning Docker event stream; failed observation is
reported as incomplete. Inspect `docker ps -a --filter label=dev.ace.operation=<invocationId>` when
cleanup is incomplete. After a SIGKILL of Ace its processes end at once; its container is removed
by the next `ace run` or `ace down` for that project. Recovery checks the exact run and project
labels and a refused local owner socket, so concurrent live runs are preserved. Keep the same
local slot folder (`ACE_SLOTS_DIR`, when overridden) until recovery has finished.

Every Docker command uses the same lifetime-pipe supervisor: Compose config, up, down, run,
exec and logs, inspection, observation, and cleanup calls. EOF after Ace dies, including SIGKILL,
ends the client’s whole process group and reaps the client, guard and any observer input writer.
Interactive tasks keep the original terminal on a separate descriptor; the supervisor gives the
client group the foreground terminal while Ace alone holds the lifetime pipe open. Following
logs use the same supervision. This does not depend on Docker producing events or on Ace running
a signal handler. Explicit cancellation retains the normal TERM grace; a dead owner or terminal
hangup forces the group immediately. Ad-hoc `ace exec` run on a terminal and
interactive exec-mode tasks use the terminal handoff; piped, redirected or with `--json`, `ace exec`
keeps its noninteractive `-T` mode. With non-terminal inherited input, a private
temporary FIFO carries the lifetime signal while Compose inherits stdin directly, preserving
redirected input and EOF without broader permissions. The FIFO folder is removed normally;
SIGKILL can leave that folder under `TMPDIR`. Host ops scripts
and Git keep their existing process behavior. As before, ending an exec client cannot safely end arbitrary descendants inside
a shared service container.

Stand-ins carry `dev.ace.standin=true`, `dev.ace.operation=<run id>` and the Compose project label.
They never start and are removed in a `finally` block. If Ace dies while holding a name, the next
`ace run` or `ace down` for that project removes its labelled stand-ins by ID. Other projects'
containers and images are left alone. A missing service image, an ownership mismatch, failed
inspection or failed removal also makes cleanup incomplete.

## Stopping live runs

`ace down` refuses with `stack_task_running` when a task run is live in that workspace, including
while waiting for an image pull or container creation. Stop it with Ctrl-C in its terminal, or
use `ace down --force` to cancel every run owner and wait for cleanup before removing the stack.
If an owner has not ended within 30 seconds, down reports `stack_task_cancel_timeout` and leaves
teardown pending. Shards name their run once. Dead runs left by SIGKILL are swept by plain `ace down`;
other workspaces and projects do not block it.

`ace exec` uses Docker exec semantics: SIGKILL of Ace leaves its command inside the shared
service container running. Ctrl-C also ends the client without ending that container process.
A command that exits normally ends its own process. Stop it inside the container, wait for it,
or use `ace down` to remove the service container.

## Root-written files in task worktrees

Task containers that run as root can create directories the host user cannot empty in a
bind-mounted deploy worktree or named workspace. Prefer running task services as the host uid
and gid in Compose:

```yaml
services:
  test:
    user: '${UID}:${GID}' # or numeric ids, for example "1000:1000"
    environment:
      HOME: /tmp/task-home
```

Put `UID=1000` and `GID=1000` (using the values from `id -u` and `id -g`) in a file listed
in `compose.environmentFiles`, or use numeric ids directly. Ace does not forward arbitrary shell
variables to Compose. Ensure HOME exists and is
writable by that user; configure tool caches in a writable directory or an appropriately owned
cache volume. Image home directories and caches may otherwise still belong to root.

After writers have stopped, Ace first attempts normal host cleanup. If permissions still block
removal of a disposable deploy or workspace folder, it runs one short-lived cleanup container for
that folder and retries normal Git removal. Other worktree registrations are never pruned.
The helper mounts only that folder, does not follow symlinks, excludes nested mounts, has no
network, and has a 30-second command deadline plus a five-second container-removal deadline.
It uses digest-pinned Alpine (sha256:49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f),
independent of the service's user or entrypoint, pulling only when needed and missing locally.
A cached image works offline. Ordinary successful host cleanup starts no helper container.
Helpers carry Ace's project, operation and owner labels, so `ace down --force` can cancel a live
helper and recovery can remove one left by a dead process.

Host cleanup checks the mount table before Git removal, recursive deletion and permission repair.
If the folder contains a mounted directory (including a bind mount on the same filesystem), Ace
leaves it in place and reports the mount path without traversing it. Unmount it before retrying.
If the mount table cannot be read safely, cleanup also refuses rather than guessing a boundary.

If Docker, the image pull, a timeout, rootless Docker or user namespace mapping prevents cleanup,
Ace reports the exact remaining paths: deploy keeps `cleanup_incomplete` (exit 6), and workspace
removal keeps its workspace error. Ace never disables user namespaces. An unreadable directory
is reported as a remaining path when its children cannot be enumerated. Workspace dirty-source
and data-deletion authorization checks still apply before removal.
