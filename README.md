# Ace — from a normal repo checkout, `ace up` brings up your stack

Ace is a CLI that lets software teams manage local Docker Compose stacks without memorising service-specific commands. From any repository checkout that declares an `ace.yaml`, a single command brings up the declared services; named workspaces give you isolated environments for concurrent branches.

## Quick start

```sh
# 1. Install Deno 2.4.x (if not already present).
curl -fsSL https://deno.land/install.sh | sh -s v2.4.5

# 2. Install Ace (once per machine).
npm install -g ace-cli   # or your preferred installation method

# 3. From inside any repository that ships an ace.yaml:
cd ~/my-project
ace up
```

That's it. `ace up` discovers the nearest `ace.yaml`, registers the project (one-time), provisions a default workspace rooted at your checkout, and starts every service declared in the manifest. Subsequent runs from anywhere inside that repository reuse the same workspace and Docker resources — no flags, no UUIDs.

## Everyday commands

### Bring up the stack

```sh
# From any subdirectory of a repository with ace.yaml:
ace up

# Start only specific services (one-time, does not change the saved selection):
ace up server

# Start a named workspace (creates it if needed, starts it otherwise):
ace up -w feature
```

`ace up` is the primary entry point. It auto-registers a project when it finds an `ace.yaml`, provisions the default workspace (rooted at your primary checkout), and starts the stack. On repeated runs it reuses everything — installation, workspace, port reservations, Docker containers.

### Service-scoped commands

```sh
# Inspect status of all services:
ace stack status

# View logs (last 200 lines by default):
ace stack logs

# Follow logs in real time:
ace stack logs --follow

# Start services attached, streaming output (foreground, no -d):
ace start server

# Restart containers (preserves data):
ace restart

# Open the default endpoint in a browser:
ace open

# Print (do not open) the endpoint URL:
ace open --print
```

All stack commands resolve context from your current directory — you do not need `-w` when you are inside the project checkout or a named workspace root.

### Discover and run repo actions

```sh
# List every action declared in the nearest ace.yaml:
ace run

# Run a specific action (test, migrate, etc.):
ace run test

# Forward arguments to an action that supports it:
ace run test -- --filter integration

# Run on a named workspace:
ace run migrate -w staging
```

`ace run` discovers actions declared in your `ace.yaml`. It is the unified entry point for both interactive and non-interactive tasks. Use `ace task <name>` when you want the legacy single-action syntax: it is the backward-compatible execution spelling, supports `-w <workspace>`, `--json`, and forwarded args (`--`) just like `ace run`; only plain `ace run` (no action name) lists actions.

### Interactive actions: console and shell

Some tasks are declared `interactive: true` (for example, a REPL or an interactive shell). Ace runs these with inherited stdin and stdout, no timeout, and without the `-T` flag that suppresses a pseudo-terminal:

```sh
# Open an interactive console in the app service:
ace run console

# Drop into a shell inside a running service (exec-mode):
ace run shell
```

Interactive tasks refuse `--json` — they are meant for human interaction. If you need JSON output, use a non-interactive task instead.

### Named workspaces (optional isolation)

The default workspace lives at your primary checkout — you never need to name it. Named workspaces are optional: use them when you want to work on another branch or check-out concurrently while the primary checkout keeps running.

```sh
# Create and start a named workspace:
ace up -w feature-branch

# From inside that workspace, plain ace up reuses it:
cd ~/my-project-workspaces/feature-branch
ace up

# List all workspaces:
ace workspace list --json
```

