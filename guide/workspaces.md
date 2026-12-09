# Daily use and workspaces

[← Back to the README](../README.md)

## Daily use

Run these from any folder inside the project.

```sh
ace up                    # start the default services (and run the startup tasks)
ace status                # services, URLs of what runs and share tunnels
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

### What `ace up` does

`ace up` clones missing repositories that have a `remote`, copies missing environment files, starts
`defaults.services` (or the services you name: `ace up web`), waits until they are ready and runs
`startup.tasks`. It always starts `defaults.services`; Ace does not remember what you started last.
It prints each service it started with its container id (shortened in the [examples](examples.md)) and its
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

If the definition changed since the containers were created (a Compose file added or edited), it
adds `The definition of web has changed since its containers were created; ace up --build applies
it.` `ace restart` restarts the same containers and applies nothing. It compares the hash Compose
puts on each container, which does not cover `build`, `depends_on`, `profiles`, `replicas`,
`pull_policy` or the top-level `volumes`, `networks`, `configs` and `secrets`.

`-d`/`--detach` is accepted and changes nothing: `ace up` always runs detached.

When only some of those services are running, or their containers exist but are stopped (after
`ace stop` or an interrupted run), `ace up` starts what is missing. The services listed are
the ones the command would start, with the services they depend on.

### Planning

`ace plan up` shows what `ace up` would do without doing it: the repositories it would clone, the
environment files it would copy (under `setup`), the services it would start and their ports.
`ace plan task <task>` shows what a task would run.

## Working on another branch: named workspaces

```sh
ace up -w feature         # create the workspace "feature" and start it
ace open -w feature       # the URL of that workspace
ace run test -w feature   # any command takes -w
```

`ace up -w feature` creates, next to your project:

- a folder, `../<project id>-workspaces/feature` (or `<workspaces.root>/feature`; a clone can
  [say its own](#two-clones-of-one-project)); for a project
  [below the top of its repository](#a-project-below-the-top-of-its-repository), a folder next to
  the repository;
- for each declared repository, a Git worktree in that folder on the branch `ace/feature`
  (`<branchPrefix>feature`). An existing branch of that name is used as it is; a new one starts at
  `baseRef`. `--branch repo:name` picks another branch for one repository;
- the environment files and, where no worktree provides them, links to the project's `ace.yaml`
  and Compose files;
- a small `.ace/` folder inside it (see [What Ace writes](what-ace-writes.md)).

Git says which workspaces exist: a worktree of the project's repositories in the workspaces folder
is the workspace named after its folder. Nothing else records it. A worktree you add by hand
anywhere else is not a workspace.

A project that declares no `repositories` needs none: when its folder is the top of a Git
repository, it counts as one repository named `project` whose `path` is `.`, in the main checkout
(so a bind mount of the project is accepted) and in a named workspace, which is a worktree of it
(`--branch project:name`). A new branch starts at the commit the main checkout is on. The worktree
holds what is committed, so commit the Compose files first, or the workspace is refused with
`workspace_commit_required`; uncommitted changes stay in the main checkout. An uncommitted
`ace.yaml` is not refused: the workspace reads the main checkout's.

#### A project below the top of its repository

A project whose `ace.yaml` is in a folder of a repository, with no `repositories` declared, gets a
worktree of the whole repository:

```text
acme/                         the repository
  services/api/ace.yaml       the project
acme-workspaces/feature/      ace up -w feature: a worktree of all of acme
  services/api/               the workspace's project folder, where its stack runs from
