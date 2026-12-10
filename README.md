# Ace

**One CLI for every Docker Compose project — and isolated copies of it per Git branch.**

Start any stack, run its tests with the same command across repos, spin up a second branch beside
the first with its own containers, ports, cookies and data, and share a running branch on the
internet with one command. Works the same for you and your coding agents.

```console
$ ace up                     # start the stack (no flags; found from cwd)
hello · default is up
  web  running (no health check)
$ ace run test               # same test command across every repo
$ ace up -w feature          # second worktree, own containers, ports and data
$ ace share -w feature       # public URL for that branch while you keep working
hello · feature is shared on the internet
  web  https://<words>.trycloudflare.com/  → http://127.0.0.1:20000/  cloudflare
```

Ace never edits your Compose files and keeps no state of its own between runs.

[Install](#install) · [Quickstart](#quickstart) · [Commands](#commands) ·
[Documentation](#documentation) · [Contributing](#contributing) · [License](#license)

## Install

Needs macOS or Linux (with `/bin/bash`), Docker with the Compose plugin, and Git 2.36+.

```sh
curl -fsSL https://raw.githubusercontent.com/Arecius/ace/main/install | sh   # installs into ~/.local/bin
```

Downloads the checksum-verified binary for your system. To build from source with
[Deno](https://deno.com) instead: `git clone https://github.com/Arecius/ace.git && cd ace && ./install`.
More options in [Install](guide/install.md).

**For coding agents (optional):**

```sh
ace skill install            # Claude Code and Codex (or: npx skills add Arecius/ace)
```

## Quickstart

**1. Add `ace.yaml` to a Docker Compose repo** — pick either way:

- **With a coding agent:** after installing the skill above, ask your agent _"Set up Ace for this
  repository."_
- **By hand:** run `ace init` next to your `compose.yaml` (answer `y` to copy volumes into new
  workspaces, or `--seed all`), apply the one-line port change it prints, and commit both files:

```diff
-      - '8080:80'
+      - '127.0.0.1:${ACE_PORT_WEB:-8080}:80'
```

```sh
git add ace.yaml compose.yaml && git commit -m 'Run with Ace'
```

<details>
<summary>Complete try-it example (<code>blog</code> repo)</summary>

Start in a Git repo `blog` with this `compose.yaml`:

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

Run `ace init` (answer `y` to seed `pages`), apply the port diff above, and commit both files.
`ace init` writes an `ace.yaml` like this (you can add project tasks under `tasks:`):

```yaml
schemaVersion: 1
project:
  id: blog
compose:
  files: [compose.yaml]
defaults:
  services: [web]
  endpoint: web
ports:
  web: { service: web, target: 80, variable: ACE_PORT_WEB, preferred: 8080 }
endpoints:
  web: { service: web, port: web }
tasks:
  test: { service: web, argv: [npm, test] }
```

</details>

**2. Run, test, branch and share:**

```sh
ace up                                     # start the default workspace
ace run test                               # run the project's declared test task
ace up -w feature                          # new worktree (ace/feature) with own ports and seeded volumes
ace open -w feature --print                # URL of the feature workspace
ace share -w feature --auth                # public tunnel URL with a one-time password
ace workspace remove feature --delete-data # asks first; keeps the Git branch
```

## What Ace handles for you

- **One vocabulary across repos.** `ace up`, `ace run test`, `ace logs` and `ace open` work the
  same whether the project is Rails, Node, Deno or Python — no memorizing per-project Makefiles or
  `docker compose exec` flags, for you or your coding agents.
- **A full stack per Git worktree.** Each named workspace gets its own containers, network, host
  ports and copied data volumes. `ace workspace remove` refuses to delete uncommitted work or data
  unless you explicitly ask.
- **No cookie clashes between branches.** Set `domain: true` on an endpoint in `ace.yaml` to get
  `https://<project>.localhost/` for `default` and `https://<project>-<name>.localhost/` for named
  workspaces (two labels prevent cross-branch cookie leaks while keeping tenant subdomains working).
  Ace runs a shared local Caddy proxy automatically with no `/etc/hosts` edits; run
  `ace proxy trust` once. See [Stack domains](guide/compose.md#stack-domains).
- **One-command branch sharing.** `ace share` publishes any running workspace through a tunnel
  container on the stack's own network — Cloudflare quick tunnels by default (no account), `--auth`
  for HTTP basic auth, `--provider ngrok` or `--hostname` for stable URLs, and `--rewrite-host` for
  dev servers like Vite or Rails. See [Commands](guide/commands.md).
- **Debugging and automation.** `ace debug` attaches to breakpoint terminals (pry, byebug, pdb) or
  prints debugger ports per workspace, and every command supports `--json` for scripts and agents.

## Commands

| Command                  | Action                                                          |
| ------------------------ | --------------------------------------------------------------- |
| `ace init`               | Generate `ace.yaml` from your Compose file                      |
| `ace up [service ...]`   | Create the workspace if needed, start it, run startup tasks     |
| `ace status`             | Show services, URLs and active share tunnels                    |
| `ace logs web --follow`  | Pretty-printed container logs                                   |
| `ace open`               | Open the default endpoint (`--print` prints the URL)            |
| `ace share`              | Publish the default endpoint via tunnel (`--stop` ends it)      |
| `ace run test -- --fast` | Run a named project task (extra args after `--`)                |
| `ace exec web ls /app`   | Run a command inside a running service                          |
| `ace debug web`          | Attach to a service terminal or print its debugger port         |
| `ace restart web`        | Restart containers                                              |
| `ace stop`               | Stop containers, keep them                                      |
| `ace down --volumes`     | Remove the stack and delete its volumes                         |
| `ace proxy trust`        | Trust the shared local proxy's root CA (see `ace proxy status`) |
| `ace workspace list`     | List `default` and named workspaces                             |
| `ace deploy prod v1.2`   | Run the project's deploy script for a published commit          |
| `ace ops prod backup`    | Run a project ops script                                        |
| `ace doctor`             | Check tools, workspaces and leftover stacks                     |
| `ace skill install`      | Install or refresh the Ace skill for Claude Code and Codex      |

Every command and flag is in [Commands](guide/commands.md).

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

Deno and Node versions are in `.tool-versions`. Building and testing need only Deno; Node is for
lint and format.

```sh
deno task test          # full suite; needs no Docker daemon
deno task check         # type-check src and tests
deno task compile       # build dist/ace (what ./install installs)
bin/ace --help          # run straight from the checkout
npm ci --prefix tools   # once: ESLint and Prettier (kept out of the compiled binary)
deno task lint          # lint, layer order, domain boundaries and fixture checks
npm run format:check    # deno task fmt fixes what it can
```

Tests write only under `/tmp/ace-tests` (`ACE_TEST_ROOT` moves it) and use a fake Docker plus real
Git. Terminal and some process-cleanup tests run only on Linux (skipped on macOS).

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
through its operations; `deno task lint` fails on anything else. See [AGENTS.md](AGENTS.md) for
the full conventions.

</details>

## License

Ace is licensed under the [Apache License 2.0](LICENSE).
