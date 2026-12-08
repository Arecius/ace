# What Ace writes

[← Back to the README](../README.md)

Ace keeps no state between runs. Each command looks at `ace.yaml`, the folders, Git and Docker.
The two runtime exceptions are the slot folder and the proxy runtime folder below, which hold only
what running Ace processes and stacks need now. Everything Ace writes:

- **Named workspace folders**, under `../<project id>-workspaces/<name>` or `workspaces.root`
  (for a project below the top of its repository, `../<repository folder>-workspaces/<name>` next
  to the repository).
- **A `.ace/` folder inside each workspace** (in its project folder, for a project below the top of
  its repository): in named workspaces, a `.gitignore` containing `*`,
  so Git never sees it (in a folder workspace also `workspace.json`: the project, the workspace name
  and the main checkout's path), and, when a service mounts a worktree, `git-mounts.json` (an extra Compose file with the
  read-only Git mounts, rewritten by every command). In any workspace (including `default`) whose
  stack declares proxied domain endpoints, Ace also writes `.ace/proxy-routes.json` (a Compose
  override adding unique aliases `ace-<slug>-<hash>` to routed services on their own stack
  network and attaching their `ace.proxy.routes` labels), and removes it when no endpoint is proxied. When
  a stack runs with `--variant` or `--set`, Ace also writes `.ace/variant.json`. Do not edit files
  in `.ace/`; add `.ace/` to your `.gitignore`.
- **Git worktrees and branches** named `<branchPrefix><name>` in each declared repository, or in the
  project's own repository when it declares none.
- **Copied files**: environment files declared under `repositories`; with none declared, the `.env`,
  `env_file` and `compose.environmentFiles` that Git does not hold, into a new worktree (and again,
  by `ace up` and `ace down`, when a copy is missing); the same files, whether Git holds them or
  not, into a folder workspace; and in a
  named workspace `ace.yaml` and the Compose files where no worktree provides them (a folder
  workspace, or files outside every declared repository). `ace up` also
  creates a missing environment file in the main checkout; it appears as an untracked file in
  `git status`, so add it to your `.gitignore`.
- **Shared build tags**: `ace-build-<project id>:<hash>-<seconds>s` on each image Ace built, so
  other copies of the project can reuse it. `ace images prune` removes the unused ones.
- **Docker objects**, one Compose project per workspace, named
  `ace-<project>-<workspace>-<8 hex digits>`. The digits come from the workspace folder's path. Ace
  finds a workspace's containers, networks and volumes by Compose's own project label.
- **Shared local proxy objects** (created only when a running stack declares proxied domain
  endpoints): the `ace-proxy` container (`caddy:2.11.4-alpine`, bound to `127.0.0.1:80` and
  `127.0.0.1:443`, labeled `ace.proxy=true` and `com.docker.compose.project=ace-proxy`), its
  connections to each active routed stack's own non-internal network (made by `ace up` and removed
  before `ace down` / `ace workspace remove`; no shared network is created, and internal-only
  networks are skipped whenever the routed service has a non-internal network), and the `ace-proxy-data` volume storing Caddy's local PKI/CA.
  `ace up`, `ace stop` and `ace down` sync `ace-proxy` automatically from running containers'
  `ace.proxy.routes` labels with no global registry file, and remove `ace-proxy` when no running
  stack has proxied routes left; `ace-proxy-data` stays until removed with
  `ace proxy down --volumes`.
- **Share containers** (created only by `ace share`): one tunnel client per shared endpoint,
  named `<compose project>-share-<endpoint>` (`cloudflare/cloudflared:2026.11.2` or
  `ngrok/ngrok:3.39.13-alpine`, or the image `share.images` in `ace.yaml` names), on the stack's own network, with the stack's Compose project
  label, the one-off label and `dev.ace.share.*` labels saying what it forwards. `ace share --stop`,
  `ace stop`, `ace down` and `ace workspace remove` remove them. With ngrok, a file holding the
  account token exists in the temporary folder, readable by you alone, for the moment Docker reads
  it; the same for the password of a share with `--auth`, whose hash alone stays, in the command of
  a second container named `<compose project>-share-<endpoint>-auth` (`caddy:2.11.4-alpine`) that
  goes when the share goes; and the same for the token of a Cloudflare tunnel of your account. With `--hostname` or
  `ACE_SHARE_DOMAIN` and Cloudflare, your installed `cloudflared` creates on your account a tunnel
  named `ace-<compose project>-<endpoint>` and a DNS record for the hostname; both stay when the
  share stops. A new quick tunnel's URL is requested from a helper container (`alpine`, pinned by digest) that
  removes itself within a minute.
