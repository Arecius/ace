---
name: ace
description: "Work in repositories managed by Ace (Deno CLI for isolated Docker Compose workspaces). Triggers on: starting/stopping stacks, running declared actions/tests/migrations/consoles, logs/status/open, optional named workspaces, doctor/recovery. Use `ace` commands; resolve context from the current directory — no project selectors or mandatory workspaces needed."
---

# Ace skill

You are working in a repository managed by **Ace**, a Deno CLI that orchestrates local Docker Compose stacks in isolated workspaces. Every command resolves context from your current directory — you do not need to specify a project or workspace when inside the checkout.

## When this skill applies

- The repository contains an `ace.yaml` manifest (or you are asked to create one).
- You see `ace` on PATH or a `bin/ace` launcher in the repository.
- The task involves starting, stopping, inspecting, or managing Docker Compose services declared by the project.

## Core commands (from `ace --help`)

### Lifecycle — bring up and tear down stacks

| Command | What it does |
|---|---|
| `ace up [-w <workspace>] [service ...] [--branch repo:branch] [--root path] [--json]` | Registers the project if needed, provisions the workspace and starts the stack. Plain `ace up` uses the default workspace at your primary checkout; `-w` creates or starts a named one. Services given are for this run only. Idempotent on re-run. |
| `ace stack up [service ...] [-w <workspace>] [--json]` | Starts the stack (detached), or only the named services. |
| `ace stack stop [service ...] [-w <workspace>] [--json]` | Stops the stack or the named services. |
| `ace stack down [-w <workspace>] [--json]` | Takes the stack down (removes containers/networks; preserves persistent data). |
| `ace start [service ...] [-w <workspace>]` | Starts services attached, streaming output in the foreground. |
| `ace restart [service ...] [-w <workspace>] [--json]` | Restarts containers, preserving persistent volumes. |

### Status and observability

| Command | What it does |
|---|---|
| `ace stack status [-w <workspace>] [--json]` | Shows container health and port mappings. |
| `ace stack logs [service] [--tail <count>] [--follow] [-w <workspace>] [--json]` | Views logs (last 200 lines by default) or follows them. At most one service. |
| `ace open [endpoint] [--print] [-w <workspace>] [--json]` | Opens the default (or named) endpoint in a browser; `--print` prints the URL instead. |

### Actions — tests, migrations, consoles

| Command | What it does |
|---|---|
| `ace run [action] [-w <workspace>] [--json] [-- args...]` | Without an action, lists the actions in the nearest `ace.yaml`; with one, runs it. Args after `--` are forwarded when the action allows it. |
| `ace task <task> [-w <workspace>] [--json] [-- args...]` | Legacy spelling of `ace run <action>`: same workspace selection, JSON and forwarded-args rules; a task name is required. |
| `ace exec <service> [-w <workspace>] [--json] -- command [args...]` | Execute a command inside a running service. |

### Diagnostics and recovery

| Command | What it does |
|---|---|
| `ace doctor [--json]` | Read-only structured diagnosis: prerequisites, manifest/state consistency, repository presence, container status, mounts, ports, labels. |
| `ace recover --workspace <name> [--resume \| --rollback] [--allow-destructive]` | Recovery handler — resumes or rolls back a failed/partial workspace operation. |

### Agent skill

| Command | What it does |
|---|---|
| `ace skill install [--json]` | Links this checkout's `skills/ace` into `~/.claude/skills/ace` and `${CODEX_HOME:-~/.codex}/skills/ace`. Idempotent; a destination that holds anything other than that link is reported and left untouched (nonzero exit, the other root still installs). No `--force`: remove the conflict and rerun. |

### Planning (dry-run)

| Command | What it does |
|---|---|
| `ace plan setup [--offline] [--json]` | Plan the project setup without side effects. |
| `ace plan up [service ...] [--json]` | Resolve and show intended changes for starting services, without clone/start/task side effects. |
| `ace plan task <task> [--json]` | Resolve and show intended changes for a task, without side effects. |

### Project and workspace management (optional)

| Command | What it does |
|---|---|
| `ace project register <manifest> [--json]` | Register a project manifest (one-time). |
| `ace project list [--json]` | List registered projects. |
| `ace setup [--offline] [--json]` | One-time project setup/provisioning. |
| `ace workspace create <name> [--services a,b] [--branch repo:branch] [--root path]` | Create an isolated named workspace. |
| `ace workspace expand <name> --services a,b` | Add services to an existing workspace. |
| `ace workspace list [--json]` | List all workspaces for the resolved project. |
| `ace workspace path <name>` | Print the filesystem path of a named workspace. |
| `ace workspace remove <name> [--delete-data] [--discard-source] [--yes]` | Remove a named workspace. |
| `ace workspace refresh <name> [--reallocate-ports] [--yes]` | Refresh a workspace (optionally reallocate ports). |

## How to work with Ace

1. **Resolve context from cwd.** If you are inside a repository that has `ace.yaml`, plain commands like `ace up` or `ace stack status` work without flags.
2. **Named workspaces are optional.** Use `-w <name>` only when you need isolation (another branch, concurrent checkout). The default workspace lives at your primary checkout — no flags needed.
3. **Service scoping.** Most stack commands accept optional service names: `ace up server` starts only that service for this run.
4. **JSON output.** Only commands whose `ace --help` line shows `[--json]` are documented to accept it (it prints a machine-readable envelope); omit it for human-readable output. `start`, `recover` and the `workspace` commands other than `workspace list` do not list it.
5. **Forwarded args.** Actions that support `forwardArgs: append` accept extra arguments after `--`: `ace run test -- --filter integration`.
6. **Interactive tasks.** Tasks declared `interactive: true` (consoles, shells) refuse `--json` and inherit your terminal.

## Common workflows

- **Start everything:** `ace up`
- **Start specific services:** `ace up server worker`
- **Check health:** `ace stack status`
- **Follow logs:** `ace stack logs --follow`
- **Run tests/migrations:** `ace run test`, `ace run migrate`
- **Open a browser endpoint:** `ace open` (or `ace open --print` to just see the URL)
- **Diagnose problems:** `ace doctor`
- **Recover a broken workspace:** `ace recover --workspace <name> --resume`

## Constraints to respect

- No project selectors or mandatory workspaces — context resolves from cwd.
- `--branch`, `--root` and `--services` are creation-only: accepted by `ace up`, `workspace create`, `workspace expand` (`--services`), `setup` and `plan setup`; rejected on every other command and on existing workspaces. `--root` needs `-w` (plain `ace up` rejects it).
- `--tail` and `--follow` only apply to `stack logs`; `--print` only to `open`.
- Interactive tasks refuse `--json`.
- Destructive effects require `--allow-destructive` plus explicit workspace selection (`-w`).
