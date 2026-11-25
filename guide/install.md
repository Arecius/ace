# Install

[← Back to the README](../README.md)

## What you need

| You need                                                                     | Why                                                                                                         |
| ---------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| **Deno 2.4.5**, to install                                                   | The installer compiles Ace with it. The installed `ace` does not need Deno. Get it from <https://deno.com>. |
| **Docker with the Compose plugin** (`docker` on your `PATH`, daemon running) | Ace runs your services as Compose containers. **It is required.**                                           |
| **Git**                                                                      | Only for projects that declare `repositories` (clones and worktrees), and for `ace deploy`.                 |
| macOS or Linux                                                               | Native Windows is not supported.                                                                            |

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

## Build and install

```sh
git clone <this repository> ace
ace/scripts/install.sh        # builds ace and puts it in ~/.local/bin (pass --prefix <dir> to choose another)
export PATH="$HOME/.local/bin:$PATH"   # only if that folder is not on your PATH yet; add it to your shell profile too
ace --help
```

`scripts/install.sh` compiles the checkout with `deno compile` into one executable, `ace`, and
copies it into `~/.local/bin` (or your `--prefix`). That executable holds the Deno runtime, Ace and
the Ace skill; nothing else is installed, and it runs without Deno. It is large (about 150 MB). To
update, `git pull` and run the installer again. The installer replaces an earlier `ace` it
installed (a compiled `ace`, or the link to a checkout's `bin/ace` that older versions made); it
refuses anything else at that path. The folder must be on your `PATH`; the installer warns when it
is not and prints the line to add.

Ace reads and writes files like any other command-line tool; the only programs it may start are
`git`, `docker`, `/bin/sh` and the browser openers (`/usr/bin/open`, `/usr/bin/xdg-open`). These
grants are compiled in. `/bin/sh` is what starts a project's deploy, status and ops scripts, whose
own paths cannot be listed in a compiled grant.

## The Ace skill for coding agents

To give your coding agents the Ace skill:

```sh
ace skill install
```

This writes the skill built into Ace to `~/.claude/skills/ace` (Claude Code) and
`$CODEX_HOME/skills/ace`, or `~/.codex/skills/ace` when `CODEX_HOME` is not set (Codex). Running it
again changes nothing; after you update Ace, run it again to refresh the copies (it reports them as
`updated`). It replaces a copy it wrote before, or a link to an Ace skill made by older versions,
and nothing else: if something else sits at one of those paths, Ace leaves it alone, names it
(`skill_install_conflict:<agent>:<path>`) and still installs the other one; remove the conflict
yourself and run it again. To remove the skill, delete the two `ace` folders.