```

The workspaces folder is `../<repository folder>-workspaces` next to the repository, and
`git config ace.workspacesRoot` starts at the repository's top; `workspaces.root` in `ace.yaml`
still starts at the folder of `ace.yaml`. The `.ace/` folder goes in the project folder. Commands
run from `services/api` in the workspace, or below it, use that workspace; from the top of the
worktree they find no project. The branch the worktree is made from must hold the project's folder,
or the workspace is refused with `workspace_project_folder_missing` before anything is created.
`ace workspace remove` removes the whole worktree, and refuses while anything in it holds unsaved
work, unless another project of the repository still uses it (see
[A worktree two projects share](#a-worktree-two-projects-share)). A bind mount of any folder of the
repository is accepted.

The project is placed by the folder of its `ace.yaml`, whatever `compose.projectDirectory` says:
`services/api` above, also when Compose runs from `services` (`projectDirectory: ..`) or from the
top (`projectDirectory: ../..`). In the workspace `.ace/` goes in `services/api`, commands run from
there or below, and Compose runs from `compose.projectDirectory` applied to that folder, inside the
same worktree. The stack's name is taken from the `ace.yaml` folder too, in the main checkout as in
a workspace. A project at the top whose Compose files are in a subfolder (`projectDirectory:
docker`) is a project at the top: its workspaces are worktrees in `../<project id>-workspaces`. A
`compose.projectDirectory` that leads outside the repository cannot be in a worktree, so `up -w` is
refused with `compose_directory_outside_repository`: keep it inside, or use
`workspaces.mode: directory`.

Such a project used to get folder workspaces in `../<project id>-workspaces` next to its own folder.
Those are not moved or deleted, and are no longer listed from the main checkout; `ace doctor` names
them (`workspaces_old_folder`). Run Ace from inside one to use it. To remove it, run `ace down` there
and delete its folder: `ace workspace remove` does not find it.

Several projects of one repository share its workspaces folder, and a workspace's worktree:

```text
acme/                         the repository
  api/ace.yaml                one project
  web/ace.yaml                another
acme-workspaces/fix/          ace up -w fix from api, then from web: one worktree
  api/                        api's workspace fix, with its own .ace/ and stack
  web/                        web's workspace fix
