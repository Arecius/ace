# Install

[← Back to the README](../README.md)

## What you need

| You need                                                                     | Why                                                                                                                                                                      |
| ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Deno** (any version), only to build from a checkout                        | The installer compiles Ace with it when a checkout has no `dist/ace` yet. A release needs no Deno, and neither does the installed `ace`. Get it from <https://deno.com>. |
| **Docker with the Compose plugin** (`docker` on your `PATH`, daemon running) | Ace runs your services as Compose containers. **It is required.**                                                                                                        |
| **Git** 2.36 or later                                                        | For named workspaces (worktrees), cloning declared `repositories`, and `ace deploy`.                                                                                     |
| macOS, or Linux with `/bin/bash`                                             | Native Windows is not supported.                                                                                                                                         |

### Commands that work without Docker

**Docker is required.** Ace has no mode without it. Everything that starts, stops, inspects or runs
something in a stack needs Docker. These commands work with `docker` missing from `PATH` (checked by
running them that way):

- `ace --help`
- `ace run` (without a task name: lists the tasks)
- `ace workspace create`, `ace workspace path`
- `ace workspace list` (it shows the stack of each workspace as `unknown`)
- `ace doctor` (it reports that Docker is missing)
- `ace skill install`
- `ace deploy`, `ace plan deploy`, `ace deploys` (a deploy script that uses Docker still needs it)
- `ace ops`, `ace plan ops`, `ace help ops`, `ace help deploy` (an ops script that uses Docker still
  needs it)

Every other command fails with `process_unavailable`. The Deno runtime inside Ace first prints
`Failed to resolve 'docker' for allow-run: cannot find binary path` on standard error; that line
comes before Ace's own message and is not an Ace error.

## Install a release

```sh
curl -fsSL https://raw.githubusercontent.com/Arecius/ace/main/install | sh
export PATH="$HOME/.local/bin:$PATH"   # only if that folder is not on your PATH yet; add it to your shell profile too
ace --help
```

This needs `curl`, `tar` and `sha256sum` or `shasum`, which macOS and most Linux systems have. The
installer:

1. Refuses to replace anything at `<prefix>/ace` that is not Ace (exit 2), before downloading.
2. Downloads the executable published for your system (macOS or Linux, on `x86_64` or `aarch64`)
   and the release's `SHA256SUMS`, and installs nothing when the two do not match (exit 1).
3. Copies the executable into `~/.local/bin`.

To choose the folder, pass `--prefix`: `curl -fsSL <the same address> | sh -s -- --prefix <dir>`, or
set `ACE_INSTALL_PREFIX`. To install a version other than the latest, set `ACE_VERSION` to its tag,
such as `ACE_VERSION=v0.1.0`. To update, run the same line again. On a system no executable is
published for, the installer says so; build Ace from a checkout there.

## Build and install from a checkout

```sh
git clone https://github.com/Arecius/ace.git
cd ace
./install                     # builds ace and puts it in ~/.local/bin (pass --prefix <dir> to choose another)
export PATH="$HOME/.local/bin:$PATH"   # only if that folder is not on your PATH yet; add it to your shell profile too
ace --help
```

`./install` does this, in order:

1. Reports whether `deno` and `docker` are available (`ace install: deno found (2.4.5)`,
   `ace install: docker not found (...)`). Neither is a failure by itself: Docker is only needed to
   run stacks, and Deno only to build. It reads versions with `docker --version` and
   `docker compose version`, which do not contact the Docker daemon, so a stopped daemon cannot make
   the installer wait. If the Compose plugin is missing it says so.
2. Refuses to replace anything at `<prefix>/ace` that is not Ace (exit 2), before building anything.
3. Reuses `dist/ace` when it already exists, without Deno (`ace install: using existing dist/ace`).
   Otherwise it compiles the checkout with `deno compile` into one executable, `dist/ace`; that needs
   Deno, any version, and the installer exits 1 with a message when it is missing.
4. Copies `dist/ace` into `~/.local/bin` (or your `--prefix`, or `ACE_INSTALL_PREFIX`).

The executable holds the Deno runtime, Ace and the Ace skill; nothing else is installed, and it runs
without Deno. It is large (about 150 MB). To update, `git pull` and run `./install --build` (or
`--rebuild`); without it, the installer reuses the `dist/ace` of the earlier build. You can also hand
a prebuilt `dist/ace` to a machine without Deno: put it in the checkout's `dist/` folder and run
`./install`. `scripts/install.sh` still works and runs the same installer.

The installer replaces an earlier `ace` it installed (a compiled `ace`, or the link to a checkout's
`bin/ace` that older versions made); it refuses anything else at that path. The folder must be on
your `PATH`; the installer warns when it is not and prints the line to add.

Ace reads and writes files like any other command-line tool; the only programs it may start are
`git`, `docker`, `/bin/sh`, `/bin/bash` and the browser openers (`/usr/bin/open`,
`/usr/bin/xdg-open`). These grants are compiled in. `/bin/sh` is what starts a project's deploy,
status and ops scripts, whose own paths cannot be listed in a compiled grant. On Linux `/bin/bash`
runs the supervisor that ends Docker commands when Ace is stopped or killed, so Linux needs bash.

## The Ace skill for coding agents

To give your coding agents the Ace skill:

```sh
ace skill install
```

This writes the skill built into Ace, `SKILL.md` and the files under `references/`, to
`~/.claude/skills/ace` (Claude Code) and `$CODEX_HOME/skills/ace`, or `~/.codex/skills/ace` when
`CODEX_HOME` is not set (Codex). Running it again changes nothing; after you update Ace, run it again
to refresh the copies (it reports them as `updated`). A reference file that the new version no longer
has is removed. Ace replaces and removes only what it wrote (each reference file says so in its first
line), or a link to an Ace skill made by older versions: if anything else sits at one of those paths
or inside it, Ace leaves the whole folder alone, names it (`skill_install_conflict:<agent>:<path>`)
and still installs the other one; remove the conflict yourself and run it again. To remove the skill,
delete the two `ace` folders.
