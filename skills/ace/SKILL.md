---
name: ace
description: "Work in repositories managed by Ace (a single-binary CLI that runs a project's Docker Compose stack and can run a second copy on another Git branch). Use it to set up a project with an ace.yaml, start and stop stacks, run the project's declared tasks (tests, migrations, consoles), read logs and status, open URLs, and work in named workspaces with `ace up -w <name>`. Ace finds the project from the current directory; no project selector is needed."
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

A project that already has a Compose file starts with `ace init` at the top of its repository:
run `ace plan init` first to read the `ace.yaml` it would write and the Compose lines it asks to
change (a fixed or unbound host port, a `container_name`). It never edits the Compose file and
never overwrites an `ace.yaml` (`manifest_exists`). It writes no `repositories` or `workspaces`:
at the top of a Git repository neither is needed. When it names env files Git does not ignore,
add them to `.gitignore`. Make the edits it prints, commit them and
`ace.yaml` (a named workspace is a worktree of the commit you are on), then `ace up`. Adjust the
file by hand afterwards with the steps below. Without a Compose file, or to write it yourself:

1. Write `ace.yaml` at the project root. It is a routing file: it **points to the project's existing
   Compose files**; it never contains Compose content.

   ```yaml
   schemaVersion: 1
   project:
     id: shop # lower case letters, digits, -
   compose:
     files: [compose.yaml] # exactly where the Compose file already is
   repositories: # optional when the project is the top of a Git repository; declare several
     app: { path: ., baseRef: main }
   defaults:
     services: [web] # what `ace up` starts
     endpoint: web
   ports:
     web: { service: web, target: 80, variable: ACE_PORT_WEB, preferred: 8080 }
   endpoints:
     web: { service: web, port: web }
   tasks:
     test: { service: web, script: bin/test.sh } # a project script: relative path, no ..
     lint: { service: web, argv: [npm, run, lint] } # or a command; exactly one of script/argv
   ```

