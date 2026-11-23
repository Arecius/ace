# Ace

Ace starts the Docker Compose stack of a project with one command, `ace up`. It reads a small file
in your repository, `ace.yaml`, that points to your Compose files and says which services start,
which ports they get and which tasks (tests, migrations, consoles) the project has. It can also run
a second copy of the same project, on another Git branch, next to the first.

## Why Ace instead of plain Compose

If you run one stack on one branch, plain Docker Compose is enough. Ace earns its place when you
need more than one copy of the same project running at once, for example two branches side by side.
On top of Compose, Ace adds:

- **A separate stack per workspace.** A workspace is one copy of the project with its own
  containers, network, ports and data. `ace up -w feature` creates it and starts it.
- **The code checkout too.** For a project that declares a Git repository, Ace creates a Git
  worktree for the new workspace and removes it again with `ace workspace remove`.
- **Ports chosen per workspace.** For the ports you declare, each workspace gets its own host port,
  and `ace open` prints or opens the URL that matches the workspace you are in.
- **Named project tasks.** The tasks in `ace.yaml` (`ace run test`, `ace run migrate`) run in the
  right container of the right workspace.
- **No flags to find your project.** Ace looks for `ace.yaml` from the current directory upward and
  works out the workspace, so you do not pass `-f` or `-p`.
- **Removal that refuses to delete your work.** `ace workspace remove` stops when the workspace has
  uncommitted or unpublished changes, or data volumes, unless you say otherwise.
- **For scripts and agents.** Commands take `--json`, and `ace skill install` installs an Ace
  skill for Claude Code and Codex.

The cost is a second file, `ace.yaml`, and one executable on your machine. Ace reads your Compose
files; it never writes or rewrites them, and it keeps no state of its own between runs. The one
exception is the folder of slot files that heavy tasks and shards share: it says only what running
Ace processes hold now (see [What Ace writes](#what-ace-writes)).

## What you need

| You need                                                                     | Why                                                                                                         |
| ---------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| **Deno 2.4.5**, to install                                                   | The installer compiles Ace with it. The installed `ace` does not need Deno. Get it from <https://deno.com>. |
| **Docker with the Compose plugin** (`docker` on your `PATH`, daemon running) | Ace runs your services as Compose containers. **It is required.**                                           |
| **Git**                                                                      | Only for projects that declare `repositories` (clones and worktrees), and for `ace deploy`.                 |
| macOS or Linux                                                               | Native Windows is not supported.                                                                            |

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

## Install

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

Every command prints its result on standard output as a few plain lines (a table for `ace status`).
On a terminal, colour carries meaning only: green is up or done, yellow is on its way or needs a
look, red failed, dim is detail; `NO_COLOR` turns it off, and it is off when the output is not a
terminal. After `ace logs`, `ace run <task>`, `ace exec` and `ace start` Ace adds nothing, so their
output can be piped as is: what the program writes on standard output stays on standard output,
its standard error on standard error. Compose's progress lines are shortened to the service and
the step (`✓ web  started`); `ace up`, `stop`, `restart` and `down` print them on standard error
as each step happens. `ace logs` and `ace start` pretty-print each log line: a JSON line
becomes `time  LEVEL  message  key=value …` in local time, other lines stay as written with level
words such as `ERROR` coloured. `--raw` shows everything exactly as the programs wrote it. With
`--json` the result is one envelope on standard output, the programs' output goes to standard error
untouched, and Ace's progress events go to standard error as JSON lines (a step of Compose is a
`compose_step` event with the line in `context.line`); add `--quiet` to silence the events.

When standard error is a terminal, a command that has printed nothing for a moment shows one line
there with what it is doing and the seconds so far (`⠋ Starting the stack… 3s`). The line is removed
before anything else is printed and when the command ends, so it never reaches a pipe, a file or
`--json`, and it stays away once a task, `exec`, `logs` or a script writes its own output.

## What `ace.yaml` is

`ace.yaml` is a routing file. It tells Ace where your Compose files are, which services start by
default, which host ports and URLs matter, which Git repositories make up the project and which
tasks it has. It does not describe containers: that stays in **your** Compose files and Dockerfiles.

- Ace never searches for Compose files. It uses exactly the paths in `compose.files`.
- Ace never generates, rewrites or adds to your Compose content. It hands Compose some environment
  variables (see below) and checks the result.
- The file is named exactly `ace.yaml` and lives in the project root. Ace finds it by looking in the
  current directory, then its parent, and so on upward. Inside a named workspace folder it finds
  that workspace.

## Recommended layout

```
shop/                      the project: a Git repository
├── ace.yaml               the only file Ace adds
├── compose.yaml           your Compose file, wherever you already keep it
├── Dockerfile             your Dockerfiles, wherever you already keep them
├── bin/
│   └── seed.sh            project scripts live in the repository ...
└── src/ ...               ... and ace.yaml exposes them as tasks
```

- Put `ace.yaml` at the project root and list your Compose files in `compose.files`.
- Keep project scripts in the repository and expose them as tasks (`script: bin/seed.sh`).
- A project with source code should declare a **repository** (`repositories:`). Then a named
  workspace gets a real Git checkout of it. A project with no repository gets only `ace.yaml` and
  the Compose files copied into the named workspace, and its Compose file cannot bind-mount host
  folders (Ace refuses with `directory_bind_unsupported`).

## What your Compose file must do

Workspaces run side by side, so they must not fight over names and ports. Ace checks the Compose
model before it starts anything and refuses with a message when a rule is broken. It does not fix
your file.

- **Publish ports through the variables Ace passes**, on `127.0.0.1`:
  `"127.0.0.1:${ACE_PORT_WEB}:80"` (or a name of your own, see below). Every port you publish must be declared under `ports:` in
  `ace.yaml`, and every declared port must be published exactly once.
- **Use `${ACE_URL_<ENDPOINT>}` for URLs between services** instead of hard-coded `localhost:8080`.
- **Put `${ACE_NAMESPACE}` in the name of images you build** (`image: ${ACE_NAMESPACE}-app:local`,
  or a project variable with `{namespace}`), or leave `image:` out. A built image whose name does not start with the workspace's Compose
  project name is refused.
- **No `container_name`**, no `network_mode: host`, no `pid` or `ipc` of another service or the
  host, no `volumes_from`.
- **Bind mounts stay inside the project folder** (or inside a declared repository).
- **Named volumes and networks keep Compose's own names**; do not set `name:` on them. Volumes are
  `workspace` scoped unless `resources.volumes` says `scope: external`.

Variables Ace passes to Compose:

| Variable             | Holds                                                                                                                                                                         |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ACE_PROJECT_ID`     | `project.id` from `ace.yaml`.                                                                                                                                                 |
| `ACE_WORKSPACE`      | The workspace name: `default` or the name you gave.                                                                                                                           |
| `ACE_NAMESPACE`      | The Compose project name of the workspace, for example `ace-shop-feature-be2c4da0`.                                                                                           |
| `ACE_WORKSPACE_ROOT` | The workspace's project folder, where its `ace.yaml` and relative paths resolve from.                                                                                         |
| `ACE_PORT_<NAME>`    | One per declared port with a `variable:`: the host port picked for it.                                                                                                        |
| `ACE_URL_<KEY>`      | One per endpoint: its full URL, for example `http://127.0.0.1:8080/`. The key is upper-cased and anything outside `A-Z0-9` becomes `_` (`admin-ui` gives `ACE_URL_ADMIN_UI`). |

Names starting with `ACE_` are reserved; a task may not set them.

### Keeping Ace out of the Compose file

A project whose committed files must not know about Ace can name the variables itself. `variables:`
in `ace.yaml` sets any Compose interpolation variable from Ace values, and a port's `variable:` may
be any name outside `ACE_`:

```yaml
ports:
  web: { service: web, target: 3000, preferred: 3000 }
variables:
  SHOP_WEB_PORT: '{port.web}' # the host port reserved for port key `web`
  SHOP_IMAGE: '{namespace}-dev' # the workspace's Compose project name, plus a suffix
```

```yaml
# compose.yaml, which still works without Ace thanks to the defaults
services:
  web:
    build: .
    image: ${SHOP_IMAGE:-shop-dev}
    ports:
      - '127.0.0.1:${SHOP_WEB_PORT:-3000}:3000'
```

Placeholders: `{namespace}`, `{workspace}`, `{project}`, `{port.<port key>}` and
`{url.<endpoint key>}`; other text is kept as written. An unknown placeholder is refused when
`ace.yaml` loads. The rules above are checked on the rendered model, not on variable names, so the
published port must still be the reserved one and a built image's name must still start with the
namespace. These values win over the project's env files and over the shell.

### Variants

A variant is a named set of variables layered over `variables`, for a stack you sometimes run
another way (online instead of offline, another backend):

```yaml
variables:
  SHOP_OFFLINE: 'true'
variants:
  online:
    variables: { SHOP_OFFLINE: 'false' }
```

- `ace up --variant online` starts the stack with it; `ace up --set NAME=value` (repeatable) sets a
  variable for this stack without naming it in `ace.yaml`, taken literally. Order:
  `variables` < the variant < `--set`. What you pass replaces the whole variant: `--set` alone means
  no named variant.
- **It sticks to the stack.** Ace saves it in `.ace/variant.json` in the workspace folder (add
  `.ace/` to your ignores), not on the containers. `run`, `exec`, `restart`, `start`, `logs` and
  `compose` use the variant the running stack was brought up with; `stop` and `start` keep it;
  `ace down` forgets it, and the next `ace up` has none. `ace status` shows it.
- `ace up` with another variant on a running stack applies it: Compose recreates only the services
  and networks whose resolved settings changed (a scale change adds or removes containers). Volumes
  stay.
- `run` or `exec` with a `--variant` or `--set` that differs from the running stack is refused
  (`variant_mismatch`); with the stack down they are allowed.
- Variables from your shell don't reach Compose, not even through `ace compose`: pass them with
  `--set`. `--set` values are saved in plain text in `.ace/variant.json`: never pass secrets that
  way.

### Giving a new workspace a copy of another workspace's data

A named workspace starts with empty volumes. Mark a volume with `seed` and the first `ace up -w X`
gives X its own copy of that volume from another workspace, before X's services start:

```yaml
resources:
  volumes:
    pgdata: { seed: default } # or a named workspace, such as production
```

- It acts only on a volume X does not have yet. `ace down -w X -v`, then `ace up -w X`, copies it
  again. A workspace never seeds from itself. If the source workspace does not exist or has no
  such volume, X starts with an empty one and Ace says so.
- Ace stops the source's service that mounts the volume while it copies (a live database folder is
  not consistent), then starts it again. A task running in the source refuses the seed.
