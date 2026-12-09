<!-- Part of the ace skill: ace skill install replaces this file, and removes it once the skill no longer has it. -->

## Named workspaces

```sh
ace up -w feature        # new folder ../<project id>-workspaces/feature, a Git worktree on branch
                         # ace/feature per declared repository (or of the project's own when it
                         # declares none), its own stack and ports
ace open -w feature      # that stack's URL (ports differ per workspace)
ace run test -w feature
ace workspace create <name> [--branch repo:branch] [--json]   # create without starting
ace workspace list [--json]                                    # default + named, with stack state
ace workspace path <name>                                      # the folder
ace workspace remove <name> [--delete-data] [--discard-source] [--yes]   # also: rm, -v, -f
ace workspace prune [--volumes] [-a] [-f]   # stacks of this project whose folder is gone, and
                                            # container-less ones of unknown owner (listed apart,
                                            # maybe another clone's); lists, asks; -a also removes
                                            # their built images; --volumes also lists and
                                            # deletes this checkout's unused seed snapshots
                                            # (those of a checkout that is gone are only listed,
                                            # with the command that deletes each; `ace doctor` too)
```

- With no `repositories`, a project at the top of a Git repository is one repository named
  `project`: `ace up` accepts a bind mount of it, and a named workspace is a worktree from the main
  checkout's commit, so commit the Compose files first (`workspace_commit_required`). `.env`, the
  services' `env_file` entries and `compose.environmentFiles` that Git does not hold are copied
  when the worktree is created, and again by `up` and `down` when one is missing (keep them
  gitignored, or `workspace remove` lists them as unsaved).
  A path that leaves the project folder or holds a variable is not copied.
  Outside Git a named workspace is refused
  (`workspace_git_required`): `git init`, or `workspaces: { mode: directory }` for an image-only
  stack, which gets a folder with links to `ace.yaml` and the Compose files and copies of those
  environment files. Those links are the project's files: editing one from the workspace edits the
  project's.
  `up` and `down` link a Compose file `ace.yaml` names that the workspace lacks.
- An `ace.yaml` below a repository's top, with no `repositories`, gets a worktree of the whole
  repository in `../<repository folder>-workspaces/<name>`, and runs from the project's folder in
  it (`.ace/` there too). Commands from that folder or below use the workspace; from the worktree's
  top they find no project. A branch without the project's folder is refused
  (`workspace_project_folder_missing`); `workspace remove` removes the whole worktree, unless another
  project of the repository still has containers, networks or volumes of that workspace (or Ace
  cannot tell): then the worktree stays, only this project's Docker objects, `.ace/` folder and
  environment file copies go, and the notice `workspace_worktree_kept` and `report.worktreeKept`
  (`folder`, `usedBy`) say so. Unsaved work in the shared worktree does not refuse that removal.
  The project is placed by its `ace.yaml` folder, whatever `compose.projectDirectory` says; Compose
  runs from that value applied to the folder in the worktree, and a value leading outside the
  repository refuses `up -w` (`compose_directory_outside_repository`).
  Folder workspaces such a project had before, in `../<project id>-workspaces` next to its own
  folder, are not listed from the main checkout; `ace doctor` names them (`workspaces_old_folder`,
  `project.oldWorkspaces` in `--json`). Use one from inside it; to remove it, `ace down` there and
  delete its folder (`workspace remove` does not find it). Deleting is the user's call.
- Projects of one repository (`acme/api`, `acme/web`) share a workspace's worktree: the first
  `up -w fix` makes it on its branch; the others take it as it is (`--branch` switches nothing),
  add only their own `.ace/` and copies, and say so (`workspace_worktree_shared`,
  `report.worktreeShared`). Refused when that branch lacks the project's folder
  (`workspace_project_folder_missing`) or another project of the repository has the same id
  (`project_id_shared`). `workspace list` shows such a worktree once it holds the project's folder.
- Two clones of a project each count only their own repository's workspaces. When they share a
  workspaces folder, `init` and `doctor` say so and `up -w` of the other's name is refused
  (`workspaces_folder_shared`): `git config ace.workspacesRoot <folder>` gives a clone its own
  (relative to `ace.yaml`, or to the repository's top for a project below it; remove its
  workspaces from the old folder first). Changing Git config is
  the user's call.
- `-w default` is the main checkout; `default` is never created or removed as a named workspace
  (`workspace_default_protected`). Inside a workspace folder, commands use that workspace without
  `-w`. After the main checkout is renamed or moved, run them from it with `-w` once: that repairs
  Git's links (inside the folder they are refused with `workspace_link_broken` until then).
- `workspace remove` refuses, and removes nothing, when the workspace has uncommitted or unpublished
  work (`--discard-source` to override), or data volumes (`--delete-data`), and it never removes
  `default`. Without `--yes` it asks to confirm; with no terminal it fails with
  `confirmation_required` (exit 2). It leaves the Git branch and says which one. Do not pass those
  flags without the user's say-so; they delete work.
- Ports are kept while a workspace's containers exist and may change after `ace down`. Always
  read the URL with `ace open --print` rather than assuming a port.
- For stacks in parallel, use `ace up -w <name>`: one checkout, one workspace per task. Each copy of
  a project in another folder gets its own stack and builds its own images (several GB each).
- When a task's stack is no longer needed, run `ace down --volumes` in it before its folder goes
  (`ace workspace remove <name> --delete-data` for a named workspace). A folder deleted first leaves
  its stack behind; `ace workspace prune --volumes -a` then removes it, after the user agrees. Prune also lists container-less stacks of this project that Ace cannot tie to a checkout (`owner: "unknown"` in `--json`, with `measured`); their volumes stay without `--volumes`. `ace doctor` lists them under `ownerUnknown` and points at prune.
- Ace installs no dependencies itself. `ace up` builds the images (whatever the Dockerfiles install)
  and runs `startup.tasks`; `ace run <task>` runs only that task and its `dependsOn`. A fresh copy
  without ignored files (no `node_modules`, no build output) works only if those come from the image
  or a declared task: read `ace.yaml` and the Dockerfiles, and install through a declared task, never
  on the host.
