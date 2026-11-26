# What Ace writes

[← Back to the README](../README.md)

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
  [the deploy tag](deploys.md#the-deploy-tag)). It lives in your remote, not on your machine.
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

## What follows from that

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

  Once the containers are gone nothing says whose the stack is: Docker keeps no folder or project
  id on a volume or network, only the Compose project name. `ace doctor` lists such a stack in
  `ownerUnknown`, never as an orphan, and `ace workspace prune` never removes it:

  ```json
  "ownerUnknown": [
    {
      "composeProject": "ace-shop-orphan-5029c5b4",
      "volumes": ["ace-shop-orphan-5029c5b4_records"],
      "networks": ["ace-shop-orphan-5029c5b4_default"],
      "measured": "2026-10-26T12:00:00.000Z",
      "suggested": true,
      "command": "docker network rm ace-shop-orphan-5029c5b4_default && docker volume rm ace-shop-orphan-5029c5b4_records"
    }
  ],
  ```

  `measured` is the newest creation time Docker gives among its volumes and networks; Docker keeps
  no last-use time. When it is 30 or more days ago (and no container uses them) `suggested` is
  true and `command` removes them and **deletes their data**; Ace cannot tell they are unused or
  that they are yours, so check the names first. Younger stacks have `suggested: false` and
  `command: null`. The old `leftoverVolumes` key stays and is always empty.