- It uses the cheapest way that works here, in this order:
  - **Reflink.** A clone that shares the source's blocks until either side writes: a 50 GB volume
    takes under a second and almost no disk. It needs a filesystem with reflinks (OrbStack, btrfs,
    XFS) and an image whose `cp` has `--reflink` (Debian-based, not busybox or alpine).
  - **Overlay.** The workspace's volume is an overlay over a frozen snapshot of the source's
    volume, made once (a full copy) and shared by every workspace seeded from it; each workspace's
    changes go to its own upper volume. A first write to a file copies that whole file into the
    upper (Postgres keeps tables in 1 GB files). The snapshot is not refreshed while a workspace
    uses it; it goes when the last of them goes. Checked on OrbStack; untested on Docker Desktop.
  - **Full copy**, as `ace volume import` does, with the same checks. It can stop the source's
    service for minutes, so Ace asks first; `-f` answers yes.
- `--seed-strategy reflink|overlay|copy` forces one, and fails if it cannot work here.
- `ace down -v`, `ace workspace remove --delete-data` and `ace workspace prune --volumes` also
  delete a workspace's upper volumes, and a snapshot no workspace uses any more.

### Bringing data from a stack that ran before Ace

Under Ace a workspace's volumes belong to its own Compose project, so the volumes of the stack you
ran before (project `shop`, volume `shop_pgdata`) are not used. Copy them once:

```sh
docker compose -p shop down          # the old stack; volumes stay
ace volume import --from shop --dry-run
ace volume import --from shop --move # -f to skip the question
```

- Each volume key of this workspace takes the old project's volume with the same key (Compose's
  labels, else the name `<project>_<key>`); `--map old=new` handles a renamed key. `-w` picks the
  workspace.
- The copy runs, one volume at a time, in the image of the service that mounts the volume (nothing
  is pulled; pull or build it first if it is missing), then compares path, type, size, mode and
  owner of every entry on both sides. A copy that differs is deleted; the source is never touched.
- `--move` deletes each old volume right after its copy checks out, so disk use grows by the
  largest volume only.
- Refused before anything is copied: a container (running or stopped) uses a source or target
  volume, the workspace's volume already holds data, the image is missing, or Docker lacks the disk.
- An `external` volume is not a substitute: every workspace would share it.

## Examples

Both examples below were run with `ace up` against real Docker. To try one, put its files in a new
Git repository with one commit.

### A minimal project

`ace.yaml`:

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
  web:
    service: web
    target: 80
    variable: ACE_PORT_WEB
    preferred: 8080
endpoints:
  web:
    service: web
    port: web
```

`compose.yaml`:

```yaml
services:
  web:
    image: nginx@sha256:a8b39bd9cf0f83869a2162827a0caf6137ddf759d50a171451b335cecc87d236
    ports:
      - '127.0.0.1:${ACE_PORT_WEB}:80'
```

```console
$ ace up
hello · default is up
  web  running (no health check)
$ ace open --print
http://127.0.0.1:8080/
$ ace down
hello · default is down
```

### A fuller project

A Git repository with one service that serves a folder, one tools container, a data volume, an
environment file, three tasks (one of them a script) and a startup task. `ace.yaml`:

```yaml
schemaVersion: 1
project:
  id: shop
  description: A small shop front with a tools container.

compose:
  files: [compose.yaml]

repositories:
  app:
    path: .
    baseRef: main
    environmentFiles:
      - { source: .env.example, destination: .env, workspaceSource: primary }

services:
  web:
    repositories: [app]
  tools:
    repositories: [app]

defaults:
  services: [web, tools]
  endpoint: web

resources:
  volumes:
    records:
      persistent: true

ports:
  web:
    service: web
    target: 80
    variable: ACE_PORT_WEB
    preferred: 8080

endpoints:
  web:
    service: web
    port: web
    path: /

tasks:
  seed:
    service: tools
    script: bin/seed.sh
  check:
    service: tools
    argv: [sh, -c, 'cat /data/seeded']
  shell:
    service: tools
    mode: exec
    interactive: true
    argv: [sh]

startup:
  tasks: [seed]
```

`compose.yaml`:

```yaml
services:
  web:
    image: nginx@sha256:a8b39bd9cf0f83869a2162827a0caf6137ddf759d50a171451b335cecc87d236
    ports:
      - '127.0.0.1:${ACE_PORT_WEB}:80'
    volumes:
      - ./site:/usr/share/nginx/html:ro
    environment:
      PUBLIC_URL: ${ACE_URL_WEB}
  tools:
    image: busybox@sha256:bdf57e528e45e4433820e045b29b4597825a1c9e38353532d90a01445013f82e
    command: [sh, -c, 'while :; do sleep 3600; done']
    working_dir: /app
    volumes:
      - records:/data
      - ./bin:/app/bin:ro
volumes:
  records: {}
```

Next to them are three more files, all committed on `main`. `site/index.html`:

```html
<p>shop home</p>
```

`.env.example`:

```
GREETING=hello
```

and `bin/seed.sh`, which prints `seeding` and any arguments, then writes `seeded` to `/data/seeded`:

```sh
#!/bin/sh
echo seeding "$@"
echo seeded > /data/seeded
```

Make the script executable before you commit it: `chmod +x bin/seed.sh`. Running it (the examples
show what a terminal shows; the Compose progress lines go to standard error, the rest to standard
output):

```console
$ ace up
  … tools (task)  creating
  ✓ tools (task)  created
seeding
shop · default is up
  web    running (no health check)
  tools  running (no health check)
Copied: /home/me/shop/.env
Startup tasks: seed
$ ace open --print
http://127.0.0.1:8080/
$ curl -s http://127.0.0.1:8080/
<p>shop home</p>
$ ace run
Tasks (ace run <task>):
  check
  seed   script bin/seed.sh
  shell  exec, interactive
$ ace run check
  … tools (task)  creating
  ✓ tools (task)  created
seeded
$ ace run seed -- extra args
  … tools (task)  creating
  ✓ tools (task)  created
