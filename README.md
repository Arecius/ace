# Ace

**One command to run a project's Docker Compose stack, and a second copy of it on another branch.**

[Quickstart](#quickstart) · [Everyday commands](#everyday-commands) ·
[Documentation](#documentation) · [Contributing](#contributing)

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
```

Ace never writes or rewrites your Compose files, and it keeps no state of its own between runs.

## Why Ace instead of plain Compose

If you run one stack on one branch, plain Docker Compose is enough. Ace earns its place when you
need more than one copy of the same project running at once.

- **A stack per workspace.** Each workspace has its own containers, network, ports and data.
- **The code checkout too.** A new workspace gets a Git worktree, removed again with the workspace.
- **Ports chosen per workspace.** `ace open` opens the URL of the workspace you are in.
- **Named project tasks.** `ace run test` runs in the right container of the right workspace.
- **No flags to find your project.** Ace looks for `ace.yaml` from the current folder upward.
- **Removal that refuses to delete your work.** Unsaved changes and data volumes stop it.
- **For scripts and agents.** Every command takes `--json`, and Ace ships a skill for coding agents.

## Quickstart

### 1. Install

You need Docker with the Compose plugin, Git, and Deno 2.4.5 to build. macOS or Linux.

```sh
git clone <this repository> ace
ace/scripts/install.sh     # builds ace and puts it in ~/.local/bin
ace --help
```

More in [Install](guide/install.md).

### 2. Add `ace.yaml` to your project

Put it at the project root, next to your Compose file, and publish ports through the variables Ace
passes:

```yaml
# compose.yaml
services:
  web:
    image: nginx
    ports:
      - '127.0.0.1:${ACE_PORT_WEB}:80'
```

The rules a Compose file must follow are in [ace.yaml and your Compose file](guide/compose.md), and
two complete projects are in [Examples](guide/examples.md).

### 3. Start it

```sh
ace up          # start the default services and run the startup tasks
ace open        # open the default endpoint in a browser
ace run         # list the project's tasks
ace down        # remove containers and networks, keep data volumes
```

### 4. Work on another branch

```sh
ace up -w feature             # a folder, a Git worktree on ace/feature, and its own stack
ace run test -w feature       # any command takes -w
ace workspace remove feature
```

### 5. Give your coding agents the skill (optional)

```sh
ace skill install             # for Claude Code and Codex
```

## Everyday commands

| Command                  | Action                                                        |
| ------------------------ | ------------------------------------------------------------- |
| `ace up [service ...]`   | Create the workspace if needed, start it, run startup tasks   |
| `ace status`             | Show the state of each service                                |
| `ace logs web --follow`  | Show logs, pretty-printed                                     |
| `ace open`               | Open the default endpoint (`--print` only prints the URL)     |
| `ace run test -- --fast` | Run a task; words after `--` go to the task                   |
| `ace exec web ls /app`   | Run a command in a running service                            |
| `ace restart web`        | Restart containers                                            |
| `ace stop`               | Stop containers, keep them                                    |
| `ace down --volumes`     | Remove the stack and delete its volumes                       |
| `ace workspace list`     | List `default` and the named workspaces                       |
| `ace deploy prod v1.2`   | Run the project's deploy script for a published commit        |
| `ace ops prod backup`    | Run one of the project's own operations scripts               |
| `ace doctor`             | Report tools, workspaces and stacks left behind               |

Every command with its options is in [Commands](guide/commands.md).

## Documentation

| Topic                 | Guides                                                                                                                                                              |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Getting started       | [Install](guide/install.md) · [Examples](guide/examples.md) · [Daily use and workspaces](guide/workspaces.md)                                                       |
| Setting up a project  | [ace.yaml and your Compose file](guide/compose.md) · [`ace.yaml` reference](guide/reference.md)                                                                     |
| Tasks                 | [Tasks, shards and heavy tasks](guide/tasks.md) · [How a task run is cleaned up](guide/task-cleanup.md)                                                             |
| Images and data       | [Image builds](guide/builds.md) · [Volumes: seeding and importing](guide/volumes.md)                                                                                |
| Shipping              | [Deploys](guide/deploys.md) · [Ops tasks](guide/ops.md)                                                                                                             |
| Reference             | [Commands](guide/commands.md) · [What Ace writes](guide/what-ace-writes.md) · [When something fails](guide/troubleshooting.md)                                      |

## Contributing

```sh
export PATH=/path/to/deno-2.4.5:$PATH
deno task test          # the whole suite; it needs no Docker
deno task check         # type-check src and tests
deno task compile       # build the single executable into dist/ace (what install.sh installs)
bin/ace --help          # run straight from the checkout, without compiling
npm install && deno task lint && npm run format:check   # lint also checks the layer order and the fixtures
```

The tests write only under `ace-tests` in `/tmp` (`ACE_TEST_ROOT` moves it) and use a fake Docker
plus real Git. They run the same on Linux and macOS.

<details>
<summary>Where things are</summary>

```
bin/ace                    launcher for running from the checkout (shell script)
scripts/                   install.sh, install-smoke.sh, test.sh
skills/ace/SKILL.md        the skill `ace skill install` installs
guide/                     the documentation this README links to
src/cli.ts                 entry point
src/cli/                   argument parsing, command dispatch, output and error messages
src/core/                  shared result and error types
src/projects/              ace.yaml schema, validation, loading
src/workspaces/            find the workspace, create and remove it, markers, Compose project name
src/stacks/                ports, endpoint URLs, image builds, up/stop/down/status/logs/open/restart/start
src/slots/                 the machine's pool of CPUs and memory that heavy tasks hold
src/tasks/                 run and exec tasks, shards, environment files and variable precedence
src/volumes/               seed a workspace's volumes, import the volumes of an older stack
src/deploys/               deploy checks, the deploy script, tags and history
src/ops/                   ops tasks and the help in a script's header
src/diagnostics/           isolation checks and `ace doctor`
src/infrastructure/        Docker, Compose, Git and process wrappers
fixtures/                  example projects used by tests and by hand
checks/                    checks of the fixtures' files, run by `deno task lint`
```

</details>