```

The first project to run `ace up -w fix` makes the worktree, on its branch. The others take it as
it is: they add only their own `.ace/` folder, environment-file copies and links, and say
`Workspace fix uses the worktree at …, already there for this repository on branch ace/fix.`
(`report.worktreeShared` in `--json`, with `folder` and `branch`; a worktree on no branch is
said to be `on no branch (commit …)`, with `branch: null` and its `commit`). A `--branch` or a
`workspaces.branchPrefix` that asks for another branch switches nothing. When that branch lacks the
project's folder, the workspace is refused with `workspace_project_folder_missing` before anything
is written. `ace workspace list` shows a worktree another project made as soon as it holds this
project's folder, with no stack until `ace up` starts one. A project whose `ace.yaml` is not
committed reads the main checkout's, as at the top. Each project's stacks are named after its
project id, so two projects of one repository with the same id are refused a workspace with
`project_id_shared`: give one of them another id. A second clone of the repository that uses the
same workspaces folder is still refused the names the first one has (`workspaces_folder_shared`).

The exception is what Compose reads and Git does not hold: `.env`, the `env_file` entries of the
services (those without a profile, with a profile in `compose.profiles` or named in
`defaults.services`) and the files in `compose.environmentFiles` are copied from the main checkout
when the workspace is created. Keep them in `.gitignore`, or `ace workspace remove` lists the copy
as an untracked file. Not copied: a path that leaves the project folder, one written with a
variable, and one named only in a file reached through `include` or `extends`. An absolute path
needs no copy; for the others Compose may report the file as not found.

If you delete a copied environment file, here, in a declared repository or in a folder workspace,
`ace up` and `ace down` on that workspace copy it again from the same source before they run Compose. A copy that is there
is never overwritten, and the other commands do not restore one.

A linked `ace.yaml` or Compose file is the project's own: the workspace follows its changes at
once, and editing it from the workspace edits the project's. To change it for one workspace, put a
file of your own in the link's place; Ace leaves it there, and `ace workspace remove` lists it when it
differs from the project's. A Compose file the project's `ace.yaml` starts naming later is linked
into an existing workspace by its next `ace up` or `ace down`; so is one you deleted there. Where the
system makes no symbolic links (Windows without the privilege, some filesystems), the workspace gets
copies, which do not follow, and `ace` says so. Links are relative: they hold when the project and
its workspaces move together, and after the project folder is renamed a command with `-w` points them
at it again and says which.

A project that asks for it with `workspaces.mode: directory` (a stack that runs only images) gets a
**folder workspace** instead: no checkout, only links to `ace.yaml` and the Compose files, and
copies of the environment files named above (all that are there, as no commit holds them). A
folder workspace made before for a project below the top of its repository keeps working from
inside it. A project in no Git repository that does not ask for it is refused with
`workspace_git_required`: run `git init` and commit, or set the mode. Nothing is created by either
refusal.

Then it starts the stack. The stack has its own Compose project, its own containers, network and
volumes, and its own host ports: the preferred port when it is free, otherwise the next free one.
Running `ace up -w feature` again starts only what is not running; when all of it is running it
says it is already up, as in [Daily use](#daily-use).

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

### Two clones of one project

A clone's workspaces are the worktrees of its own repository (and the folder workspaces whose marker
names it): `workspace list`, `prune`, `doctor` and `-w` leave the other clone's alone. By default two
clones side by side would use the same workspaces folder. `ace init` and `ace doctor` say when the
folder already holds another checkout's workspaces, and `ace up -w <name>` is refused with
`workspaces_folder_shared` for a name the other one has. Give a clone its own folder in its Git
configuration, which no commit carries:

```sh
git config ace.workspacesRoot ../shop-second-workspaces
```

A relative path starts at the folder of `ace.yaml` (at the top of the repository for a project
below it), and the value comes before `workspaces.root`.
Remove any workspace the clone has in the old folder first, or it no longer finds it. A copy of the
project in no Git repository sets `workspaces.root` in its own `ace.yaml` instead. Stacks are named
after the workspace folder's path, so the two clones' containers, networks and volumes never share a
name. An endpoint with a `domain` gets the same host name in both.

## Removing

### A workspace

```sh
ace workspace remove feature            # asks you to confirm; --yes skips the question
```

It removes the workspace's containers and networks, its volumes, its Git worktrees and its folder.
It stops before removing anything when:

- the workspace holds **uncommitted changes, untracked files or commits that no other branch has**:
  pass `--discard-source` to remove it anyway. A copied environment file does not count (with no
  declared `repositories`, only when Git ignores it; in a folder workspace, only while it is the same
  as the project's);
- it has **data volumes** (every volume not marked `persistent: false` in `ace.yaml`): pass
  `--delete-data`;
- it is `default`: the main checkout is never removed (`workspace_default_protected`, exit 3).

Without `--yes` the command asks you to confirm. When there is no terminal to ask on (a script, a
pipe) it removes nothing and fails with `confirmation_required` (exit 2): pass `--yes`:

```console
$ ace workspace remove other
confirmation_required: ace workspace remove and ace workspace prune ask you to confirm, and there is no terminal to ask on. Pass -f to confirm (workspace remove also takes --yes).
```

The refusals for data volumes (`data_deletion_not_authorized`, exit 2) and for unsaved work
(`workspace_dirty`, exit 3) come before anything is removed.

The Git branch is left in place, and the output lists the branches left (`branchesLeft`). Delete a
branch yourself with `git branch -D ace/feature` when you no longer want it. Running the command
again after an interruption finishes the job.

### A worktree two projects share

Projects of one repository share a workspace's worktree: `acme/api` and `acme/web` both run in
`acme-workspaces/fix`, each with its own stack. `ace workspace remove fix` run in `api` always
removes `api`'s containers, networks and volumes for `fix`, its `.ace/` folder and its environment
file copies. The worktree goes only when no other project of the repository still uses it: has
containers, networks or volumes of `fix` in Docker. A project that never ran `ace up -w fix` there,
or ran `ace down` and has no volumes, does not count; its folder is source, checked with the rest
of the worktree.

When another project still uses it, the worktree stays and Ace says so:

```console
$ ace workspace remove fix --yes
The worktree at /code/acme-workspaces/fix stays: web still has a stack or data in workspace fix. Only api's containers, networks and volumes were removed.
```

Nothing is recorded: Ace finds the other `ace.yaml` files of the repository with Git and asks Docker
for their stacks. An `ace.yaml` inside a folder workspace (a folder with Ace's marker, such as an
old one left inside the repository) is not another project of the repository: it neither counts as
a user of the worktree nor makes `up -w` refuse a shared id. When it cannot tell (an `ace.yaml` it cannot read, Git or Docker failing), the
worktree stays too, and the line says Ace could not tell. Unsaved work in the worktree does not stop
the removal then, as no source is deleted; an environment file copy of `api` you edited does, unless
you pass `--discard-source`. `--delete-data` and `--discard-source` act only on `api`'s own volumes
and files. `--json` adds `worktreeKept` to the report, with the `folder` and the paths of the
projects that keep it (`usedBy`). The last project to remove `fix` removes the worktree, as for a
single project.

A project at the top of its repository pays one Git listing for this, and only asks Docker when the
worktree holds another `ace.yaml`. After the worktree is deleted by hand, `ace workspace prune` in
each project lists only that project's stack.

### Stacks whose folder is gone

```sh
ace workspace prune             # lists, asks, then removes; -f skips the question
ace workspace prune --volumes   # also deletes the volumes left behind
ace workspace prune -a          # also removes the images Compose built for them (--all)
```

Like `docker system prune`, for this project's stacks only, from any checkout of it (a clone
elsewhere, a deleted named workspace):

- a stack whose containers ran from a folder under this checkout's workspaces folder
  (`../<project id>-workspaces`, your `workspaces.root` or the clone's `ace.workspacesRoot`) that holds no workspace any more, that is,
  no `.git` (its own or a declared repository's) and no `.ace/workspace.json`, loses its containers and networks, and with
  `--volumes` its volumes;
- a stack with no container left (networks, volumes or images) is listed apart, as unknown, with
  the newest date Docker gives for its volumes and networks. Nothing on it says which checkout made
  it (it may be another clone of the project), so read the list before you answer: what it holds
  goes with it. Without `--volumes` its networks go and its volumes stay, and the output says so; a
  stack with only volumes is named ("only volumes; use --volumes"), not listed. In `--json` each
  entry of the list carries `owner: "leftover"` or `"unknown"` and, for unknown, `measured`.
- with `-a` (`--all`, as in `docker system prune -a`), both also lose the images Compose built for
  them. A removed image costs a rebuild, not data. An image a container still uses stays, as Docker
  refuses to remove it.
- with `--volumes`, this checkout's seed snapshots that nothing will use are listed and deleted too
  (`snapshots` in the result, `report.pruneSnapshots` when it asks). Unused snapshots of a checkout
  that is no longer there are only listed (`unknownSnapshots`); see [volumes](volumes.md).

A folder that still holds a workspace keeps its stack, whoever made it: a workspace of this
checkout, of another clone, of the project before you renamed its folder, or with a marker this Ace
cannot read. Where another checkout has workspaces in the same folder, its stacks are not listed, and
a deleted workspace is listed only by the checkout whose Git records it (a deleted folder workspace
by neither). Another clone with nothing left in the folder cannot be told apart. Never touched either: a stack with containers running from
elsewhere or one of another project, or an external volume. Another project whose id starts with this one's can have names of the same shape
(`ace-shop-…` and `ace-shop-api-…`); the list shows each stack's name. Without `-f`, a script or
`--json` gets `confirmation_required` (exit 2) with the list in `report.prune`; `--json -f` lists
what was removed in `stacks`.

### Ace from a project

1. `ace down` in the default workspace and in every named workspace (`-w <name>`).
2. `ace workspace remove <name> --yes` for each named workspace (add `--delete-data` to delete its
   volumes, `--discard-source` to drop unsaved work). `ace workspace list` shows them.
3. Delete the data volumes of the default workspace if you want them gone: `ace down --volumes`.
4. Delete the leftover `ace/*` branches and the empty workspaces folder.
5. Delete `ace.yaml`, and the `.env` files Ace copied if you do not want them.

To remove Ace itself, delete the `ace` executable that `scripts/install.sh` installed, the two
`ace` skill folders and the checkout. Ace keeps nothing else on your machine.