seeding extra args
$ ace down
shop · default is down
Kept volumes: ace-shop-default-967c678d_records
```

(`seeding` comes from the startup task that `ace up` runs after the stack is up.) The first `ace up`
also copied `.env.example` to `.env` because `.env` did not exist. `--json` gives the same results as
one JSON envelope.

## `ace.yaml` reference

Required keys are marked **required**; everything else may be left out. A key not in this list is
rejected (`manifest_invalid`).

| Key                                   | Required     | Default                      | Meaning                                                                                                                                                                                                                                                        |
| ------------------------------------- | ------------ | ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `schemaVersion`                       | **required** |                              | Always `1`.                                                                                                                                                                                                                                                    |
| `project.id`                          | **required** |                              | Lower-case letters, digits and `-`, starting with a letter, at most 40 characters. Part of every Compose project name and of the default workspaces folder.                                                                                                    |
| `project.description`                 |              | none                         | Free text. Not used by Ace.                                                                                                                                                                                                                                    |
| `compose.files`                       | **required** |                              | List of at least one Compose file, relative to `ace.yaml`.                                                                                                                                                                                                     |
| `compose.projectDirectory`            |              | `.`                          | Compose's project directory, relative to `ace.yaml`.                                                                                                                                                                                                           |
| `compose.environmentFiles`            |              | `[]`                         | Files given to Compose with `--env-file`.                                                                                                                                                                                                                      |
| `compose.profiles`                    |              | `[]`                         | Compose profiles to enable.                                                                                                                                                                                                                                    |
| `compose.definitionRepository`        |              | none                         | The repository (a key of `repositories`) that holds `ace.yaml` and the Compose files, when they live in a repository of their own.                                                                                                                             |
| `repositories.<key>.path`             | **required** |                              | Folder of the repository, relative to the project directory. `.` means the project folder itself. Keys follow the same pattern as `project.id`.                                                                                                                |
| `repositories.<key>.remote`           |              | none                         | Where `ace up` clones it from when the folder is missing.                                                                                                                                                                                                      |
| `repositories.<key>.baseRef`          |              | none                         | The branch a new workspace branch starts from. Without it Ace uses the remote's default branch, and fails (`base_ref_unresolved`) when there is none.                                                                                                          |
| `repositories.<key>.requires`         |              | `[]`                         | Other repositories this one needs.                                                                                                                                                                                                                             |
| `repositories.<key>.environmentFiles` |              | `[]`                         | Files Ace copies when missing: `source`, `destination` (both relative to the repository) and `workspaceSource`: `example` (default, the source is read in the new workspace) or `primary` (read from the main checkout). Existing files are never overwritten. |
| `services.<name>.repositories`        |              | `[]`                         | Repositories whose code the service runs.                                                                                                                                                                                                                      |
| `services.<name>.buildOwner`          |              | none                         | Another service that builds the image this one uses.                                                                                                                                                                                                           |
| `services.<name>.kind`                |              | `daemon`                     | `daemon` or `oneshot`. A one-shot service cannot be in `defaults.services`.                                                                                                                                                                                    |
| `services.<name>.gitAccess`           |              | `false`                      | Accepted, not used by Ace today.                                                                                                                                                                                                                               |
| `services.<name>.buildCpus`           |              | `2`                          | CPUs an image build of this service holds from the machine's pool while it runs. See [Copies share their image builds](#copies-share-their-image-builds).
| `defaults.services`                   | **required** |                              | The services `ace up` starts. At least one.                                                                                                                                                                                                                    |
| `defaults.endpoint`                   |              | none                         | The endpoint `ace open` opens.                                                                                                                                                                                                                                 |
| `workspaces.mode`                     |              | none                         | `worktree` or `directory`. `directory` together with `repositories` is refused.                                                                                                                                                                                |
| `workspaces.root`                     |              | `../<project id>-workspaces` | Where named workspaces are created, relative to `ace.yaml`.                                                                                                                                                                                                    |
| `workspaces.branchPrefix`             |              | `ace/`                       | Branches are named `<branchPrefix><workspace name>`.                                                                                                                                                                                                           |
| `resources.volumes.<name>.scope`      |              | `workspace`                  | `workspace` or `external`.                                                                                                                                                                                                                                     |
| `resources.volumes.<name>.persistent` |              | `true`                       | `false` marks a disposable volume: `workspace remove` deletes it without `--delete-data`.                                                                                                                                                                      |
| `resources.volumes.<name>.purpose`    |              | `development`                | `development`, `test` or `cache`. Informational.                                                                                                                                                                                                               |
| `resources.volumes.<name>.seed`       |              |                              | A workspace (`default` or a named one) whose copy of this volume a workspace that lacks it gets at `ace up`. Only with `scope: workspace`. See "Giving a new workspace a copy of another workspace's data". |
| `ports.<key>.service`                 | **required** |                              | The service that publishes it.                                                                                                                                                                                                                                 |
| `ports.<key>.target`                  | **required** |                              | The container port.                                                                                                                                                                                                                                            |
| `ports.<key>.variable`                |              | none                         | The variable Compose reads the host port from: capitals, digits and `_`, outside `ACE_` (`ACE_PORT_*` still allowed). Unique. Or place the port with `{port.<key>}` in `variables`. |
| `ports.<key>.protocol`                |              | `tcp`                        | `tcp` or `udp`.                                                                                                                                                                                                                                                |
| `ports.<key>.preferred`               |              | none                         | The host port to try first (1024–65535). Without it Ace starts looking at 20000.                                                                                                                                                                               |
| `ports.<key>.host`                    |              | `127.0.0.1`                  | The only value allowed.                                                                                                                                                                                                                                        |
| `variables.<NAME>`                    |              | `{}`                         | A Compose interpolation variable set from Ace values: `{namespace}`, `{workspace}`, `{project}`, `{port.<key>}`, `{url.<endpoint>}`. Names outside `ACE_`. |
| `variants.<name>.variables`           |              | `{}`                         | Variables `ace up --variant <name>` layers over `variables`; same names and placeholders. |
| `endpoints.<key>.service`             | **required** |                              | The service behind it.                                                                                                                                                                                                                                         |
| `endpoints.<key>.port`                | **required** |                              | A `tcp` port key of the same service.                                                                                                                                                                                                                          |
| `endpoints.<key>.scheme`              |              | `http`                       | `http` or `https`.                                                                                                                                                                                                                                             |
| `endpoints.<key>.path`                |              | `/`                          | Starts with `/`.                                                                                                                                                                                                                                               |
| `tasks.<name>`                        |              | `{}`                         | See below. Names: lower-case, digits, `:` and `-`.                                                                                                                                                                                                             |
| `startup.tasks`                       |              | `[]`                         | Tasks `ace up` runs, in order, after the stack is up.                                                                                                                                                                                                          |
| `deploy.<environment>`                |              | `{}`                         | See [Deploys](#deploys). Names are lower-case slugs.                                                                                                                                                                                                           |
| `deploy.<environment>.ops.<task>`     |              | `{}`                         | See [Ops tasks](#ops-tasks). Names as for `tasks`.                                                                                                                                                                                                             |
| `routing`                             |              | none                         | Accepted, not used by Ace today.                                                                                                                                                                                                                               |

Endpoint keys match `^[a-z][a-z0-9_-]*$`, and two keys may not give the same `ACE_URL_` variable.
Two ports may not publish the same service, target and protocol.

### Tasks

A task runs one command in a container of one service. Give it **exactly one** of:

- `argv`: the command and its arguments, as a list.
- `script`: a path to a file in the project, such as `bin/seed.sh`. It must be relative, with no
  `..` segment. Ace runs it as written; a name with no folder, `test.sh`, becomes `./test.sh`. Ace
  does not check that the file exists or is executable: the container runs it and reports its own
  error and exit code. Your Compose file must make the file visible in the container, as the example
  does with `./bin:/app/bin:ro`.

| Key                      | Default                                  | Meaning                                                                                                    |
| ------------------------ | ---------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `service` (**required**) |                                          | The service the task runs in.                                                                              |
| `repository`             | none                                     | The repository its `environmentFiles` are relative to. Needed when the service maps to several.            |
| `mode`                   | `run`                                    | `run`: a new container (`compose run --rm --no-deps`). `exec`: inside the running service (it must be up). |
| `interactive`            | `false`                                  | Attach the terminal. Not allowed with `--json`.                                                            |
| `requires`               | `[]`                                     | Services started (and waited for) first.                                                                   |
| `dependsOn`              | `[]`                                     | Tasks run first, once each.                                                                                |
| `forwardArgs`            | `append` for `script`, `none` for `argv` | `append` passes the words after `--` to the command.                                                       |
| `targetedArgv`           | none                                     | For `argv` tasks only: the command used instead of `argv` when arguments are forwarded.                    |
| `environmentFiles`       | `[]`                                     | Files read into the task's environment, in order.                                                          |
| `environment`            | `{}`                                     | Variables set for the task. They win over files.                                                           |
| `timeoutSeconds`         | `600`                                    | Longest run, up to 86400.                                                                                  |
| `parallel`               | none                                     | Run the task as several shards at once. See [Running a task in shards](#running-a-task-in-shards).         |
| `cpus`                   | none                                     | CPUs held from the machine pool and enforced on its one-off container. See [Heavy tasks take turns](#heavy-tasks-take-turns). |
| `memory`                 | none                                     | With `cpus`: memory held from the pool and enforced on the one-off container (`2g`).                                                 |

The environment reaches the container with `-e KEY=VALUE`.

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

Plain `ace down` refuses with `stack_task_running` while a task run is live in the same
workspace, including while it waits for an image pull or container creation. Stop the named task
with Ctrl-C in its terminal, or use `ace down --force` to cancel every run owner and wait for cleanup
before removing the stack. If an owner has not ended within 30 seconds, down reports
`stack_task_cancel_timeout` and leaves teardown pending. Shards name their run once. Dead runs left
after SIGKILL are still swept by plain `ace down`; runs in other workspaces or projects do not block it.

`ace exec` follows Docker exec semantics: killing Ace with SIGKILL leaves the command it started
inside the shared service container running. Ctrl-C also ends the Ace client without ending that
container process. A command that exits normally ends its own process. Stop the command inside
its container, wait for it to finish, or use `ace down` to remove the service container.

### Running a task in shards

A test suite that grew to hundreds of tests can take long enough that you stop running it. Most of
that time one CPU works while the others wait. Add a `parallel` block to the task, and `ace run test`
starts several copies of it at once, called shards, in the same workspace stack. Each shard is a
one-off container of the task's service with two variables set:

- `ACE_SHARD`: which shard this is, from `1`.
- `ACE_SHARDS`: how many shards run.

Ace does not split the work. Your project decides what each shard runs, usually by test file:

```yaml
tasks:
  test:
    service: app
    script: bin/test.sh
    requires: [db]
    timeoutSeconds: 1800
    parallel:
      shards: auto # or a number from 1 to 64
      max: 6 # the most shards `auto` picks
      cpus: 1.5 # per shard; budgeted, and the container's CPU limit
      memory: 1g # per shard; budgeted, and the container's memory limit
      shardSetup: test:db # runs before each shard
      shardTeardown: test:db-drop # runs after each shard, always
  test:db:
    service: app
    script: bin/create-test-db.sh # a database per shard, named from ACE_SHARD
  test:db-drop:
    service: app
    script: bin/drop-test-db.sh
```

An example `bin/test.sh` that gives each shard every Nth test file:

```sh
#!/bin/sh
set -eu

# Arguments after `--` name the tests to run: run just those.
if [ "$#" -gt 0 ]; then
  exec bin/run-tests "$@"
fi

shard=${ACE_SHARD:-1}
shards=${ACE_SHARDS:-1}
files=$(find tests -name '*_test.*' | sort |
  awk -v k="$shard" -v n="$shards" '(NR - 1) % n == k - 1')

if [ -z "$files" ]; then
  echo "shard $shard of $shards: no test files"
  exit 0
fi

