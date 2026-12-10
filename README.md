# Ace

**One command to run a project's Docker Compose stack, and a second copy of it on another branch.**

A Docker Compose stack per Git worktree: run two branches of the same project at the same time, each
with its own containers, ports and data, so parallel work (yours or several coding agents') never
clashes on a port or a database.

[Quickstart](#quickstart) · [Everyday commands](#everyday-commands) ·
[Sharing](#sharing-a-stack-on-the-internet) · [Documentation](#documentation) ·
[Contributing](#contributing) · [License](#license)

## What is Ace?

Ace reads a small file in your repository, `ace.yaml`, that points to your Compose files and says
which services start, which ports they get and which tasks the project has:

```yaml
schemaVersion: 1
project:
  id: hello
compose:
  files: [compose.yaml]
defaults:
  services: [web]
  endpoint: web
ports:
  web: { service: web, target: 80, variable: ACE_PORT_WEB, preferred: 8080 }
endpoints:
  web: { service: web, port: web }
```

```console
$ ace up
hello · default is up
  web  running (no health check)
$ ace open --print
http://127.0.0.1:8080/
$ ace up -w feature        # the same project on another branch, next to the first
$ ace share -w feature     # show that branch to someone, while you keep working on yours
hello · feature is shared on the internet
  web  https://<words>.trycloudflare.com/  → http://127.0.0.1:20000/  cloudflare
```

Ace never writes or rewrites your Compose files, and it keeps no state of its own between runs.

## Why Ace instead of plain Compose

If you run one stack on one branch, plain Docker Compose is enough. Ace earns its place when you
need more than one copy of the same project running at once.

- **A stack per workspace.** Each workspace has its own containers, network, ports and data.
- **The code checkout too.** A new workspace gets a Git worktree, removed again with the workspace.
- **Isolated `.localhost` domains per workspace.** Opt in with `domain: true` to give each workspace
  its own `<project>.localhost` or `<project>-<workspace>.localhost` origin over HTTPS via a shared
  local Caddy proxy, without editing `/etc/hosts`.
- **Ports chosen per workspace.** `ace open` opens the URL of the workspace you are in.
- **Show a branch to someone with one command.** `ace share` gives a workspace a public URL through
  a tunnel, so a reviewer sees that branch running while you keep working on another.
- **Named project tasks.** `ace run test` runs in the right container of the right workspace.
- **No flags to find your project.** Ace looks for `ace.yaml` from the current folder upward.
- **Removal that refuses to delete your work.** Unsaved changes and data volumes stop it.
- **For scripts and agents.** Every command takes `--json`, and Ace ships a skill for coding agents:
  `ace skill install`, or `npx skills add Arecius/ace` before Ace itself is installed.

## Quickstart

Run your project, then a second copy of it on another branch, with its own port and its own copy of
the data. The example is a Git repository `blog` whose `compose.yaml` is:

```yaml
services:
  web:
    image: nginx
    ports:
      - '8080:80'
    volumes:
      - pages:/usr/share/nginx/html
volumes:
  pages:
```

**1. Install Ace.** You need macOS or Linux (with `/bin/bash`), Docker with the Compose plugin, and
Git 2.36 or later. More in [Install](guide/install.md).

```sh
curl -fsSL https://raw.githubusercontent.com/Arecius/ace/main/install | sh   # puts ace in ~/.local/bin
```

It downloads the executable for your system and checks it against the release's checksums. To
build it yourself instead, with [Deno](https://deno.com): `git clone` this repository and run
`./install`.

**2. Set up your project.** In the folder of your `compose.yaml`:

```sh
ace init                     # writes ace.yaml and prints what to change in compose.yaml
```

It asks whether each new copy gets the data of each volume. Answer `y` here. Without a terminal it
copies nothing and says so; `ace init --seed all` chooses without asking.

Make the change it prints, so that each copy can have a port of its own:

```diff
-      - '8080:80'
+      - '127.0.0.1:${ACE_PORT_WEB:-8080}:80'
```

**3. Commit both files.** The second copy is a Git worktree of the commit you are on, so it holds only
what is committed.

```sh
git add ace.yaml compose.yaml
git commit -m 'Run with Ace'
```

**4. Start your stack,** and put some data in it:

```sh
ace up
ace exec web sh -c 'echo "from the first copy" > /usr/share/nginx/html/index.html'
```

**5. Start the second copy.** `-w feature` checks out the branch `ace/feature` in
`../blog-workspaces/feature` and runs it beside the first, with a copy of the volume. The first `web`
stops while it is copied.

```sh
ace up -w feature
ace open --print                           # http://127.0.0.1:8080/
ace open -w feature --print                # the same, on another port
curl "$(ace open -w feature --print)"      # from the first copy
```

To remove it and its data: `ace workspace remove feature --delete-data` (it asks first and keeps the
branch).

## Stack domains and session isolation

Browsers scope cookies by hostname, not port. Running two copies of the same app on
`127.0.0.1:8080` and `127.0.0.1:20000` (or `localhost:<port>`) causes them to share cookies and log
each other out.

Ace solves this with an opt-in 2-label `.localhost` domain per workspace:

- `default` workspace → `<project>.localhost` (for example `https://shop.localhost/`)
- Named workspace `<name>` → `<project>-<name>.localhost` (for example
  `https://shop-feature.localhost/`)
- Non-default endpoints → `<endpoint>.<base>` (for example `https://mail.shop-feature.localhost/`)

Using two labels (`<project>-<workspace>.localhost`) instead of three
(`<workspace>.<project>.localhost`) solves two problems at once:

1. **No cross-workspace cookie leaks.** Apps that set parent-domain cookies (such as
   `Domain=.<project>.localhost`) cannot leak sessions across workspaces because `.localhost` is a
   top-level domain and browsers block `Domain=.localhost`.
2. **Tenant subdomains keep working.** Single-label tenant subdomains
   (`*.<project>-<workspace>.localhost`) work out of the box with frameworks like Rails whose
   default `tld_length = 1` expects a 2-label apex.

`*.localhost` resolves to loopback natively in modern browsers (Chrome, Safari, Firefox, Edge),
`curl`, and macOS / `systemd-resolved`, with no `/etc/hosts` edits or local DNS daemon. Inside
Docker containers, `*.localhost` resolves to the container's own loopback, not the host proxy, so
container-to-container traffic should keep using Compose service names. Non-HTTP TCP ports (Postgres, SFTP, debuggers)
continue working unchanged through their reserved `127.0.0.1:<port>` bindings.

Enable it on any endpoint in `ace.yaml`:

```yaml
endpoints:
  web: { service: web, port: web, domain: true }
```

Ace automatically starts and reloads a shared local Caddy proxy (`ace-proxy`, listening on
`127.0.0.1:80` and `127.0.0.1:443`) from running container labels — no global registry file. Ace adds a
unique alias (`ace-<slug>-<hash>`) to each routed service on its own non-internal stack network,
and `ace-proxy` connects directly to each active routed stack's network (disconnecting before
`ace down` / `ace workspace remove`). Workspaces never share a network with each other, and
internal-only networks such as database networks are skipped whenever the service has a non-internal
network. `ace up` syncs the proxy even
when the stack is already running, and `ace proxy up` can also be run directly. Run `ace proxy trust` once to trust Caddy's
local root CA in your system trust store, or set `proxy: false` on an endpoint for direct-port
`http://<host>:<port>/` URLs with no proxy container. See
[Stack domains](guide/compose.md#stack-domains) for patterns, wildcards and variables.

## Debugging a service

`ace debug` is the way to a breakpoint in a service. `debug:` in `ace.yaml` says how each one is
debugged: `web: { terminal: true }` for a prompt in its terminal (byebug, pry, pdb), or
`api: { port: inspector }` for an editor that connects to a port. `ace debug` lists them,
`ace debug web` attaches to the terminal of `web` (leave with Ctrl-P Ctrl-Q; the service keeps
running), and for a port it prints the address of this workspace.

## Sharing a stack on the internet

`ace share` publishes an endpoint of the running workspace through a tunnel and prints its public
URL. The tunnel client is a container on the stack's own network: nothing is installed on the
host.

```sh
ace share                    # https://<words>.trycloudflare.com/ -> the default endpoint
ace share web admin          # these endpoints; --all for every one
ace share --provider ngrok   # ngrok instead of Cloudflare, with your ngrok account
ace share --hostname demo.example.com   # a hostname of your own account that stays the same
ace share --auth             # ask every visitor for a user and password, said once
ace share --rewrite-host     # for dev servers that refuse unknown hostnames (Vite, Rails)
ace share --yes              # no question: for scripts and agents
ace share --stop             # stop sharing; ace stop and ace down do it too
```

Whoever has the URL reaches the service, so `ace share` asks `[y/N]` before it publishes; `--yes`
answers for a script, and without a terminal or `--yes` it refuses. `ace status` lists what is
shared.

`--auth` works with every provider, the quick tunnel included: Ace puts a small Caddy container in
front of the service that asks for HTTP basic authentication, and the tunnel reaches the service
only through it. Ace makes the password and prints it once (it keeps only its hash), or takes
`ACE_SHARE_AUTH=user:password` from the environment. Run `ace share --auth` again for new
credentials. A webhook cannot log in, so leave `--auth` off a share that receives them.

Cloudflare's quick tunnels need no account and give a new random URL each time. For an address
that stays, use your own account:

- **Cloudflare:** install `cloudflared` and run `cloudflared tunnel login` once, choosing your
  domain. Then `ace share --hostname demo.example.com` shares one endpoint there, or set
  `ACE_SHARE_DOMAIN=example.com` and every share gets `<stack>-<endpoint>.example.com`. Ace asks
  your `cloudflared` for a tunnel named `ace-<stack>-<endpoint>` and its DNS record, and keeps both
  when the share stops, so the address is the same next time. It never overwrites a DNS record
  that points somewhere else. Remove what you no longer want with `cloudflared tunnel delete`.
- **ngrok:** the token comes from `NGROK_AUTHTOKEN`, or from the file `ngrok config add-authtoken`
  wrote if ngrok is installed. `--hostname` takes a domain reserved in your ngrok account.

The tunnel client still runs as a container; the installed tools only lend their login.

## Everyday commands

| Command                  | Action                                                               |
| ------------------------ | -------------------------------------------------------------------- |
| `ace init`               | Write `ace.yaml` from the Compose file in this folder                |
| `ace up [service ...]`   | Create the workspace if needed, start it, run startup tasks          |
| `ace status`             | Show the state of each service                                       |
| `ace logs web --follow`  | Show logs, pretty-printed                                            |
| `ace open`               | Open the default endpoint (`--print` only prints the URL)            |
| `ace share`              | Publish the default endpoint on the internet (`--stop` ends it)      |
| `ace run test -- --fast` | Run a task; words after `--` go to the task                          |
| `ace exec web ls /app`   | Run a command in a running service                                   |
| `ace restart web`        | Restart containers                                                   |
| `ace stop`               | Stop containers, keep them                                           |
| `ace down --volumes`     | Remove the stack and delete its volumes                              |
| `ace proxy status`       | Show the shared proxy state and active `.localhost` routes           |
| `ace proxy trust`        | Install the shared proxy's public root CA in your system trust store |
| `ace workspace list`     | List `default` and the named workspaces                              |
| `ace deploy prod v1.2`   | Run the project's deploy script for a published commit               |
| `ace ops prod backup`    | Run one of the project's own operations scripts                      |
| `ace doctor`             | Report tools, workspaces and stacks left behind                      |
| `ace skill install`      | Give Claude Code and Codex the Ace skill                             |

Every command with its options is in [Commands](guide/commands.md).

## Documentation

| Topic                | Guides                                                                                                                         |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Getting started      | [Install](guide/install.md) · [Examples](guide/examples.md) · [Daily use and workspaces](guide/workspaces.md)                  |
| Setting up a project | [ace.yaml and your Compose file](guide/compose.md) · [`ace.yaml` reference](guide/reference.md)                                |
| Tasks                | [Tasks, shards and heavy tasks](guide/tasks.md) · [How a task run is cleaned up](guide/task-cleanup.md)                        |
| Images and data      | [Image builds](guide/builds.md) · [Volumes: seeding and importing](guide/volumes.md)                                           |
| Shipping             | [Deploys](guide/deploys.md) · [Ops tasks](guide/ops.md)                                                                        |
| Reference            | [Commands](guide/commands.md) · [What Ace writes](guide/what-ace-writes.md) · [When something fails](guide/troubleshooting.md) |

## Contributing

The Deno and Node versions are in `.tool-versions`. Building and testing need only Deno; Node is for
lint and format.

```sh
deno task test          # the whole suite; it needs no Docker daemon
deno task check         # type-check src and tests
deno task compile       # build the single executable into dist/ace (what ./install installs)
bin/ace --help          # run straight from the checkout, without compiling
npm ci --prefix tools   # once: ESLint and Prettier, kept in tools/ so the executable leaves them out
deno task lint          # also checks the layer order and the fixtures
npm run format:check    # deno task fmt fixes what it can
```

The tests write only under `ace-tests` in `/tmp` (`ACE_TEST_ROOT` moves it) and use a fake Docker
plus real Git. They run on Linux and macOS, except that the terminal tests and several
process-cleanup tests run only on Linux; on macOS those are skipped or pass without running.

<details>
<summary>Where things are</summary>

```
bin/ace                    launcher for running from the checkout (shell script)
install                    the installer (scripts/install.sh calls it)
scripts/                   install.sh, install-smoke.sh, test.sh
skills/ace/                the skill `ace skill install` installs: SKILL.md and references/
guide/                     the documentation this README links to
src/cli.ts                 entry point
src/cli/                   parse arguments, call one operation per command, ask, render output and messages
src/core/                  the operation base, rejections, the log line, pure helpers
src/infrastructure/        processes, terminals, file locks, local sockets and paths
src/git/                   every Git command and what its output means
src/docker/                every Docker and Compose command and what its output means
src/skills/                install the skill for coding agents
src/projects/              ace.yaml: find it, load it, validate it, draft it
src/slots/                 the machine's pool of CPUs and memory that heavy tasks, shards and builds hold
src/runs/                  the runs alive on the machine and their admission
src/volumes/               seed a workspace's volumes, import the volumes of an older stack
src/stacks/                the Compose stack of one workspace: context, ports, image builds, up/stop/down/status/logs
src/tasks/                 run and exec tasks, shards, environment files and variable precedence
src/deploys/               deploy checks, the deploy script, tags and history, and ops tasks
src/workspaces/            where workspaces live and which one a folder is in; their life: create, up, list, remove, prune
src/diagnostics/           `ace doctor`
fixtures/                  example projects used by tests and by hand
checks/                    checks of the fixtures' files and of the domain boundaries, run by `deno task lint`
```

Each folder of `src` imports only from the ones listed above it, and reaches another domain only
through its operations; `deno task lint` fails on anything else. The rules are in
[AGENTS.md](AGENTS.md). Business logic lives in `src/<domain>/operations/`, one operation per file, each with
its tests in `src/<domain>/tests/`. An operation refuses by raising a rejection that carries error
identifiers; only `src/cli` turns those into messages and exit codes.

</details>

## License

Ace is licensed under the [Apache License 2.0](LICENSE).