2. Change the Compose file only as far as workspaces need, and only with these variables Ace passes:
   publish ports as `"127.0.0.1:${ACE_PORT_WEB}:80"`; use `${ACE_URL_<ENDPOINT>}` for URLs between
   services (and `${ACE_HOST_<ENDPOINT>}` for domain-enabled endpoints); put `${ACE_NAMESPACE}` in
   names of images you build. No `container_name`, no
   `network_mode: host`, no `volumes_from`, binds inside the project (outside Git, also declare a
   repository). Ace checks this and refuses with a message; it does not fix the file. Other
   variables: `ACE_PROJECT_ID`, `ACE_WORKSPACE`, `ACE_WORKSPACE_ROOT`. `ACE_*` is reserved. When the
   Compose file must not name Ace, use the project's own names in `ace.yaml`:
   `variables: { APP_PORT: "{port.web}", APP_IMAGE: "{namespace}-dev", APP_DOMAIN: "{host.web}" }`
   (placeholders `{namespace}`, `{workspace}`, `{project}`, `{port.<key>}`, `{url.<endpoint>}`,
   `{host.<endpoint>}`); a port's `variable:` is then optional. Endpoints may opt into isolated
   `.localhost` domains with `domain: true`, a pattern string (`'admin.{base}'`), or an object (see
   [Stack domains and shared proxy](#stack-domains-and-shared-proxy)).
3. Put project scripts in the repository and expose them as tasks; make the Compose file mount them
   into the service. A task needs `service` and exactly one of `argv` or `script`. Other task keys:
   `mode` (`run` or `exec`), `requires` (services), `dependsOn` (tasks), `environment`,
   `environmentFiles`, `forwardArgs`, `interactive`, `timeoutSeconds`, `parallel` (see
   [Tasks in shards](#tasks-in-shards)), `cpus` and `memory` (see
   [Heavy tasks take turns](#heavy-tasks-take-turns)). `startup.tasks` lists tasks `ace up` runs after the stack is
   up.
4. Check with `ace plan up` (what it would clone, copy and start, with ports) and
   `ace plan task <task>`; then `ace up`.

Never write Compose content for Ace's sake beyond the variables above, and never invent keys:
`ace.yaml` rejects unknown keys (`manifest_invalid`).

## Daily commands

| Command                                                                                                                                                                      | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ace up [-w <workspace>] [service ...] [--branch repo:branch] [--build] [--variant <name>] [--set NAME=value] [--seed-strategy reflink\|overlay\|copy] [-f] [--json]`        | Volumes with `seed: <workspace>` in ace.yaml that the workspace lacks are copied from that workspace first (reflink, else an overlay over a shared snapshot, else a full copy; the source's service is stopped meanwhile, and a full copy asks first, `-f` yes). `--variant` uses a variant from `ace.yaml` (`variants.<name>.variables`), `--set` sets one variable; both stick to the running stack (later commands reuse them, `ace down` forgets them; `run`/`exec` with a different one are refused). `--build` builds images even when an identical build exists. Clone missing repositories (those with a `remote`) and copy missing environment files, start `defaults.services` (or the services named), wait until ready, run startup tasks. With `-w` it creates the workspace first when it does not exist. Starts what is missing; when everything it would start is already running it says it is already up, does nothing and exits 0 (`alreadyRunning: true` in `--json`). |
| `ace stop [service ...] [-w <workspace>] [--json]`                                                                                                                           | Stop containers.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `ace down [-w <workspace>] [-v\|--volumes] [--force] [--rmi local] [--json]`                                                                                                 | Remove containers and networks; data volumes stay unless `--volumes` (as `docker compose down -v`; external volumes always stay, `deletedVolumes` in `--json`). `--force` cancels live task runs first.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `ace status [-w <workspace>] [--json]`                                                                                                                                       | State of each service. `ace ps` is the same.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `ace logs [service] [--tail <count>] [--follow] [--raw] [-w <workspace>] [--json]`                                                                                           | Logs; 200 lines by default. JSON log lines are shown as `time LEVEL message key=value`; `--raw` shows them exactly as written.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `ace restart [service ...] [-w <workspace>] [--json]`                                                                                                                        | Restart containers.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `ace start [service ...] [-w <workspace>]`                                                                                                                                   | Start in the foreground (attached).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `ace open [endpoint] [--print] [-w <workspace>] [--json]`                                                                                                                    | Open the endpoint; `--print` prints the URL.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `ace share [endpoint ...] [--all] [--provider cloudflare\|ngrok] [--hostname <host>] [--auth] [--rewrite-host] [--yes] [--stop] [-w <workspace>] [--json]`                   | Publish endpoints on the internet through a tunnel (a container on the stack's network; nothing on the host) and print the public URLs: the default endpoint, the ones named, or all. Cloudflare quick tunnel by default (no account, a new random URL each start); `--provider ngrok` needs `NGROK_AUTHTOKEN`. Run again it prints the same URL (`alreadyShared`). `--stop` ends it, as `ace stop` and `ace down` do. `ace status` lists the shares. The client images are pinned by Ace; `share.images.cloudflare`, `.ngrok` and `.auth` in `ace.yaml` replace them.                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `ace debug [service] [--index <n>] [-w <workspace>] [--json]`                                                                                                                | List how each service is debugged, as `debug:` in ace.yaml declares it (`terminal`, `port`, `variant`), and whether it can be now. With a service that has a terminal, run on a terminal, it attaches to the service's terminal so a breakpoint prompt (byebug, pry, pdb) can be answered: leave with Ctrl-P Ctrl-Q; Ctrl-C reaches the service. With `--json`, no terminal, or a service with only a port, it reports the address an editor's debugger connects to (`debuggers[].address`, `listening`). `--index` picks the container of a service that runs several.                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `ace run [task] [--shards <n>] [--no-wait] [-w <workspace>] [--json] [-- args...]`                                                                                           | No task: list the tasks. With one: run it. Words after `--` reach a task that takes arguments (always for `script`, unless `forwardArgs: none`). A task with a `parallel` block runs in shards; `--shards 1` runs it serially. `--no-wait` starts without waiting for the machine's slots.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `ace slots [--json]`                                                                                                                                                         | What the machine's pool holds now and which runs (stack/task, shard, pid) hold it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `ace images prune [--legacy] [--dry-run] [--json]`                                                                                                                           | Remove this project's built images no container uses; keeps this checkout's default workspace.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `ace volume import --from <project> [--map old=new] [--move] [--dry-run] [-f] [-w <workspace>] [--json]`                                                                     | Copy the volumes of a Compose project that ran before Ace (stopped) into the workspace's empty volumes, checking each copy; `--move` deletes each old volume after its copy checks out.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `ace exec [-w <workspace>] [--json] <service> command [args...]`                                                                                                             | A command in a running service; everything after the service is the command (`--` optional).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `ace plan up [service ...] [--json]`, `ace plan task <task> [--json]`                                                                                                        | Preview without doing: what `ace up` would clone, copy and start, with ports; what a task would run.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `ace init [--json]`, `ace plan init [--json]`                                                                                                                                | Write `ace.yaml` in the current folder from its Compose file, or only show it. See Setting a project up.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `ace deploy <environment> <version\|branch> [--raw] [--json] [-- args...]`, `ace plan deploy <environment> <version\|branch> [--json]`, `ace deploys [environment] [--json]` | Run the project's deploy script for a published commit; preview it, as of the last fetch; list the history from origin, newest first, then an environment's status script. See below.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `ace ops [environment] [--json]`, `ace ops <environment> <task> [--yes] [--json] [-- args...]`, `ace plan ops <environment> <task> [--yes] [--json] [-- args...]`            | List the tasks of the deploy environments; run one of the project's own scripts from the checkout as it is now; show what would run. See below.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `ace help deploy <environment> [--json]`, `ace help ops <environment> <task> [--json]`                                                                                       | Print the help in a script's header. Runs nothing. `ace help` alone is `ace --help`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `ace compose <command> [args...]`                                                                                                                                            | Any `docker compose` command on this workspace's stack, with Ace's project name, files and env; Compose's exit code. Shell variables don't reach Compose: use `ace up --set`. No `-p`/`-f`, no `--json`. Prefer the Ace command where one exists.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `ace doctor [--json]`                                                                                                                                                        | Read-only report (see below).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `ace proxy status [--json]`                                                                                                                                                  | Show whether the shared `ace-proxy` container is running, and every active route across all running projects and workspaces.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `ace proxy up [--json]`                                                                                                                                                      | Sync and start (or reload) the shared Caddy proxy from running containers' `ace.proxy.routes` labels, or stop it when no proxied routes remain.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `ace proxy down [--volumes] [--json]`                                                                                                                                        | Stop and remove `ace-proxy` without touching any stack's own network; `--volumes` also removes the `ace-proxy-data` local CA volume.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `ace proxy trust [--print] [--json]`                                                                                                                                         | Export Caddy's public root CA certificate (never private keys) and install it in the local system trust store (uses `sudo`); `--print` prints the certificate path and install command without modifying the system trust store.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `ace skill install [--json]`                                                                                                                                                 | Write this skill into the Claude Code and Codex folders in the home directory (the copy built into Ace).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |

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

When a `mode: run` task (including a dependency or shard) times out, is cancelled with
Ctrl-C or SIGTERM, or fails, Ace removes only containers whose inspected ownership labels match
that run and Compose project. All removals use immutable container IDs, so a replacement under a
reusable name is left alone. A timeout exits `124` with `operation_timeout`; cancellation exits
`130` with `operation_cancelled`. Cleanup failure adds `cleanup_incomplete` and exits `6`, with
`cleanupComplete: false` and the exact names in `cleanupPending` in the JSON report.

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
hangup forces the group immediately. Ad-hoc `ace exec` keeps its noninteractive `-T` mode;
interactive exec-mode tasks use the terminal handoff. With non-terminal inherited input, a private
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

## Stack domains and shared proxy

Browsers scope cookies by hostname, not port, so stacks on `127.0.0.1:<port>` share cookies.
Adding `domain:` to an endpoint in `ace.yaml` gives each workspace a 2-label `.localhost` domain
(`*.localhost` resolves to loopback natively in modern browsers, `curl` and macOS / `systemd-resolved` without editing `/etc/hosts`, but inside Docker containers it resolves to the container's own loopback, so keep Compose service names for container-to-container traffic; non-HTTP TCP ports
keep their reserved `127.0.0.1:<port>` bindings):

- `default` workspace → `<project>.localhost` (for example `https://shop.localhost/`)
- Named workspace `<name>` → `<project>-<name>.localhost` (for example
  `https://shop-feature.localhost/`)
- Non-default endpoints → `<endpoint>.<base>` (for example `https://mail.shop-feature.localhost/`)

Two labels (`<project>-<workspace>.localhost`) prevent parent-domain cookies
(`Domain=.<project>.localhost`) from leaking across workspaces (browsers block `Domain=.localhost`)
and keep single-label tenant subdomains (`*.<project>-<workspace>.localhost`) working with
frameworks like Rails (`tld_length = 1`).

```yaml
endpoints:
  web: { service: web, port: web, domain: true } # <base>, HTTPS on :443 via shared Caddy
  admin: { service: web, port: web, domain: 'admin.{base}' } # placeholders: {base}, {project}, {workspace}, {endpoint}
  tenants:
    service: web
    port: web
    domain:
      host: 'app.{base}' # optional; defaults to {base} or {endpoint}.{base}
      wildcard: true # also routes *.<host>
      tls: true # default when proxy: true (:443); false for HTTP on :80
      proxy: true # default; false uses http://<host>:<port>/ with no proxy container
```

- `ACE_URL_<KEY>` reflects the domain URL (no port when proxied; with port when `proxy: false`).
  Domain-enabled endpoints also export `ACE_HOST_<KEY>` and support `{host.<endpoint>}` in
  `variables:` / `variants:` (`127.0.0.1` when no domain is set).
- `tls` is invalid when `proxy: false` (use `scheme: https` instead); when `proxy: true`, an
  explicit `scheme` must match `tls`.
- `ace up`, `ace stop` and `ace down` sync the shared `ace-proxy` container (`caddy:2.11.4-alpine`,
  listening on `127.0.0.1:80/443`) automatically from running containers' `ace.proxy.routes` labels
  — no global registry file. Ace adds unique aliases `ace-<slug>-<hash>` (via
  `.ace/proxy-routes.json`) to routed services on their own non-internal stack network, and
  `ace-proxy` connects to each active routed stack's network (disconnecting before `ace down` /
  `ace workspace remove`). Workspaces never share a network, and internal-only networks (such as
  database networks) are skipped whenever the routed service has a non-internal network. `ace up` syncs the proxy even when the stack is already
  running; `ace proxy up` can also be run directly.
- Runtime proxy files live in `ACE_PROXY_DIR`, else `$XDG_RUNTIME_DIR/ace/proxy`, else
  `$TMPDIR/ace-proxy-<uid>`. Caddy's local CA persists in the `ace-proxy-data` Docker volume until
  `ace proxy down --volumes`.
- `ace proxy trust` runs `sudo` to install the exported public root CA certificate (never private
  keys) into the OS trust store. As an agent, prefer `ace proxy trust --print` or ask the user to
  run `ace proxy trust`.

## Sharing on the internet

`ace share` gives a running endpoint a public `https://` URL. Read it from `--json`
(`result.data.shares[].url`) or from `ace status --json` (`shares[]`, `url: null` while a tunnel is
not up); never guess it, and expect a new one after each start with Cloudflare.

- It publishes the service to anyone with the URL, so it asks `[y/N]` first. An agent has no
  terminal: without `--yes` it gets `share_confirmation_required` (exit 2). Pass `--yes` only when
  the user asked for the share, and stop it (`ace share --stop`) when the need is over. A share
  that runs already is returned without a question.
- `--auth` protects a share with HTTP basic authentication, with any provider. The credentials are
  in `shares[].auth` (`user`, `password`) of the run that made the share and nowhere after it
  (`password: null` on a share that ran already); `ACE_SHARE_AUTH=user:password` sets them, and
  text that is not that is `share_auth_invalid`. Give the user the password with the URL. Leave
  `--auth` off a share that receives webhooks: they cannot log in.
- For an address that stays the same: `--hostname <host>` (one endpoint), or `ACE_SHARE_DOMAIN`
  in the environment for `<stack>-<endpoint>.<domain>` on every Cloudflare share. Cloudflare needs
  `cloudflared` installed (`share_cloudflared_missing`) and logged in
  (`share_cloudflare_login_missing`); `share_tunnel_failed` carries what cloudflared said, for
  example a DNS record that already points elsewhere. The tunnel and its DNS record stay on the
  account after the share stops. With ngrok, `--hostname` is a domain reserved in the account.
- A new quick tunnel is handed back once Cloudflare serves it (up to a minute; Ace requests the
  URL without asking DNS for the new name). `answers: false` on a share means it did not answer
  in that time, so wait before requesting it; `null` means it was not checked.
- The service must be running (`share_service_not_running`); ngrok with no token in
  `NGROK_AUTHTOKEN` or in an installed ngrok's configuration is `share_token_missing`; `share_start_failed` carries what the tunnel client said;
  `share_url_timeout` means no URL came in 30 seconds.
- A development server that answers "blocked host" or "invalid host header" through the tunnel
  needs `ace share --rewrite-host`, which sends it its local hostname. Without the flag the service
  sees the public hostname, which absolute URLs and redirects need.
- The stack's variables do not change: `ACE_URL_<KEY>` stays the local URL, so two endpoints that
  call each other through those URLs still do it locally.

## Debugging a service

`debug:` in `ace.yaml` says how each service is debugged, by service name:

```yaml
debug:
  web: { terminal: true } # byebug / pry / pdb: its Compose service has stdin_open and tty
  api: { port: inspector, variant: debug } # a key of ports (TCP); the variant that starts its debug mode
```

- `ace debug --json` gives `result.data.debuggers[]`: `service`, `running`, `terminal`, `address`
  (`host`, `port`, or null), `listening` (whether something answers there, null when not tried),
  `variant` and `variantActive`. Read the address from it; never guess the port.
- `ace debug <service>` attaches to the service's terminal only when a person runs it on a
  terminal. An agent has none: it gets the same data and nothing is attached. Set the breakpoint,
  then ask the user to run `ace debug <service>` in their terminal and trigger the code.
- Refusals: `debug_service_unknown` (not under `debug:`), `debug_variant_inactive` (run
  `ace up --variant <variant>`), `debug_service_not_running`, `debug_terminal_undeclared`,
  `debug_terminal_missing` (the Compose service lacks `stdin_open: true` and `tty: true`),
  `debug_index_unknown`, and `debug_invalid` for an entry of ace.yaml with neither a terminal nor
  a declared TCP port, or an undeclared variant.
- Leaving with Ctrl-P Ctrl-Q keeps the service running; Ctrl-C goes to the service. Ace adds
  nothing to the Compose file: the terminal settings, the debug command and the published port
  are the project's.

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

## Copies share their image builds

Ace builds each image once per set of inputs and every copy of the project (default folder and named
workspaces) reuses it. Inputs: the build settings Compose resolves, the Dockerfile and every file Git
sees in the build folder (tracked, changed, untracked and not ignored), with paths relative to the
copy.

- A warm `ace run` or `ace up` whose inputs did not change skips the build: `[build] reused the app
image from an identical build (saved about 84s)`. A copy that needs a build another copy is making
  waits for it (`[build] waiting for an identical build by <stack> to finish`) and reuses it.
- A build holds `services.<name>.buildCpus` (default 2) from the machine's pool while it runs.
- Files Git ignores are not inputs. When a build copies one, or an image looks stale, run
  `ace up --build`: it builds anyway, replaces the shared image and also works on a running stack.
- `ace images prune --dry-run` lists every image with its decision, reason and size without
  removing anything. `ace images prune` removes unused project build tags and workspace tags;
  it keeps images used by any running or stopped container and this checkout's exact default
  Compose project. Other copies' default workspaces are eligible. Tags belonging to other
  projects remain, including names whose ownership cannot be proved.
- `ace images prune --legacy --dry-run` also considers old images without Ace build tags.
  `--legacy` requires a Compose project label with exactly one valid project/workspace split;
  that stack must have no containers. Ambiguous names are skipped as `ambiguous_owner`, with
  a Docker command for manual review. Project/workspace hyphens and 20-character truncated
  project slugs can make ownership ambiguous; `default` is reserved only as an exact workspace
  name, not as a prefix. Even with `--legacy`, ambiguous images are never removed automatically.
- Before deleting a throwaway copy, run `ace down --rmi local` inside it. This removes its built
  service image tags, leaving shared build tags and other copies' tags intact. Docker removes the
  image only if no tag or container still uses it. Bare `--rmi` and `--rmi all` are refused:
  the explicit `local` spelling makes cleanup intentional and keeps pulled/shared image names safe.
- BuildKit cache maintenance runs alongside an actual build. `ACE_BUILD_CACHE_HOURS` is a machine
  setting: default `24` hours, `0` disables it; invalid values log a warning and skip maintenance.
  A day keeps recent rebuild inputs available while avoiding weeks of cache accumulation.
  Ace runs `docker builder prune --filter until=24h -f` at most every six hours (N/4 for a setting
  of N), using `build-cache.stamp` in the user slot folder (`ACE_SLOTS_DIR` overrides it).
  Failures are logged and attempts are stamped too. Docker maintenance has a 30-second deadline
  (a large cache takes several seconds, and one cut short leaves old entries), starts
  concurrently so it never delays build start, and is joined before Ace exits to leave no child
  behind.
- Unused builds are removed alongside an actual build too. A build is unused when no copy's
  service image points at it any more (its build tags are its only names), no container uses it
  and Docker last tagged it more than `ACE_BUILD_IMAGE_HOURS` ago: default `6`, `0` disables it,
  invalid values log a warning and skip it. Reusing a build tags it again, so the hours count
  from its last use. It runs at most every N/4 hours per project
  (`build-images-ace-build-<project>.stamp` in the slot folder), within 30 seconds, and a run that
  could not finish keeps what it removed and the next build goes on. Images of copies whose folder is gone still
  need `ace images prune`.
- Ace says when a project builds more than it needs to. After a build that leaves a service's
  image as it was: `[build] the web image was built again and came out the same`, which means a
  file in the build context that the image does not use changed; a `.dockerignore` that lets
  through only what the Dockerfile copies avoids that build (a `Dockerfile.dockerignore` beside a
  Dockerfile applies to it alone). When ten or more new images of one service appear inside
  `ACE_BUILD_IMAGE_HOURS`: `[build] 12 images of app in the last 6h`, which means the image
  copies files that are edited all the time; mount them instead and build what they produce at
  run time, in a task.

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

## Named workspaces

```sh
ace up -w feature        # new folder ../<project id>-workspaces/feature, a Git worktree on branch
                         # ace/feature per declared repository (or of the project's own when it
                         # declares none), its own stack and ports
ace open -w feature      # that stack's URL (ports differ per workspace)
ace run test -w feature
ace workspace create <name> [--branch repo:branch] [--json]   # create without starting
ace workspace list [--json]                                    # default + named, with stack state
ace workspace path <name>                                      # the folder
ace workspace remove <name> [--delete-data] [--discard-source] [--yes]   # also: rm, -v, -f
ace workspace prune [--volumes] [-a] [-f]   # stacks of this project whose folder is gone, and
                                            # container-less ones of unknown owner (listed apart,
                                            # maybe another clone's); lists, asks; -a also removes
                                            # their built images
```

- With no `repositories`, a project at the top of a Git repository is one repository named
  `project`: `ace up` accepts a bind mount of it, and a named workspace is a worktree from the main
  checkout's commit, so commit the Compose files first (`workspace_commit_required`). `.env`, the
  services' `env_file` entries and `compose.environmentFiles` that Git does not hold are copied
  when the worktree is created, and again by `up` and `down` when one is missing (keep them
  gitignored, or `workspace remove` lists them as unsaved).
  A path that leaves the project folder or holds a variable is not copied.
  Outside Git a named workspace is refused
  (`workspace_git_required`): `git init`, or `workspaces: { mode: directory }` for an image-only
  stack, which gets a folder with links to `ace.yaml` and the Compose files. An `ace.yaml` below a
  repository's top, with no `repositories`, also gets that folder. Those links are the project's
  files: editing one from the workspace edits the project's.
- `-w default` is the main checkout; `default` is never created or removed as a named workspace
  (`workspace_default_protected`). Inside a workspace folder, commands use that workspace without
  `-w`. After the main checkout is renamed or moved, run them from it with `-w` once: that repairs
  Git's links (inside the folder they are refused with `workspace_link_broken` until then).
- `workspace remove` refuses, and removes nothing, when the workspace has uncommitted or unpublished
  work (`--discard-source` to override), or data volumes (`--delete-data`), and it never removes
  `default`. Without `--yes` it asks to confirm; with no terminal it fails with
  `confirmation_required` (exit 2). It leaves the Git branch and says which one. Do not pass those
  flags without the user's say-so; they delete work.
- Ports are kept while a workspace's containers exist and may change after `ace down`. Always
  read the URL with `ace open --print` rather than assuming a port.
- For stacks in parallel, use `ace up -w <name>`: one checkout, one workspace per task. Each copy of
  a project in another folder gets its own stack and builds its own images (several GB each).
- When a task's stack is no longer needed, run `ace down --volumes` in it before its folder goes
  (`ace workspace remove <name> --delete-data` for a named workspace). A folder deleted first leaves
  its stack behind; `ace workspace prune --volumes -a` then removes it, after the user agrees. Prune also lists container-less stacks of this project that Ace cannot tie to a checkout (`owner: "unknown"` in `--json`, with `measured`); their volumes stay without `--volumes`. `ace doctor` lists them under `ownerUnknown` and points at prune.
- Ace installs no dependencies itself. `ace up` builds the images (whatever the Dockerfiles install)
  and runs `startup.tasks`; `ace run <task>` runs only that task and its `dependsOn`. A fresh copy
  without ignored files (no `node_modules`, no build output) works only if those come from the image
  or a declared task: read `ace.yaml` and the Dockerfiles, and install through a declared task, never
  on the host.

## When a command fails

1. Read the output: it names the identifier, the tool that refused (`git`, `docker`,
   `docker compose`) and the tool's own message. Fix what the message says.
2. Run the command again. Every command is safe to re-run after an interruption and continues from
   what exists.
3. `ace up` saying "already up" means nothing was changed: use `ace status`, `ace restart` or
   `ace open`. `stack_start_conflict` means two `ace up` for the same workspace ran
   at the same moment and Docker refused a name: run it once more.
4. `ace doctor` reports the tool versions, the manifest, the isolation checks of each workspace,
   stacks whose workspace folder is gone (with the command that removes their containers and
   network; their volumes are listed with them, and under `leftoverVolumes` once the containers are
   gone: volumes named like this project's workspaces with no stack and no workspace folder; their
   `deleteDataCommand` deletes data) and workspace folders with a bad marker.

## What not to do

- Do not run bare `docker` or `docker compose` commands against Ace stacks to start, stop or remove
  them; use `ace`. (Reading with `docker ps` or `docker logs` is fine.)
- Do not edit or delete the `.ace/` folder of a workspace; do not move a workspace folder by hand.
  Use `ace workspace remove`.
- Do not delete a workspace folder yourself: its stack keeps running (`ace doctor` lists it under
  `orphans`, with its volumes and two commands). After the first command, the volumes are listed
  under `leftoverVolumes`; its `deleteDataCommand` deletes data, so ask the user before running it.
- Do not add Compose content or helper files for Ace; do not search for Compose files: they are
  listed in `compose.files`.
- Do not pass `--delete-data` or `--discard-source` unasked.