exec bin/run-tests $files
```

With 4 shards, shard 1 takes files 1, 5, 9..., shard 2 takes 2, 6, 10..., and so on. The files are
sorted first, so every shard sees the same list.

How many shards run, first match wins:

1. `ace run test --shards 3` runs 3.
2. Words after `--` (`ace run test -- tests/cart_test.sh`) run 1 shard, since you named what to run.
3. A number in `shards` runs that many.
4. `auto` runs as many as fit, up to `max`: the machine's pool (see
   [Heavy tasks take turns](#heavy-tasks-take-turns)) divided by `cpus` (and the engine's memory
   divided by `memory`, when set), minus what other Ace runs on this machine hold right now.

To run the suite serially, as before, use `ace run test --shards 1`.

| Key                      | Default | Meaning                                                                                              |
| ------------------------ | ------- | ---------------------------------------------------------------------------------------------------- |
| `parallel.shards`        | `auto`  | `auto`, or a number from 1 to 64.                                                                    |
| `parallel.max`           | `4`     | The most shards `auto` picks, 1 to 64.                                                               |
| `parallel.cpus`          | `1`     | CPUs per shard; fractions such as `0.5` are fine. Counted against the machine and set as the limit.  |
| `parallel.memory`        | none    | Memory per shard, as Docker writes it (`512m`, `1g`, `1.5GB`). Counted and set as the limit.         |
| `parallel.shardSetup`    | none    | A task run before each shard, with that shard's `ACE_SHARD` and `ACE_SHARDS`.                        |
| `parallel.shardTeardown` | none    | A task run after each shard, with the same variables; it runs after a failure or Ctrl-C too.        |

`shardSetup` and `shardTeardown` name other tasks, as `dependsOn` does (`task_unknown` when the task
is missing, `dependency_cycle` when it leads back). `task_parallel_invalid` refuses a `parallel`
block on an `interactive` task or on one with `mode: exec`, and an `interactive` `shardSetup` or
`shardTeardown`: each shard is a container of its own, and shards run side by side, so none of
them gets the terminal.

While the shards run:

- **Every line is prefixed with its shard**, `[2/4]`, so the output of all shards can be read
  together.
- **No shard stops the others.** A failing shard does not cancel the rest, so one run shows every
  failure.
- **Ctrl-C or the task timeout ends every shard container and still runs the teardowns**, each
  bounded by its own timeout. Each shard's `timeoutSeconds` counts from when it holds its slots, so
  a shard waiting for other runs is not running out of time; when it comes, the shard's setup or
  task ends and shows as `timed out`, with `operation_timeout`. Ctrl-C also ends shards still
  waiting.
- **Each shard's container gets its CPU and memory limits** through a temporary Compose override for
  that run; your Compose files are not changed.

At the end Ace prints a table with each shard's result and a total line. A result is one of `ok`,
`failed` (the task exited non-zero), `setup failed`, `teardown failed`, `cancelled` (Ctrl-C) or
`timed out` (the task timeout). The command has one exit code: `0` when every shard passed,
otherwise non-zero with `task_shard_failed` (`124` with `operation_timeout`, `130` after Ctrl-C).
Each shard step that was ended holds its own container name the way a plain task does. After the
teardowns Ace also looks once more for containers of the shards that were ended and removes those
it finds. If one cannot be listed or removed, or a name cannot be held, the shard's errors and the
run's hold `cleanup_incomplete` and the run exits `6`, whatever ended it.
With `--json` the result holds each shard's outcome and how the number of shards was chosen.

If a `dependsOn` task fails, no shard starts. The run still fails with `task_shard_failed`, next to
the task's own error, and its first line says which task failed; with `--json` the shards block has
no results and `notStarted` names that task. Its `count` and `choice` are `null` for `auto`, which
is only worked out once the shards are about to start.

All Ace processes on a machine share one CPU and memory budget, so two workspaces running their
suites at the same time do not both take the whole machine. They share it through a folder,
`$XDG_RUNTIME_DIR/ace/slots` (without that variable, an `ace-slots-<uid>` folder in the temporary
folder; `ACE_SLOTS_DIR` overrides both). Each shard, while it runs, listens on a holder socket
there, named for what it holds, and removes it when it ends; it first binds under a short-lived
binding name and renames it once it listens. If the process is killed first, its socket file stays,
but it counts for nothing, because nobody listens on it any more, and the next Ace run that reads
the folder removes it. An empty `pool.lock` file, which Ace locks for the moment it
takes to count and add a holder, and the folder itself stay. Ace records no durations and no
history of earlier runs.

### Heavy tasks take turns

Several workspaces, worktrees or projects can each start their test suite or end-to-end run at
the same moment, and together they ask more of the machine than it has: every run gets slower, none
finishes sooner, and timeouts and port races follow. Give a heavy task `cpus` (and `memory`, if you
like) and it takes turns with every other heavy run of yours on the machine, whichever project or
workspace started it:

```yaml
tasks:
  e2e:
    service: desktop
    script: bin/e2e.sh
    cpus: 4 # what one run of it really uses, its services included
  build:
    service: app
    argv: [npm, run, build]
    cpus: 2
  lint:
    service: app
    argv: [npm, run, lint] # no cpus: never waits
```

- **The pool** is three quarters of the Docker engine's CPUs (12 of 16), so the stack's own
  services, the desktop and the engine keep room. `ACE_HOST_CPUS=10` sets it for every run started
  from that shell; it is a setting of the machine, so it lives in the environment, not in
  `ace.yaml`. Memory is budgeted only for tasks that declare `memory`, against the engine's memory.
- **What a run holds:** a task with `cpus` holds them while it runs, its `dependsOn` tasks each
  their own while they run. A task with a `parallel` block holds `parallel.cpus` per shard, so a run
  of 4 shards at 3 CPUs holds 12. `cpus` beside `parallel`, or `memory` without `cpus`, is refused
  with `task_cost_invalid`. A task asking for more than the whole pool is refused with
  `slot_request_exceeds_capacity` before it waits.
- **Container limits:** a `mode: run` task gets its declared `cpus` and `memory` as Docker limits
  through a temporary Compose override used only for that run. Shards use `parallel.cpus` and
  `parallel.memory` per container. Long-running service containers keep their Compose settings;
  tasks without `cpus` get no additional limits.
- **Build concurrency:** Ace exports `ACE_TASK_CPUS` as the declared CPUs rounded down, at least
  `1` (per shard for parallel tasks). For example, a shell script can set
  `export CARGO_BUILD_JOBS="$ACE_TASK_CPUS"`. Ace does not set build-tool-specific variables.
  Tasks without a CPU declaration receive no Ace-provided `ACE_TASK_CPUS`.
- **Exec tasks:** `mode: exec` cannot limit an existing shared container. Its `cpus` and `memory`
  remain pool bookkeeping only; `ACE_TASK_CPUS` is still available to size jobs. This preserves
  existing manifests. Use `mode: run` when you need enforced container limits.
- **Count what the run really uses.** A test shard that also starts a database and object storage
  uses more than its test runner: count them all. The pool is only as good as these numbers.
- **A waiting run says so**, on stderr, with who holds the pool:
  `[e2e] waiting for a machine slot: 11 of 12 CPUs held by shop-review/test (4 shards), shop/build`,
  and `[e2e] got a machine slot after 42s` when it starts. Shards show the wait in their table's
  slot-wait column; `--json` carries it as `slotWaits` (per task) or per shard.
- **The timeout starts when the run holds its slots.** Waiting is not running; Ctrl-C ends a wait.
- **`ace run e2e --no-wait`** (or `ACE_NO_WAIT=1` in the environment) starts at once, even over the
  pool. What it holds still counts, so the next runs wait for it.
- **`ace slots`** lists what the pool holds and who holds it: the stack (project and workspace), the
  task, the shard, the CPUs and the process id. A run that was killed holds nothing: the system
  closes its socket, and it drops out of the list.

### Copies share their image builds

The default folder and every named workspace of a project build the same images from the same
code most of the time. Ace builds each one once and lets the other copies reuse it:

- **What counts as the same build:** the service's build settings as Compose resolves them (build
  arguments, target, Dockerfile), the Dockerfile itself, and every file Git sees in the build folder:
  tracked files, changed ones and untracked ones that are not ignored. Paths count relative to the
  copy's folder, so two copies of one commit build the same image wherever they are.
- **Reuse:** after a build Ace tags the image `ace-build-<project id>:<hash>-<seconds>s`. A copy whose
  inputs match tags that image with its own name instead of building, and says so:
  `[build] reused the app image from an identical build (saved about 84s)`. Nothing changed in the
  same copy is the same case, so a warm `ace run` or `ace up` skips the build entirely.
- **Builds at the same moment:** two copies that need the same new build build it once; the second
  waits, says `[build] waiting for an identical build by <stack> to finish`, then reuses it.
- **A build holds CPUs** from the machine's pool ([Heavy tasks take turns](#heavy-tasks-take-turns))
  while it runs: `services.<name>.buildCpus`, 2 by default. `--no-wait` on `ace run` covers the build
  too.
- **Files Git ignores are not inputs.** A Dockerfile that copies one (an ignored `.env`, a generated
  file) can reuse an image built with another version of it. `ace up --build` builds anyway and
  replaces the shared image; it also rebuilds a stack that is already running.
- **Not shared:** a build folder outside Git, a remote build context, or `additional_contexts`. Those
  build every time, as before.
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

### Deploys

`ace deploy` runs **your** deploy script for one exact published commit and notes the outcome as a
Git tag on `origin`. Like `ace run`, Ace gives the verb and the project declares the script. Ace
resolves the ref, makes the safety checks, starts the script and pushes the tag. Your script does the
build, copy, install, health check and rollback; Ace has no notion of any of those, and it is not a
deployment system.

```yaml
deploy:
  homelab:
    script: scripts/deploy-homelab.sh
    status: scripts/deploy-status.sh
    environmentFiles: [.env.deploy]
    timeoutSeconds: 3600