Named workspaces get their own directory (or Git worktree, depending on the project's `workspaces.mode`), their own Docker Compose project name, and independent port reservations. The primary checkout's default workspace is unaffected.

## What Ace does for your team

| Command (full syntax) | What it does |
| --- | --- |
| `ace up [-w <workspace>] [service ...] [--branch repo:branch] [--root path] [--json]` | Registers the project if needed, provisions the workspace and starts the stack. Plain `ace up` uses the workspace your directory selects (the default one at the primary checkout); `-w` creates or starts a named one. Services given are for this run only. Idempotent on re-run. |
| `ace run [action] [-w <workspace>] [--json] [-- args...]` | Without an action, lists the actions in the nearest `ace.yaml`; with one, runs it. Args after `--` are forwarded when the action allows it. |
| `ace task <task> [-w <workspace>] [--json] [-- args...]` | Legacy spelling of `ace run <action>`: same workspace selection, JSON and forwarded-args rules; a task name is required. |
| `ace stack up [service ...] [-w <workspace>] [--json]` | Starts the stack (detached), or only the named services. |
| `ace stack stop [service ...] [-w <workspace>] [--json]` | Stops the stack or the named services. |
| `ace stack down [-w <workspace>] [--json]` | Takes the stack down. |
| `ace stack status [-w <workspace>] [--json]` | Shows container health and port mappings. |
| `ace stack logs [service] [--tail <count>] [--follow] [-w <workspace>] [--json]` | Views logs (last 200 lines by default) or follows them. At most one service. |
| `ace open [endpoint] [--print] [-w <workspace>] [--json]` | Opens the default (or named) endpoint in a browser; `--print` prints the URL instead. |
| `ace restart [service ...] [-w <workspace>] [--json]` | Restarts containers, preserving persistent volumes. |
| `ace start [service ...] [-w <workspace>]` | Starts services attached, streaming output in the foreground. |

`--branch`, `--root` and profile options are creation-only: they are valid on `ace up` (`--root` only together with `-w`), `workspace create` and `setup`/`plan setup`, and are rejected on an already-existing workspace and on every other command. `--tail` and `--follow` only apply to `stack logs`; `--print` only to `open`.

## Repo-defined task schema

Actions are declared in `ace.yaml` under the `tasks:` key. Each entry describes how Ace should run a task inside Docker:

```yaml
tasks:
  migrate:
    service: app          # Which Compose service to run in.
    mode: run             # "run" (one-off container) or "exec" (into a running service).
    interactive: false    # true for REPLs/shells; forces inherited I/O, no timeout.
    argv: [deno, task, migrate]  # Command to execute (passed literally, no shell expansion).
    forwardArgs: append   # "append" lets users pass extra args after --; "none" refuses them.
    dependsOn: [seed]     # Other tasks that must succeed first (topological order).
    requires: [db]        # Services that must be running before this task starts.
    timeoutSeconds: 180   # Max seconds (default 600, max 86400).
    effect: idempotent-bootstrap   # One of: read-only, writes-data, writes-source,
                                   # writes-test-data, idempotent-bootstrap, destructive.
    affectedVolumes: [database]   # Persistent volumes this task may modify (triggers --allow-destructive).
```

Key fields:

- **`mode`** — `"run"` (default) creates a one-off container; `"exec"` runs inside an existing service container.
- **`interactive`** — when `true`, Ace inherits stdin/stdout, omits `-T`, and sets no timeout. Interactive tasks refuse `--json`.
- **`effect`** — tells Ace whether the task modifies data, source, or is read-only. Destructive effects require `--allow-destructive` plus explicit workspace selection (`-w`).
- **`forwardArgs`** — `"append"` lets users pass extra arguments after `--`; `"none"` (default) refuses forwarded args with an error.
- **`dependsOn` / `requires`** — task-level and service-level ordering. A dependency failure halts all remaining tasks (stricter than the design spec).

### `ace task` backward compatibility

`ace task <name>` is the backward-compatible execution spelling. It supports `-w <workspace>`, `--json`, and forwarded args (`--`) just like `ace run`; the only difference is that plain `ace task` (no action name) is not supported — you must specify a task. For non-interactive tasks, `ace task` and `ace run` behave identically.

## Where things live

| What | Where |
| --- | --- |
| **Project manifest** | `ace.yaml` in your repository (repo-owned). |
| **Compose files** | Referenced from `ace.yaml` via `compose.files` (repo-owned). |
| **Primary checkout** | Your normal repository directory. The default workspace lives here — no copy, no worktree (unless `workspaces.mode: worktree`). |
| **Named workspace roots** | Under `<project>-workspaces/` next to the primary checkout (or a custom root). Each named workspace gets its own directory or Git worktree. |
| **Workspace markers** | `.ace/workspace.json` inside a named workspace root, containing `schemaVersion: 1`, `installationId`, and `workspaceId`. The default workspace (plain `ace up` on the primary checkout) does **not** create a marker file or add anything to your source tree — it is used in place (verified by the P8 plain-up test and the `default` branch of the source materializer). Every named workspace, directory or worktree, gets a marker. Ace uses these markers to resolve context from subdirectories of named workspaces. |
| **Global Ace state** | Under `ACE_STATE_DIR` (default: `~/Library/Application Support/ace` on macOS, `$XDG_STATE_HOME/ace` or `~/.local/state/ace` on Linux). Contains: |
|  | — `registry.json`: installations, workspaces, port reservations. |
|  | — `overlays/<workspaceId>.json`: generated Compose overlays for environment injection. |
|  | — Journal files: operation intent for recovery. |

You can override the state directory by setting `ACE_STATE_DIR` to any absolute path you have write permission for.

## Configuration

| Variable | Purpose |
| --- | --- |
| `ACE_STATE_DIR` | Absolute path to the state directory (default: platform-specific). |
| `ACE_WRITE_ROOTS` | Colon-separated list of extra directories Ace may write into (workspace roots). When set, must include every workspace root. |
| `ACE_READ_ROOTS` | Colon-separated list of directories Ace may read from. When unset, reads are unrestricted (project checkouts can live anywhere). |

Paths containing commas are rejected because Deno's permission lists cannot express them.

## Fixture applications (included)

Four generic fixture definitions ship with the repository under `fixtures/`. They require no external accounts or services.

| Fixture | Layout | What it demonstrates |
| --- | --- | --- |
| `fixtures/image-only/` | Directory workspace (no Git) | Image-only stack: nginx + busybox, persistent volumes, tasks. No source checkout needed. |
| `fixtures/deno-monorepo/` | Single Git repository, worktree workspace | Server + worker share one worktree; Deno runtime inside containers. |
| `fixtures/deno-drizzle/` | Single Git repository, worktree workspace | Full-stack: Deno app + PostgreSQL (dev/test), Drizzle migrations via a Node toolchain container. |
| `fixtures/multiple-repositories/` | Three Git repositories (backend, frontend, definition) | Multi-repository layout: separate source trees for server and web services. |

## Command reference (summary)

| Category | Commands |
| --- | --- |
| **Project** | `project register <manifest> [--json]` · `project list [--json]` |
| **Setup** | `setup [--offline] [--json]` · `plan setup [--offline] [--json]` |
| **Workspace** | `workspace create <name> [--services a,b] [--branch repo:branch] [--root path]` · `workspace expand <name> --services a,b` · `workspace list [--json]` · `workspace path <name>` · `workspace remove <name> [--delete-data] [--discard-source] [--yes]` · `workspace refresh <name> [--reallocate-ports] [--yes]` |
| **Recovery** | `recover --workspace <name> [--resume \| --rollback] [--allow-destructive]` |
| **Diagnostics** | `doctor [--json]` |
| **Planning** | `plan up [service ...] [--json]` · `plan task <task> [--json]` |
| **Actions** | `run [action] [-w <workspace>] [--json] [-- args...]` · `task <task> [-w <workspace>] [--json] [-- args...]` · `exec <service> [-w <workspace>] [--json] -- command [args...]` |
| **Stack** | `stack up [service ...] [-w <workspace>] [--json]` · `stack stop [service ...] [-w <workspace>] [--json]` · `stack down [-w <workspace>] [--json]` · `stack status [-w <workspace>] [--json]` · `stack logs [service] [--tail <count>] [--follow] [-w <workspace>] [--json]` · `open [endpoint] [--print] [-w <workspace>] [--json]` · `restart [service ...] [-w <workspace>] [--json]` · `start [service ...] [-w <workspace>]` |
| **Lifecycle** | `up [-w <workspace>] [service ...] [--branch repo:branch] [--root path] [--json]` |

Run `ace --help` for the full usage text.

## Prerequisites and installation (advanced)

Ace runs on macOS and Linux with a local Docker engine. Native Windows, remote Docker engines, and production deployment are outside the first release scope.

| Item | Version / note |
| --- | --- |
| Host OS | Designed for macOS and Linux; acceptance was demonstrated on Darwin arm64. Linux has not been verified. |
| Deno | **2.4.5** — the Ace host runtime |
| Docker | Local engine with the Compose plugin and a `docker` executable on PATH. |
| Git | 2.x — required only for repository-based workspaces (worktrees, clones) |

### How the launcher works

The `bin/ace` script is a relocatable launcher. It follows symlinks to find the checkout root, validates that `src/cli.ts` exists next to it, locates Deno on PATH, and runs the CLI with explicit scoped permissions — never `--allow-all`.

Permissions granted:

| Grant | Purpose |
| --- | --- |
| `--allow-read` (unrestricted by default) | Read project checkouts, manifests, and state. Set `ACE_READ_ROOTS` to restrict. |
| `--allow-write=<state-dir>` (plus declared write roots) | Write workspace state, Git worktrees, and journal files. |
| `--allow-env` | Read environment variables (Ace itself reads none for project or workspace selection). |
| `--allow-sys=hostname` | Resolve the local hostname for Docker project naming. |
| `--allow-net=127.0.0.1` | Port probes and health checks on loopback only. |
| `--allow-run=deno,git,docker,/bin/ln,ps,/usr/bin/open,/usr/bin/xdg-open` | Trusted executables: Deno (tasks), Git (worktrees/clones), Docker/Compose (stacks), `ln` (symlinks), `ps` (stale-lock owner death probing), `/usr/bin/open` and `/usr/bin/xdg-open` (platform browser openers, resolved by absolute path only). |

### Source development

When developing Ace itself (not using it), you run commands through the source-checkout launcher at `bin/ace`:

```sh
# From an Ace source checkout:
    bin/ace --help
    bin/ace project register fixtures/image-only/ace.yaml --json
```

The launcher validates `src/cli.ts` exists next to `bin/`, resolves Deno on PATH, and runs with the same scoped permissions as a distribution install.

### Developer agents (Claude Code / Codex)

This repository ships an Ace skill at `skills/ace/` that teaches AI coding agents how to work with Ace-managed repositories. Claude Code and Codex discover it from their skill roots, so the installer links the skill directory into both:

- **Claude Code:** `${HOME}/.claude/skills/ace`
- **Codex:** `${CODEX_HOME:-$HOME/.codex}/skills/ace`

```sh
ace skill install [--json]
```

`scripts/install-skills.sh` does the same from a source checkout without a working `ace`.

Each destination becomes a symlink to this checkout's `skills/ace` directory, so `git pull` updates the skill. Running it again is a no-op. If a destination already holds a regular file, a directory, or a symlink to somewhere else, `ace skill install` refuses to touch it, names it (`skill_install_conflict:<agent>:<path>`), installs the other destination and exits nonzero (3); there is no `--force`, remove the conflict yourself. The launcher grants write access to the two skill roots for this command only.

To try it without touching your real home, point `HOME` and `CODEX_HOME` at temporary directories:

```sh
tmp="$(mktemp -d)"
HOME="$tmp/home" CODEX_HOME="$tmp/codex" ace skill install
ls -l "$tmp/home/.claude/skills/ace" "$tmp/codex/skills/ace"
```

## What is not in scope (first release)

- Production deployment, cluster scheduling, or autoscaling.
- Remote Docker engines with local bind mounts (rejected for source-mounted workspace operations).
- Native Windows support.
- HTTPS gateway, MCP transport, or editor integration (deferred optional modules).
- Migration of existing tool installations (a future importer, not a release requirement).
- Publication or distribution packaging.

## Source layout (relevant to this walkthrough)

```
bin/ace                # Relocatable launcher (shell script)
src/cli.ts             # Composition root — signal handling, entry point
src/cli/run.ts         # Argument parsing, dispatch, envelope rendering
src/cli/up.ts          # Auto-register/setup/create/start composite (ace up)
src/cli/stacks.ts      # Stack up/stop/down/status/logs/open/restart/start handlers
src/cli/tasks.ts       # Task run and exec handlers (with destructive auth)
src/cli/workspaces.ts  # Create/expand/list/path/remove/refresh handlers
src/cli/recover.ts     # Recovery handler (resume/rollback)
src/cli/doctor.ts      # Diagnostics handler
deno.json              # Deno config: imports, tasks (check/test/lint/fmt), unstable features
fixtures/              # Generic fixture applications (image-only, monorepo, drizzle, multi-repo)
```