- **Pending deploy tags**: `refs/ace/pending/deploy/...` refs in a deploy's repository, one per
  deploy whose tag push failed, removed by `ace deploys` once `origin` has the tag.
- **Temporary deploy worktrees**, in an `ace-deploy-*` folder of the temporary folder, removed when
  the deploy ends. Only a `kill -9` of Ace or a power loss can leave one behind: `git worktree list`
  shows it, and `git worktree remove --force <path>` clears it.
- **One Git tag per deploy on `origin`**, the only thing Ace pushes (see
  [the deploy tag](deploys.md#the-deploy-tag)). It lives in your remote, not on your machine.
- **The proxy runtime folder**, `ACE_PROXY_DIR`, else `$XDG_RUNTIME_DIR/ace/proxy`, else
  `$TMPDIR/ace-proxy-<uid>` (falling back to `/tmp/ace-proxy-<uid>`), created with `0700`
  permissions, owned by the current user, when the shared proxy syncs or exports its CA. It keeps `proxy.lock`, `caddy/Caddyfile` (generated from running
  container labels and mounted read-only into `ace-proxy`, plus a short-lived `caddy/Caddyfile.next`
  during validation), and `caddy-root-ca.crt` (the public root CA certificate exported by
  `ace proxy trust`; private keys never leave `ace-proxy-data`). Without `XDG_RUNTIME_DIR` and
  `ACE_PROXY_DIR`, finding the folder creates and deletes an empty `ace-uid-*` probe file in the
  temporary folder to learn the user id.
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

Ace writes **nothing in your home folder** (except the two skill folders of `ace skill install`),
**nothing in the project root** except what is listed above, and no state or log files anywhere (the slot and
proxy runtime folders above hold only what running processes and stacks need now; `ace proxy trust`
modifies the system trust store only when explicitly run). `ace ops`
adds nothing to this list: Ace is a tool, not a record, so a task leaves no file, no tag and no push
of Ace's own. Starting a task on a terminal takes a temporary file in `TMPDIR`: Ace reads the task's
process group from it before the script starts, and the file lasts no longer than the task. Without
a writable `TMPDIR` such a task is `ops_temp_folder_unusable`, before any question; a run whose
output passes through Ace needs no such file.

## What follows from that

- Ports are kept while a workspace's containers exist, also after `ace stop`. After
  `ace down` they are chosen again, and may differ.
- Moving or renaming a project folder changes the Compose project name of `default` (the hash comes
  from the path). The stack started from the old path keeps running under the old name and is not
  listed by `ace doctor`; remove it with `docker compose --project-name <old name> down`
  (`docker ps` shows the name). Once it has no containers, `ace workspace prune` lists what it left
  as unknown. Named workspaces that are Git worktrees keep working from the renamed checkout, as
  long as they are still in its workspaces folder: Ace reads from Git which they are, and a command
  with `-w` (or `workspace remove`) first runs `git worktree repair` on the links the move broke.
  Until then, commands run inside such a folder are refused with `workspace_link_broken`. Folder
  workspaces still name the old path in `.ace/workspace.json`, and `ace doctor` reports them as
  `workspace_marker_mismatch`.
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
  `ownerUnknown`, never as an orphan; `ace workspace prune` lists it apart from the leftovers and
  removes it only when you confirm:

  ```json
  "ownerUnknown": [
    {
      "composeProject": "ace-shop-orphan-5029c5b4",
      "volumes": ["ace-shop-orphan-5029c5b4_records"],
      "networks": ["ace-shop-orphan-5029c5b4_default"],
      "measured": "2026-10-26T12:00:00.000Z"
    }
  ],
  ```

  `measured` is the newest creation time Docker gives among its volumes and networks; Docker keeps
  no last-use time. Ace cannot tell the stack is unused or that it is yours (another clone of the
  project may own it), so check the names first: `ace workspace prune` (with `--volumes` when it
  holds volumes) shows what it would remove and asks; removing volumes **deletes their data**. The
  old `leftoverVolumes` key stays and is always empty.
