<!-- Part of the ace skill: ace skill install replaces this file, and removes it once the skill no longer has it. -->

## Daily commands

<!-- prettier-ignore -->
| Command | What it does |
| --- | --- |
| `ace up [-w <workspace>] [service ...] [--branch repo:branch] [--build] [--variant <name>] [--set NAME=value] [--seed-strategy reflink\|overlay\|copy] [-f] [--json]` | Volumes with `seed: <workspace>` in ace.yaml that the workspace lacks are copied from that workspace first (reflink, else an overlay over a shared snapshot, else a full copy; the source's service is stopped meanwhile, which Ace says and `--json` lists in `report.sourceStops`, and a full copy asks first, `-f` yes). `--variant` uses a variant from `ace.yaml` (`variants.<name>.variables`), `--set` sets one variable; both stick to the running stack (later commands reuse them, `ace down` forgets them; `run`/`exec` with a different one are refused). `--build` builds images even when an identical build exists. Clone missing repositories (those with a `remote`) and copy missing environment files, start `defaults.services` (or the services named), wait until ready, run startup tasks. With `-w` it creates the workspace first when it does not exist. Starts what is missing; when everything it would start is already running it says it is already up, does nothing and exits 0 (`alreadyRunning: true` in `--json`). |
| `ace stop [service ...] [-w <workspace>] [--json]` | Stop containers. |
| `ace down [-w <workspace>] [-v\|--volumes] [--force] [--rmi local] [--json]` | Remove containers and networks; data volumes stay unless `--volumes` (as `docker compose down -v`; external volumes always stay, `deletedVolumes` in `--json`). `--force` cancels live task runs first. |
| `ace status [-w <workspace>] [--json]` | Everything running of the stack: each service and its state, the URL of each endpoint whose service runs, and each share tunnel. Reads only. `ace ps` is the same. Fields under [Status data](#status-data). |
| `ace logs [service] [--tail <count>] [--follow] [--raw] [-w <workspace>] [--json]` | Logs; 200 lines by default. JSON log lines are shown as `time LEVEL message key=value`; `--raw` shows them exactly as written. |
| `ace restart [service ...] [-w <workspace>] [--json]` | Restart containers. |
| `ace start [service ...] [-w <workspace>]` | Start in the foreground (attached). |
| `ace open [endpoint] [--print] [-w <workspace>] [--json]` | Open the endpoint; `--print` prints the URL. |
| `ace share [endpoint ...] [--all] [--provider cloudflare\|ngrok] [--hostname <host>] [--auth] [--rewrite-host] [--yes] [--stop] [-w <workspace>] [--json]` | Publish endpoints on the internet through a tunnel (a container on the stack's network; nothing on the host) and print the public URLs: the default endpoint, the ones named, or all. Cloudflare quick tunnel by default (no account, a new random URL each start); `--provider ngrok` needs `NGROK_AUTHTOKEN`. Run again it prints the same URL (`alreadyShared`). `--stop` ends it, as `ace stop` and `ace down` do. `ace status` lists the shares. The client images are pinned by Ace; `share.images.cloudflare`, `.ngrok` and `.auth` in `ace.yaml` replace them. |
| `ace debug [service] [--index <n>] [-w <workspace>] [--json]` | List how each service is debugged, as `debug:` in ace.yaml declares it (`terminal`, `port`, `variant`), and whether it can be now. With a service that has a terminal, run on a terminal, it attaches to the service's terminal so a breakpoint prompt (byebug, pry, pdb) can be answered: leave with Ctrl-P Ctrl-Q; Ctrl-C reaches the service. With `--json`, no terminal, or a service with only a port, it reports the address an editor's debugger connects to (`debuggers[].address`, `listening`). `--index` picks the container of a service that runs several. |
| `ace run [task] [--shards <n>] [--no-wait] [-w <workspace>] [--json] [-- args...]` | No task: list the tasks. With one: run it. Words after `--` reach a task that takes arguments (always for `script`, unless `forwardArgs: none`). A task with a `parallel` block runs in shards; `--shards 1` runs it serially. `--no-wait` starts without waiting for the machine's slots. |
| `ace slots [--json]` | What the machine's pool holds now and which runs (stack/task, shard, pid) hold it. |
| `ace images prune [--legacy] [--dry-run] [--json]` | Remove this project's built images no container uses; keeps this checkout's default workspace. |
| `ace volume import --from <project> [--map old=new] [--move] [--dry-run] [-f] [-w <workspace>] [--json]` | Copy the volumes of a Compose project that ran before Ace (stopped) into the workspace's empty volumes, checking each copy; `--move` deletes each old volume after its copy checks out. |
| `ace exec [-w <workspace>] [--json] <service> command [args...]` | A command in a running service; everything after the service is the command (`--` optional). |
| `ace plan up [service ...] [--json]`, `ace plan task <task> [--json]` | Preview without doing: what `ace up` would clone, copy and start, with ports; what a task would run. |
| `ace init [--seed all\|none\|<volume>,...] [--json]`, `ace plan init` (same flags) | Write `ace.yaml` in the current folder from its Compose file, or only show it. `--seed` picks the volumes new workspaces get a copy of; without it and without a terminal, none. See [setup.md](setup.md). |
| `ace deploy <environment> <version\|branch> [--raw] [--json] [-- args...]`, `ace plan deploy <environment> <version\|branch> [--json]`, `ace deploys [environment] [--json]` | Run the project's deploy script for a published commit; preview it, as of the last fetch; list the history from origin, newest first, then an environment's status script. See [deploy-and-ops.md](deploy-and-ops.md). |
| `ace ops [environment] [--json]`, `ace ops <environment> <task> [--yes] [--json] [-- args...]`, `ace plan ops <environment> <task> [--yes] [--json] [-- args...]` | List the tasks of the deploy environments; run one of the project's own scripts from the checkout as it is now; show what would run. See [deploy-and-ops.md](deploy-and-ops.md). |
| `ace help deploy <environment> [--json]`, `ace help ops <environment> <task> [--json]` | Print the help in a script's header. Runs nothing. `ace help` alone is `ace --help`. |
| `ace compose <command> [args...]` | Any `docker compose` command on this workspace's stack, with Ace's project name, files and env; Compose's exit code. Shell variables don't reach Compose: use `ace up --set`. No `-p`/`-f`, no `--json`. Prefer the Ace command where one exists. |
| `ace doctor [--json]` | Read-only report (see When a command fails in [SKILL.md](../SKILL.md)). |
| `ace proxy status [--json]` | Show whether the shared `ace-proxy` container is running, and every active route across all running projects and workspaces. |
| `ace proxy up [--json]` | Sync and start (or reload) the shared Caddy proxy from running containers' `ace.proxy.routes` labels, or stop it when no proxied routes remain. |
| `ace proxy down [--volumes] [--json]` | Stop and remove `ace-proxy` without touching any stack's own network; `--volumes` also removes the `ace-proxy-data` local CA volume. |
| `ace proxy trust [--print] [--json]` | Export Caddy's public root CA certificate (never private keys) and install it in the local system trust store (uses `sudo`); `--print` prints the certificate path and install command without modifying the system trust store. |
| `ace skill install [--json]` | Write this skill into the Claude Code and Codex folders in the home directory (the copy built into Ace). |

## Status data

`data` of `ace status --json`. `endpoints` and `shares` are left out when empty.

| Field | Entries |
| ----- | ------- |
| `variant` | `name`, `set` |
| `services` | `service`, `containerId`, `state` (`absent`, `created`, `running`, `healthy`, `unhealthy`, `exited`, `unknown`), `exitCode` |
| `endpoints` | Only those whose service runs: `key`, `service`, `url` (as `ace open <key> --print`), `domain` (the `.localhost` domain while the shared proxy routes it, else null), `proxy`, `host`, `hostPort`, `target`, `portKey`, `scheme`, `path`, `hasDomain`, `wildcard`, `tls` |
| `shares` | `endpoint`, `service`, `provider`, `url` (null while the tunnel is not up), `localUrl`, `running`, `auth` |

## Changes in `report`

Each kind is a list in the envelope's `report`, there only when it happened, also with `--quiet`.
With progress events on, each entry is also a `change` event (`context.kind` and its fields).

| Field | Entries | What happened |
| ----- | ------- | ------------- |
| `sourceStops` | `workspace`, `volume`, `services`, `startedAgain` | Services of another workspace stopped to seed a volume |
| `proxyChanges` | `action` (`started`, `replaced`, `reloaded`, `removed`, `connected`, `disconnected`), `network`, `workspace` | The shared proxy changed; `network` is null unless connected or disconnected |
| `branchesCheckedOut` | `branch`, `folder` | A worktree made for a new workspace |
| `worktreeShared` | `folder`, `branch` | A new workspace took the worktree another project of the repository made |
| `worktreesForgotten` | `folder` | Git forgot a deleted worktree while a new one was added |
| `linksRepaired` | `path` | A link into the main checkout pointed again after it moved |
| `workspaceFiles` | `workspace`, `path` | A definition or env file given to a workspace that lacked it |
| `snapshotsCreated` | `workspace` (the source), `volume`, `snapshot` | A seed snapshot made |
| `snapshotsDeleted` | `snapshot`, `stack` | A seed snapshot deleted |
| `buildCachePrunes` | `unusedForHours`, `finished` | Old BuildKit cache removed (machine-wide) |
| `buildImagesRemoved` | `count`, `unusedForHours` | Old shared build images removed |
| `proxyFailures` | `error`, `stderr`, `workspace` | A step on the shared proxy failed during `stop`, `start`, `down` or `workspace remove`; the command still succeeds (exit 0) |
| `sharesRemoved` | `endpoint`, `service`, `provider` | A share tunnel `stop`, `down` or `workspace remove` removed |
| `tagPushes` | `tag`, `commit`, `pushed` | A deploy's tag sent to origin |
| `shareFailures` | `endpoint`, `provider`, `stderr` | A share tunnel `stop` or `down` could not remove (null endpoint: they could not be listed); the command still succeeds |
| `localTags` | `tag`, `commit` | A deploy's tag kept in the checkout only |