```

Environment names are lower-case slugs. An environment takes **exactly one** of `argv` or `script`,
as a task does. A script is relative with no `..` segment, must exist at the deployed commit and
must be committed executable.

| Key                | Default | Meaning                                                                                                                                                 |
| ------------------ | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `repository`       | none    | The repository to deploy, when the project declares several. Without it: the Git checkout holding `ace.yaml`.                                           |
| `status`           | none    | A script `ace deploys <environment>` runs after the history, to show what is deployed now. Relative, with no `..` segment. See [the history](#the-deploy-history-and-the-status-script). |
| `environmentFiles` | `[]`    | Files read from your checkout, in order, into the script's environment. They are gitignored, so they are not in the worktree. A missing one is refused. |
| `timeoutSeconds`   | `3600`  | Longest run, up to 86400.                                                                                                                               |
| `tags`             | `push`  | Where the deploy tag goes: `push` to origin, `local` in your checkout only, `off` for no tag. See [the deploy tag](#the-deploy-tag).                    |

```sh
ace plan deploy homelab v1.2   # what would happen; nothing runs
ace deploy homelab v1.2        # a tag, a commit, a branch name, or a revision such as HEAD~1
ace deploy homelab main -- --fast
ace deploys                    # what was deployed, newest first; asks origin
ace deploys homelab            # that environment, then its status script
```

Ace checks, in this order, and stops at the first failure:

| Check                                                                              | Refused with                 |
| ---------------------------------------------------------------------------------- | ---------------------------- |
| The environment is declared.                                                       | `deploy_environment_unknown` |
| A declared `repository` path is a Git root of its own, not a folder inside one.    | `deploy_repository_missing`  |
| The working tree is clean: untracked files count, ignored ones do not.             | `deploy_tree_dirty`          |
| `git fetch --prune origin` and `git ls-remote --tags origin` work.                  | `deploy_fetch_failed`        |
| The ref names a commit.                                                            | `deploy_ref_unresolved`      |
| A tag the ref names is at the same commit on `origin`, if `origin` has it.         | `deploy_tag_differs`         |
| A branch or a tag of `origin` reaches the commit, so it is published.              | `deploy_commit_unpublished`  |
| A branch name means `origin/<branch>`; a local branch that differs from it fails.  | `deploy_branch_differs`      |
| The folder the deploy runs from exists at the commit.                              | `deploy_folder_missing`      |
| The script exists at the commit and is executable.                                 | `deploy_script_missing`, `deploy_script_not_executable` |
| The environment files exist, can be read and parse, no variable starts with `LD_` or `DYLD_`, in any case, with a value, and no value holds a NUL. | `deploy_environment_file_missing`, `deploy_environment_file_unreadable`, `deploy_environment_file_malformed`, `deploy_environment_refused`, `deploy_environment_value_refused` |
| A temporary folder can be made and, for a script, can run programs.                | `deploy_temp_unavailable`, `deploy_temp_not_executable` |

A name that is both a tag and a branch is refused with `deploy_ref_ambiguous`: write
`refs/tags/<name>` or `origin/<name>`.

`ace deploy` reads refs as `origin` has them right now. It fetches with prune, so a branch deleted on
`origin` no longer counts, and it reads `origin`'s tags once, comparing each by the commit it holds:
a tag at another commit there is refused, and a tag at the same commit publishes a commit that is on
no branch. Tags under `deploy/` never publish anything, so a commit from a deleted branch does not
stay deployable because it was deployed once; a `deploy/` tag given as the ref is refused unless a
branch of `origin` holds its commit. A tag on `origin` you never fetched does not resolve: run
`git fetch origin tag <name>` first. `HEAD` is the commit you have checked out, never `origin`'s default branch, and revisions such
as `HEAD~1` resolve like a sha, through the same published check.

`ace plan deploy` makes the same checks without touching the network, so its answer is as of the last
fetch: it sees neither a deleted branch nor a moved tag. It reports every failed check instead of the
first one, including the environment files and variables when the ref does not resolve. A commit
that only a local tag reaches passes with a `note` on the check, also in `--json`, saying that it
cannot be confirmed without the network and that `ace deploy` will confirm it.

The script runs on the host, not in a container, from a temporary detached Git worktree of the commit
in a new `ace-deploy-*` folder of the system's temporary folder. An old version therefore deploys
with its own script and code. The folder is removed afterwards, also after a failure or Ctrl-C.
`TMPDIR` moves it: set it when the temporary folder is a small `tmpfs`, which a build can fill, or a
mount that forbids running programs, where a script cannot start.
Submodules are not populated in the worktree; a script that needs them runs
`git submodule update --init` itself. Standard input is closed. The script gets the host environment, then the environment files, then:

| Variable             | Value                                                                |
| -------------------- | -------------------------------------------------------------------- |
| `ACE_DEPLOY_ENV`     | The environment name.                                                |
| `ACE_DEPLOY_REF`     | The ref as you typed it.                                             |
| `ACE_DEPLOY_COMMIT`  | The full commit sha.                                                 |
| `ACE_DEPLOY_VERSION` | `git describe --tags --always --exclude 'deploy/*'` at the commit.   |
| `ACE_PROJECT_ROOT`   | The project's own checkout.                                          |

Keep hosts, users and paths in those files. Their values never appear in plan output, `--json`, trace
events or warnings; only file and variable names do.

The script's standard output and error pass through unchanged, and `--json` puts them on standard
error, as for a task. A failed script exits `5` with `deploy_failed`, a timeout `124`, Ctrl-C `130`.
On a timeout or Ctrl-C Ace sends `SIGTERM` to the script and everything it started, then `SIGKILL`
after five seconds. A process the script leaves running on success keeps running, but it does not
hold `ace deploy` up. `ace deploy` needs no Docker unless your script does.

#### The deploy tag

When the script has run to an end, whatever the result, `ace deploy` pushes **one tag** to `origin` of
the repository it deployed:

```text
deploy/<environment>/<start time, UTC, yyyymmddThhmmssZ>-<result>
deploy/homelab/20261031T050817Z-succeeded
```

The result is `succeeded`, `failed`, `timed_out` or `cancelled`. The tag is lightweight, points at the
deployed commit, is pushed with `git push origin <sha>:refs/tags/<tag>` from your checkout and is
never forced. **This is the only thing Ace ever pushes**, and running `ace deploy` is your consent to
that one push. `ace plan deploy` shows the prefix and pushes nothing.

- No local tag is created, but `git fetch` brings these tags in like any others, so they appear in
  your local `git tag` lists. Ace's own version and published checks ignore them.
- A refused deploy pushes nothing, and neither does a cancel before the script starts.
- The push has its own 2 minute deadline and never prompts. Ace says when it starts the push, so a
  wait for an SSH agent's key approval (1Password, for example) is not taken for a hang. It still
  runs after Ctrl-C and after a timeout; a second Ctrl-C abandons it.
- If the push fails, the deploy has still happened. Alone that is `deploy_tag_push_failed`, exit `7`,
  with the exact command to push the tag by hand, and it says when the push was abandoned or hit its
  deadline. Ace also records the tag in that repository as `refs/ace/pending/<tag>`, which `git tag`,
  a fetch and a push never see, so `ace deploys` still shows the deploy (see below). After a failed, cancelled or timed-out script, the script's identifier and exit code
  stay, and `deploy_tag_push_failed` is added.
- Two deploys of one environment that start in the same second and end with the same result want the
  same tag. The second is `deploy_tag_push_failed`, of the same commit or another: Ace adds no suffix
  and forces nothing, so `origin` shows one deploy. The message says when the tag was already there.
- A `pre-push` hook of the repository runs on this push too, within the 2 minutes.
- If Ace's own output goes away, as in `ace deploy homelab main | head -1`, the rest of the output is
  dropped and the deploy carries on: the script runs to its end, the tag is pushed, the worktree is
  removed and the exit code is the usual one for the result. A closed terminal that sends Ace
  `SIGHUP` is a cancel.
- A crash pushes no tag: after a `kill -9` of Ace or a power loss, `ace deploys` does not show that
  deploy. Nothing else remembers it.

`tags: local` makes the same tag in your checkout with `git tag` and pushes nothing, so a deploy
never waits on origin's key approval. The history is then this machine's only. A push of all your
tags (`git push --tags`, or `push.followTags`) publishes them, so leave those off in that
repository. `tags: off` makes no tag: the deploy leaves no record and `ace deploys` lists nothing for
that environment. A failed local tag is `deploy_tag_failed`, exit `7`.

With the default `push`, an SSH agent that asks for approval per use (1Password, for example) asks
once per deploy, and `ace deploys` asks again. SSH connection sharing makes one approval last a
while; in `~/.ssh/config`:

```text
Host github.com
  ControlMaster auto
  ControlPath ~/.ssh/cm-%C
  ControlPersist 10m
