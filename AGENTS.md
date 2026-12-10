# Working in this repository

A short guide for coding agents; people may find it useful too. The commands and a map of the
folders are in the README's [Contributing](README.md#contributing) section.

## What Ace is

A command-line tool that runs a project's Docker Compose stack, and a copy of it per Git worktree.
One executable, TypeScript on Deno. It keeps no state of its own: what it knows, it reads from
Docker, Git, the filesystem and the project's `ace.yaml`.

## Checking a change

```sh
deno task check          # types
deno task lint           # ESLint, the layer order, the domain boundaries, the fixtures
npm run format:check     # deno task fmt fixes what it can
deno task test           # needs no Docker daemon; pass file paths to run a few
```

`npm ci --prefix tools` once gives lint and format. Lint enforces most of what follows, so when in
doubt, run it.

## How the code is organized

- **By domain**, under `src/<domain>/`, each with `operations/`, `queries/`, `lib/` and `tests/`.
  `src/cli/` is the only layer that talks to the person.
- **Logic lives in operations**: one per file, declared with `operation({...})` from
  `src/core/operation.ts`, named `Domain.Name` and called with `.execute(...)`. Refusals are raised
  in `validate` as error identifiers (`reject('manifest_exists')`); `src/cli/output.ts` turns them
  into messages. The base writes the log lines.
- **Domains talk through operations.** Another domain's `queries/` and `lib/` are private; its types
  are fine to import, and a few domains offer one public file, `<domain>/<domain>.ts`.
- **A domain knows the ones below it, not the ones above.** The order is in the README's folder
  map. When a lower domain needs something a higher one knows, its caller passes the answer in.
  Which domain talks to which is `DOMAIN_MAP` in `checks/domainBoundaries.ts`.
- **Git commands live in `src/git/`, Docker and Compose commands in `src/docker/`.**
- **No state.** Ace writes no record files or caches; `guide/what-ace-writes.md` lists what it does
  write.

## Tests

- Tests sit next to the code (`src/<domain>/tests/`), or in `tests/` for whole commands, and come
  with the change. A bug fix brings a test that failed before it.
- They assert exact values: the error identifier, the command, the lines.
- They use a fake Docker (`tests/helpers/`, each domain's `tests/fakes.ts`) and real Git, and write
  only under the test root.
- A few run only on Linux (terminals, process cleanup). If you touch those areas on macOS, say that
  you could not run them.

## Good to know

- Please do not run the real `ace` or `docker` against the machine as part of a change; the fakes
  are there for that.
- When a command or its output changes, `README.md`, `guide/` and `skills/ace/` change with it.
- Fixtures and examples use neutral names (`acme`, `shop`).
- Commit messages are one plain line that says what is now true.