```

#### The deploy history and the status script

`ace deploys [environment]` reads `git ls-remote --tags origin 'refs/tags/deploy/*'` and nothing else,
so every machine sees the same history and a local tag never counts. It lists the time, environment,
result, short commit and, when the commit is in your checkout, its `git describe` version, newest
first. Without an environment it reads every repository a deploy environment uses and merges them,
and checkouts with the same `origin` URL count once.
An environment with `tags: local` is read from your checkout's own `deploy/` tags instead, and
one with `tags: off` has no history. Tag names Ace cannot read are skipped and counted. If `origin` cannot be reached within 2 minutes the
command stops with `deploy_history_unreachable` (exit `3`) and says which it was, Git's refusal or the
deadline: there is no local copy of origin's history to fall back to.

The one local addition is a deploy whose tag push failed. It is listed apart, under "Not on origin
yet, recorded here", with the command that pushes its tag (`pending` in `--json`), and it is still
listed when `origin` cannot be reached (`report.pendingDeploys`), though the command still fails.
Once `origin` has that tag, the next `ace deploys` removes the local record.
The history has no typed ref and no exit code: only the tag's name and commit.

`ace deploys <environment>` then runs that environment's `status` script, if it declares one, to show
what is running now. Plain `ace deploys` never runs one, so it contacts no servers.

- It runs from your checkout as it is now, not a worktree, with no clean-tree check, and started the
  same way as a deploy script. A script of a declared `repository` runs in that checkout.
- It gets the host environment, the environment files, `ACE_DEPLOY_ENV` and `ACE_PROJECT_ROOT`, and
  has 60 seconds.
- Its output passes through as for a task, after the history. `--json` puts it on standard error and
  carries `status: { exitCode }`, or `null` when none is declared.
- A non-zero exit, the deadline, a missing or non-executable script, a missing environment file or a
  refused variable is a warning on standard error, also in `--json` as `status.warning`, and the
  command still exits `0`, because the history was shown. A warning names the file or the variable,
  never a value.

### Ops tasks

Instead of typing Ansible or SSH lines by hand, you run `ace ops homelab backup`. Ace gives you the
verb, the listing, the plan and the help; your script owns how it reaches the server. Ace does not
connect to anything itself, and it keeps no record that a task ran: no file, no tag, no push.

```sh
ace ops                              # every environment with its tasks
ace ops homelab                      # the tasks of one environment
ace help ops homelab backup          # what the task does, from its script's header
ace plan ops homelab backup          # what would run; nothing runs
ace ops homelab backup               # asks, then runs it
ace ops homelab backup --yes -- --full
```

Tasks go under the environment:

```yaml
deploy:
  homelab:
    script: scripts/deploy-homelab.sh
    environmentFiles: [.env.deploy]
    ops:
      backup:
        script: scripts/ops/backup.sh
        timeoutSeconds: 3600
      logs:
        script: scripts/ops/logs.sh
        readOnly: true
      disk:
        argv: [ssh, server, df, -h]
        summary: Show the disk use of the server.
        readOnly: true
```

| Field            | Default | Meaning                                                                                                                  |
| ---------------- | ------- | ------------------------------------------------------------------------------------------------------------------------ |
| `script`, `argv` | none    | Exactly one. A `script` is a relative path with no `..` segment; `argv` runs as written.                                  |
| `summary`        | none    | One line, on an `argv` task only (`ops_summary_invalid` on a `script`, whose summary comes from its header).             |
| `readOnly`       | `false` | A read-only task never asks for confirmation.                                                                            |
| `timeoutSeconds` | `600`   | At most `86400`. A task following output ends at this deadline too, so give it a long one.                               |

A task uses its environment's `environmentFiles`; there is no list per task. An `ops` block does not
change what `ace deploy` requires of the environment, so it still needs its `script` or `argv`.

**How a task runs.** From the primary checkout as it is now, like a status script: no clean-tree
check, no ref, no worktree, no fetch. With a `repository`, from that repository's checkout. From a
named workspace it still runs on the primary checkout, and listings and plans read the same files
the run would use. It starts the way a deploy script does, through `/bin/sh` with its own shebang.
The script gets the host environment, the environment files, `ACE_DEPLOY_ENV`, `ACE_OPS_TASK` and
`ACE_PROJECT_ROOT`. Arguments after `--` are appended. Values from environment files never appear in
Ace's own output; what your script prints is its own.

Its standard input is your terminal. When standard input, standard output and standard error are all
the terminal, and there is no `--json`, the script takes Ace's place as the foreground job, exactly as
if you had typed it: it can `read` an answer, follow a log, or run a program that prompts on
`/dev/tty`, such as `ssh` or `sudo` asking for a password, and it sees a terminal on its output.
Ctrl-C goes straight to the script and its children, and Ace exits `130` whatever the script does
about it.

With `--json`, or when you redirect either stream, the output passes through Ace untouched: on
standard error with `--json`, with standard output carrying the envelope alone. If Ace's own output
goes away, the rest of it is dropped and the task runs to its end. The script then runs in a session
of its own: it can still `read` standard input, but `/dev/tty` does not open, so a program that
prompts there fails. Use keys or an SSH agent for such a run. The same holds without a terminal, or
when Ace itself was started in the background.

**Confirmation.** A task that is not `readOnly` asks `Run backup on homelab? [y/N]` on a terminal.
`y` or `yes`, in any case, runs it; anything else stops it with `ops_declined` and runs nothing.
`--yes` skips the question. With no terminal, or with `--json`, and no `--yes`, it is refused with
`ops_confirmation_required`. `--yes` on a read-only task is accepted and does nothing.

Refusals come before the question, so nobody confirms a task that cannot start, in this order:

| Refused when                                                                 | Identifier                                                                                                                                                              |
| ---------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The environment or the task is not declared.                                 | `ops_environment_unknown`, `ops_task_unknown`                                                                                                                           |
| The script is missing, no regular file, or you cannot read and run it.       | `ops_script_missing`, `ops_script_not_executable`                                                                                                                       |
| An environment file or a variable cannot be used, by the rules of a deploy.  | `ops_environment_file_missing`, `ops_environment_file_unreadable`, `ops_environment_file_malformed`, `ops_environment_refused`, `ops_environment_value_refused`          |
| A task on a terminal has no usable temporary folder.                         | `ops_temp_folder_unusable`                                                                                                                                              |
| The task is not read-only and nobody can confirm it.                         | `ops_confirmation_required`                                                                                                                                             |

A script that fails is `ops_failed`, exit `5`, with its exit code. A timeout is `operation_timeout`,
exit `124`, and Ctrl-C or a closed terminal is `operation_cancelled`, exit `130`. Each ends the script
and whatever it left running: `SIGTERM`, then `SIGKILL` after five seconds. A process that left the
script's process group, such as a daemon, is its own. A script that succeeds may leave a background
process running on purpose. `Ctrl-Z` on a task stops it for good: it ends as a failure.

`ace plan ops <environment> <task> [-- args]` shows the command, the summary, whether it is
read-only, the environment file names and variable names, the timeout and what this very command
would do about the question: ask, not ask, or, with `--json` or no terminal and no `--yes`, be refused
with `ops_confirmation_required`. That last one is reported and the plan still exits `0`. A plan runs
nothing, and a plan that would be refused by a check shows every reason. Listings and plans take
`--json`.
Listings need no Docker, no network and no environment files.

#### Help in a script's header

A script documents itself in the first comment block after the shebang, starting with
`# ace: <one-line summary>`:

```sh
#!/usr/bin/env bash
# ace: Back up the database and settings to the server.
#
# Usage: ace ops homelab backup -- [--full]
# Needs DEPLOY_HOST in .env.deploy.
```

The `# ace:` line is the line right after the shebang, or line one when there is none. A blank line
there, or an empty summary, means no help. The block ends at the first line that is not a `#` comment,
so any language with `#` comments works. Line endings may be CRLF, terminal control characters are
removed from what is printed, and a binary, unreadable or non-UTF-8 script simply has no help.

`ace help ops <environment> <task>` prints that header, or the `summary:` of an `argv` task, and
`ace help deploy <environment>` prints the deploy script's header and its status script's. Both read
the file in the current checkout, run nothing, read no environment file and need neither Docker nor
the network. `ace ops` shows the summary. `ace doctor` warns, without failing, about each declared
deploy, status or ops script with no header or that cannot be read, and each `argv` task with no
`summary:`.

## Daily use

Run these from any folder inside the project.

```sh
ace up                    # start the default services (and run the startup tasks)
ace status                # the state of each service
ace logs web              # last 200 lines (--tail 50, --follow)
ace open                  # open the default endpoint in a browser (--print: only print the URL)
ace run test              # run a task            (ace run alone lists them)
ace run test -- --fast    # words after -- go to tasks that accept them
ace run test --shards 1   # a task with a parallel block, run serially
ace exec web ls /app      # a command in a running service (`--` before it is optional)
ace restart web           # restart containers
ace start                 # start in the foreground, attached, until you press Ctrl-C
ace stop                  # stop containers, keep them
ace down                  # remove containers and networks, keep data volumes
ace down --volumes        # the same, and delete this stack's volumes (-v for short)
```

`ace down --volumes` is `docker compose down --volumes`: it deletes the volumes the Compose file
declares for this stack, and never one marked `external`. It asks nothing, so scripts can call it;
`--json` lists the deleted volumes in `deletedVolumes`. Run it in a checkout before you delete the
folder, as nothing can find that folder's volumes once it is gone (`ace doctor` lists what is left).

`ace up` clones missing repositories that have a `remote`, copies missing environment files, starts
`defaults.services` (or the services you name: `ace up web`), waits until they are ready and runs
`startup.tasks`. It always starts `defaults.services`; Ace does not remember what you started last.
It prints each service it started with its container id (shortened in the examples above) and its
state: `ready` (its healthcheck passed), `unverified` (it has no healthcheck) or `exited` (a
one-shot service that finished).

Before it does any of that, `ace up` looks at the workspace's containers. When
every service it would start already has a running container, it starts nothing, sets nothing up and
runs no startup task, and says so. As with `docker compose up`, that is a success (exit 0);
`--json` gives `{ "alreadyRunning": true, "workspace": …, "services": […] }`:

```console
$ ace up
shop · default is already up (services: web, tools). Nothing was started and no setup or startup task ran; ace restart restarts it.
```

`-d`/`--detach` is accepted and changes nothing: `ace up` always runs detached.

When only some of those services are running, or their containers exist but are stopped (after
`ace stop` or an interrupted run), `ace up` starts what is missing. The services listed are
the ones the command would start, with the services they depend on.

`ace plan up` shows what `ace up` would do without doing it: the repositories it would clone, the
environment files it would copy (under `setup`), the services it would start and their ports.
`ace plan task <task>` shows what a task would run.

### Working on another branch: named workspaces

```sh
ace up -w feature         # create the workspace "feature" and start it
ace open -w feature       # the URL of that workspace
ace run test -w feature   # any command takes -w
```

`ace up -w feature` creates, next to your project:

- a folder, `../<project id>-workspaces/feature` (or `<workspaces.root>/feature`);
- for each declared repository, a Git worktree in that folder on the branch `ace/feature`
  (`<branchPrefix>feature`). An existing branch of that name is used as it is; a new one starts at
  `baseRef`. `--branch repo:name` picks another branch for one repository;
- the environment files and, where no worktree provides them, `ace.yaml` and the Compose files;
- a small `.ace/` folder inside it (see below).

Then it starts the stack. The stack has its own Compose project, its own containers, network and
volumes, and its own host ports: the preferred port when it is free, otherwise the next free one.
Running `ace up -w feature` again starts only what is not running; when all of it is running it
says it is already up, as above.

Git works inside the workspace's containers too. A worktree's `.git` is a file that points into the
main checkout's Git folder, which a container mounting only the workspace cannot reach. So for each
service whose bind mount holds a worktree's root, Ace also mounts that Git folder read-only at its
own path. Reading the commit, branch or tags works; writing (commit, fetch) does not.

Workspace names are lower case letters, digits, `-` and `_`, start with a letter, at most 40
characters. `default` is not a name you can give: it always means the project's own checkout, and it
cannot be created or removed as a named workspace. Both are refused with
`workspace_default_protected` (exit 3):

```console
$ ace workspace create default
workspace_default_protected: default is the project's own checkout: it cannot be created or removed as a named workspace.
```

To create a folder without starting anything, give a real name: `ace workspace create feature`.

You can also work from inside the workspace folder: run commands there **without** `-w` and Ace uses
that workspace. From inside a workspace, `-w default` or `-w other` still reaches the others.

```sh
ace workspace list        # default and the named workspaces, with their folder and whether their
                          # stack is running, stopped or none
ace workspace path feature
ace workspace remove feature
```

## What Ace writes

Ace keeps no state between runs. Each command looks at `ace.yaml`, the folders, Git and Docker.
The one runtime exception is the slot folder below, which says only what running Ace
processes hold now. Everything Ace writes:

- **Named workspace folders**, under `../<project id>-workspaces/<name>` or `workspaces.root`.
- **A `.ace/` folder inside each named workspace**: `workspace.json` (the project, the workspace
  name and the main checkout's path), a `.gitignore` containing `*`, so Git never sees it, and,
  when a service mounts a worktree, `git-mounts.json`: an extra Compose file with the read-only
  Git mounts, rewritten by every command. Do not edit it.
- **Git worktrees and branches** named `<branchPrefix><name>` in each declared repository.
- **Copied files**: environment files declared under `repositories`, and in a named workspace
  `ace.yaml` and the Compose files where no worktree provides them. `ace up` also
  creates a missing environment file in the main checkout; it appears as an untracked file in
  `git status`, so add it to your `.gitignore`.
- **Shared build tags**: `ace-build-<project id>:<hash>-<seconds>s` on each image Ace built, so
  other copies of the project can reuse it. `ace images prune` removes the unused ones.
- **Docker objects**, one Compose project per workspace, named
  `ace-<project>-<workspace>-<8 hex digits>`. The digits come from the workspace folder's path. Ace
  finds a workspace's containers, networks and volumes by Compose's own project label.
- **Pending deploy tags**: `refs/ace/pending/deploy/...` refs in a deploy's repository, one per
  deploy whose tag push failed, removed by `ace deploys` once `origin` has the tag.
- **Temporary deploy worktrees**, in an `ace-deploy-*` folder of the temporary folder, removed when
  the deploy ends. Only a `kill -9` of Ace or a power loss can leave one behind: `git worktree list`
  shows it, and `git worktree remove --force <path>` clears it.
- **One Git tag per deploy on `origin`**, the only thing Ace pushes (see
  [the deploy tag](#the-deploy-tag)). It lives in your remote, not on your machine.
- **The slot folder**, `$XDG_RUNTIME_DIR/ace/slots` (or `ace-slots-<uid>` in the temporary
  folder, or `ACE_SLOTS_DIR`), created by the first heavy task or shard. It keeps an empty
  `pool.lock` file and one holder socket per heavy task or shard while it runs, plus a short-lived
  binding file while a holder starts, and a `builds/` folder with an empty `builds.lock` and one
  socket per image build in progress, which tells an identical build to wait. A shard removes its
  socket when it ends; one left by a killed
  process counts for nothing and the next run that reads the folder removes it. Nothing in it holds
  durations or history. Without `XDG_RUNTIME_DIR` and `ACE_SLOTS_DIR`, finding the folder creates
  and at once deletes an empty `ace-uid-*` file in the temporary folder, to learn the user id from
  its owner. A task with CPU limits also writes a temporary Compose override with its CPU and memory
  limits, removed when the run ends.

Ace writes **nothing in your home folder** (except the two links of `ace skill install`), **nothing
in the project root** except what is listed above, and no state or log files anywhere (the slot
folder above holds only what running processes hold now). `ace ops`
adds nothing to this list: Ace is a tool, not a record, so a task leaves no file, no tag and no push
of Ace's own. Starting a task on a terminal takes a temporary file in `TMPDIR`: Ace reads the task's
process group from it before the script starts, and the file lasts no longer than the task. Without
a writable `TMPDIR` such a task is `ops_temp_folder_unusable`, before any question; a run whose
output passes through Ace needs no such file.

What follows from that:

- Ports are kept while a workspace's containers exist, also after `ace stop`. After
  `ace down` they are chosen again, and may differ.
- Moving or renaming a project folder changes its Compose project names (the hash comes from the
  path). The stack started from the old path keeps running under the old name and is not listed by
  `ace doctor`; remove it with `docker compose --project-name <old name> down` (`docker ps` shows
  the name). The `.ace/workspace.json` of named workspaces still names the old path, and
  `ace doctor` reports them as `workspace_marker_mismatch`.
- If you delete a named workspace folder by hand, its stack keeps running. `ace doctor` lists it as
  an orphan, with its volumes and two commands:

  ```json
  "orphans": [
    {
      "composeProject": "ace-shop-orphan-5029c5b4",
      "containers": 2,
      "command": "docker compose --project-name ace-shop-orphan-5029c5b4 down --remove-orphans",
      "volumes": [
        "ace-shop-orphan-5029c5b4_records"
      ],
      "deleteDataCommand": "docker volume rm ace-shop-orphan-5029c5b4_records"
    }
  ],
  ```

  `command` removes the containers and the network and leaves the volumes. `deleteDataCommand`
  **deletes the data** in those volumes; run it only when you no longer want them (`volumes` is
  empty and `deleteDataCommand` is `null` when the stack has none). The same list comes from
  `docker volume ls --filter label=com.docker.compose.project=<composeProject>`.

  Once the containers are gone the stack is no longer an orphan, but its volumes remain.
  `ace doctor` then lists them in a section of their own, `leftoverVolumes`:

  ```json
  "leftoverVolumes": [
    {
      "composeProject": "ace-shop-orphan-5029c5b4",
      "volumes": [
        "ace-shop-orphan-5029c5b4_records"
      ],
      "deleteDataCommand": "docker volume rm ace-shop-orphan-5029c5b4_records",
      "note": "Volumes named like this project's workspaces, with no stack and no workspace folder. A project whose id starts with this one's can have volumes named the same way: check them before deleting. The command deletes their data."
    }
  ],
  ```

  Docker keeps no folder or project id on a volume, only the Compose project name, so Ace can only
  go by the name: a project `shop-admin` can have volumes named like those of `shop`. Ace skips any
  name that still has containers and any workspace of this project that exists (its data volumes
  after `ace down` are never listed), but check the names before you run the command.
  `deleteDataCommand` **deletes the data**.

## Removing

### A workspace

```sh
ace workspace remove feature            # asks you to confirm; --yes skips the question
```

It removes the workspace's containers and networks, its volumes, its Git worktrees and its folder.
It stops before removing anything when:

- the workspace holds **uncommitted changes, untracked files or commits that no other branch has**:
  pass `--discard-source` to remove it anyway. A copied environment file does not count;
- it has **data volumes** (every volume not marked `persistent: false` in `ace.yaml`): pass
  `--delete-data`;
- it is `default`: the main checkout is never removed (`workspace_default_protected`, exit 3).

Without `--yes` the command asks you to confirm. When there is no terminal to ask on (a script, a
pipe) it removes nothing and fails with `confirmation_required` (exit 2): pass `--yes`:

```console
$ ace workspace remove other
confirmation_required: ace workspace remove asks you to confirm and there is no terminal to ask on. Pass --yes to confirm it.
```

The refusals for data volumes (`data_deletion_not_authorized`, exit 2) and for unsaved work
(`workspace_dirty`, exit 3) come before anything is removed.

The Git branch is left in place, and the output lists the branches left (`branchesLeft`). Delete a
branch yourself with `git branch -D ace/feature` when you no longer want it. Running the command
again after an interruption finishes the job.

### Stacks whose folder is gone

```sh
ace workspace prune             # lists, asks, then removes; -f skips the question
ace workspace prune --volumes   # also deletes the volumes left behind
ace workspace prune -a          # also removes the images Compose built for them (--all)
```

Like `docker system prune`, for this project's stacks only, from any checkout of it (a clone
elsewhere, a deleted named workspace):

- a stack whose containers ran from a folder that no longer exists loses its containers and
  networks, and with `--volumes` its volumes;
- a stack with no container left (only networks, or volumes) that is not a workspace of this checkout
  loses its networks, and with `--volumes` its volumes. Nothing records where such a stack ran, so a
  checkout elsewhere that is only `down` looks the same: read the list before you answer.
- with `-a` (`--all`, as in `docker system prune -a`), both also lose the images Compose built for
  them, and a stack of which only built images are left is removed too. Images carry the stack's
  name but no folder, so the same caution holds; a removed image costs a rebuild, not data. An image
  a container still uses stays, as Docker refuses to remove it.

This checkout's own workspaces are never touched, nor a stack whose folder is still there, nor an
external volume. Another project whose id starts with this one's can have names of the same shape
(`ace-shop-…` and `ace-shop-api-…`); the list shows each stack's name. Without `-f`, a script or
`--json` gets `confirmation_required` (exit 2) with the list in `report.prune`; `--json -f` lists
what was removed in `stacks`.

### Ace from a project

1. `ace down` in the default workspace and in every named workspace (`-w <name>`).
2. `ace workspace remove <name> --yes` for each named workspace (add `--delete-data` to delete its
   volumes, `--discard-source` to drop unsaved work). `ace workspace list` shows them.
3. Delete the data volumes of the default workspace if you want them gone: `ace down --volumes`.
4. Delete the leftover `ace/*` branches and the empty `../<project id>-workspaces` folder.
5. Delete `ace.yaml`, and the `.env` files Ace copied if you do not want them.

To remove Ace itself, delete the `ace` executable that `scripts/install.sh` installed, the two
`ace` skill folders and the checkout. Ace keeps nothing else on your machine.

## When something fails

- Errors name the identifier, which tool refused (`git`, `docker`, `docker compose`) and the tool's
  own message. Read that message first.
- Exit codes: `0` success; `2` the command or the project files are invalid; `3` something else
  refused (a workspace is dirty, a port is taken...); `4` Docker, Compose or a program could not
  run; `5` a task, deploy or ops script failed; `6` cleanup did not finish; `7` a deploy ran but its tag
  did not reach `origin`; `124` timed out; `130` cancelled.
- Every command is safe to run again after an interruption (Ctrl-C, a closed terminal, a crash). It
  continues from what exists.
- `ace up` on a stack that is already running says so, changes nothing and exits 0 (see Daily use). Two `ace up` for the **same** workspace started at the very same moment cannot
  see each other: both may call Compose, and Docker can refuse one with a name conflict. Ace looks
  at the containers again then. If the other command's stack is running, it is already up; if not, you get `stack_start_conflict` (exit 3) with Docker's own
  message: run `ace up` again. (In six real rounds of two simultaneous `ace up`, Docker never
  refused either; both succeeded.)
- `ace doctor` is read-only. Inside a project it reports: the Docker, Compose and Git versions; the
  manifest; for each workspace whether its Compose model passes Ace's checks; stacks whose workspace
  folder is gone, with their volumes and the commands that remove them; volumes left behind by
  stacks that are gone (`leftoverVolumes`); and workspace folders whose marker is unreadable or
  names another workspace. Outside a project it reports only the tools.

## Commands

| Command                                                                    | What it does                                                                              |
| -------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `ace up [-w <workspace>] [service ...] [--branch repo:branch] [--build] [--variant <name>] [--set NAME=value] [--seed-strategy reflink\|overlay\|copy] [-f] [--json]` | Create the workspace if needed, clone and copy what is missing, start, run startup tasks. `--build` builds images even when an identical build exists. Seeds the volumes ace.yaml marks with `seed` that the workspace lacks; `-f` lets a full copy stop the source's service. |
| `ace stop [service ...] [-w <workspace>] [--json]`                         | Stop containers.                                                                          |
| `ace down [-w <workspace>] [--volumes] [--force] [--rmi local] [--json]`                           | Remove containers and networks; keep data volumes unless `--volumes` (`-v`).              |
| `ace status [-w <workspace>] [--json]`                                     | Show the state of each service. `ace ps` is the same.                                     |
| `ace logs [service] [--tail <count>] [--follow] [--raw] [-w <workspace>] [--json]` | Show logs, pretty-printed; `--raw` as written. |
| `ace restart [service ...] [-w <workspace>] [--json]`                      | Restart containers.                                                                       |
| `ace start [service ...] [-w <workspace>]`                                 | Start in the foreground.                                                                  |
| `ace open [endpoint] [--print] [-w <workspace>] [--json]`                  | Open an endpoint, or print its URL.                                                       |
| `ace run [task] [--shards <n>] [--no-wait] [-w <workspace>] [--json] [-- args...]` | List the tasks, or run one; a task with a `parallel` block runs in shards. `--no-wait` starts without waiting for the machine's slots. |
| `ace exec [-w <workspace>] [--json] <service> command [args...]`           | Run a command in a running service. Everything after the service is the command's.        |
| `ace workspace create <name> [--branch repo:branch] [--json]`              | Create a named workspace without starting it.                                             |
| `ace workspace list [--json]`                                              | List `default` and the named workspaces and the state of their stacks. Also `ls`.         |
| `ace workspace path <name>`                                                | Print a workspace's folder.                                                               |
| `ace workspace remove <name> [--delete-data] [--discard-source] [--yes]`   | Remove a named workspace. Also `rm`, with `-v` for `--delete-data` and `-f` for `--yes`.  |
| `ace workspace prune [--volumes] [-a] [-f]`                                | Remove this project's stacks whose folder is gone; `--volumes` deletes their volumes, `-a` their built images. |
| `ace plan up [service ...] [--json]`                                       | Show what `ace up` would clone, copy and start, with the ports.                           |
| `ace plan task <task> [--json]`                                            | Show what a task would run.                                                               |
| `ace deploy <environment> <version\|branch> [--raw] [--json] [-- args...]` | Run the project's deploy script for that published commit.                                |
| `ace plan deploy <environment> <version\|branch> [--json] [-- args...]`    | Show what `ace deploy` would do, as of the last fetch.                                    |
| `ace deploys [environment] [--json]`                                       | List what was deployed, newest first, from `origin`; with an environment, run its status script. |
| `ace ops [environment] [--json]`                                           | List the ops tasks of every environment, or of one.                                       |
| `ace ops <environment> <task> [--yes] [--json] [-- args...]`               | Run one of the project's own scripts from the checkout as it is now.                      |
| `ace plan ops <environment> <task> [--yes] [--json] [-- args...]`          | Show what `ace ops` would run.                                                            |
| `ace help deploy <environment> [--json]`                                   | Print the help in the headers of the environment's scripts.                               |
| `ace help ops <environment> <task> [--json]`                               | Print the help in the header of the task's script.                                        |
| `ace doctor [--json]`                                                      | Report tools, workspaces, orphan stacks and bad markers, and warn about scripts with no help. |
| `ace skill install [--json]`                                               | Install the Ace skill for Claude Code and Codex.                                          |
| `ace slots [--json]`                                                       | Show the machine's CPUs that heavy tasks and shards hold, and which runs hold them.       |
| `ace images prune [--legacy] [--dry-run] [--json]`                                                | Remove this project's built images that no container uses; this checkout's default workspace stays.  |
| `ace volume import --from <project> [--map old=new] [--move] [--dry-run] [-f] [-w <workspace>] [--json]` | Copy the volumes of a stack that ran before Ace into this workspace's own; `--move` deletes each old one once its copy checks out. See "Bringing data from a stack that ran before Ace". |

Docker's spellings work too: `ace --version`, `--format json` for `--json`, `ace ps`, `workspace ls`
and `workspace rm`.

`ace compose <command> [args...]` runs any `docker compose` command on the workspace's stack (`ace
compose images`, `ace compose build`, `ace compose exec web sh`): Ace adds the project name, files
and environment, the terminal goes to Compose, and the exit code is Compose's. Compose's own options
before the command (`-p`, `-f`) are refused, so it cannot reach another stack. It skips Ace's own
checks (a live task run does not stop `ace compose down`): prefer the Ace command where one exists.
Variables from your shell don't reach Compose (`X=1 ace compose up -d` ignores `X`): Ace hands it
only its own, the project's `variables` and the running stack's variant; set one with `ace up --set`.

`--quiet` works on every command. `--json` prints one envelope (`schemaVersion`, `invocationId`,
`operation`, `projectId`, `workspace`, `result`, `report`) instead of readable output.

## For contributors

```sh
export PATH=/path/to/deno-2.4.5:$PATH
deno task test          # the whole suite; it needs no Docker
deno task check         # type-check src and tests
deno task compile       # build the single executable into dist/ace (what install.sh installs)
bin/ace --help          # run straight from the checkout, without compiling
npm install && npm run lint && npm run format:check
```

The tests write only under `ace-tests` in `/tmp` (`ACE_TEST_ROOT` moves it) and use a
fake Docker plus real Git. They run the same on Linux and macOS.

```
bin/ace                    launcher for running from the checkout (shell script)
scripts/                   install.sh, install-smoke.sh, test.sh
skills/ace/SKILL.md        the skill `ace skill install` links
src/cli.ts                 entry point
src/cli/                   argument parsing, command dispatch, output and error messages
src/core/                  shared result and error types
src/environment/           environment files and variable precedence
src/projects/              ace.yaml schema, validation, loading
src/workspaces/            find the workspace, create and remove it, markers, Compose project name
src/stacks/                ports, endpoint URLs, up/stop/down/status/logs/open/restart/start
src/tasks/                 run and exec tasks
src/diagnostics/           isolation checks and `ace doctor`
src/infrastructure/        Docker, Compose, Git and process wrappers
fixtures/                  example projects used by tests and by hand
```

## Root-written files in task worktrees

Task containers that run as root can create directories the host user cannot empty in a
bind-mounted deploy worktree or named workspace. Prefer running task services as the host uid
and gid in Compose:

```yaml
services:
  test:
    user: "${UID}:${GID}" # or numeric ids, for example "1000:1000"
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
