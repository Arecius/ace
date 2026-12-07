# ace.yaml and your Compose file

[← Back to the README](../README.md)

## What `ace.yaml` is

`ace.yaml` is a routing file. It tells Ace where your Compose files are, which services start by
default, which host ports and URLs matter, which Git repositories make up the project and which
tasks it has. It does not describe containers: that stays in **your** Compose files and Dockerfiles.

- Ace never searches for Compose files. It uses exactly the paths in `compose.files`.
- Ace never generates, rewrites or adds to your Compose content. It hands Compose some environment
  variables (see [below](#what-your-compose-file-must-do)) and checks the result.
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
- In a Git repository, nothing needs declaring: a named workspace is a worktree of it and the
  Compose file may bind-mount the project. Declare **repositories** (`repositories:`) when the
  project is made of several, or is not the top of a Git repository and bind-mounts host folders:
  outside Git, below a repository's top and with `workspaces.mode: directory`, Ace refuses a bind
  mount with `directory_bind_unsupported` when none is declared.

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

### Variables Ace passes to Compose

Variables Ace passes to Compose:

| Variable             | Holds                                                                                                                                                                                                                                                                                          |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ACE_PROJECT_ID`     | `project.id` from `ace.yaml`.                                                                                                                                                                                                                                                                  |
| `ACE_WORKSPACE`      | The workspace name: `default` or the name you gave.                                                                                                                                                                                                                                            |
| `ACE_NAMESPACE`      | The Compose project name of the workspace, for example `ace-shop-feature-be2c4da0`.                                                                                                                                                                                                            |
| `ACE_WORKSPACE_ROOT` | The workspace's project folder, where its `ace.yaml` and relative paths resolve from.                                                                                                                                                                                                          |
| `ACE_PORT_<NAME>`    | One per declared port with a `variable:`: the host port picked for it.                                                                                                                                                                                                                         |
| `ACE_URL_<KEY>`      | One per endpoint: its full URL, for example `http://127.0.0.1:8080/`, `https://shop-feature.localhost/` (when proxied) or `http://shop-feature.localhost:8080/` (with `proxy: false`). The key is upper-cased and anything outside `A-Z0-9` becomes `_` (`admin-ui` gives `ACE_URL_ADMIN_UI`). |
| `ACE_HOST_<KEY>`     | One per domain-enabled endpoint: its resolved hostname, for example `shop-feature.localhost`. Uses the same key normalization as `ACE_URL_<KEY>`.                                                                                                                                              |

Names starting with `ACE_` are reserved; a task may not set them.

## Stack domains

Browsers scope cookies by hostname, not port — two workspaces running on `127.0.0.1:<port>` or
`localhost:<port>` share cookies and sessions. Adding `domain:` to an endpoint gives each workspace
its own 2-label `.localhost` domain:

- `default` workspace → `<project>.localhost` (for example `https://shop.localhost/`)
- Named workspace `<name>` → `<project>-<name>.localhost` (for example
  `https://shop-feature.localhost/`)
- Non-default endpoints → `<endpoint>.<base>` (for example `https://mail.shop-feature.localhost/`)

Two labels (`<project>-<workspace>.localhost`) instead of three (`<workspace>.<project>.localhost`)
keep parent-domain cookies (`Domain=.<project>.localhost`) from leaking across workspaces (browsers
block `Domain=.localhost` because `.localhost` is a top-level domain) and keep single-label tenant
subdomains (`*.<project>-<workspace>.localhost`) working with frameworks like Rails whose default
`tld_length = 1` expects a 2-label apex.

`*.localhost` resolves to loopback natively in modern browsers (Chrome, Safari, Firefox, Edge),
`curl`, and macOS / `systemd-resolved`, with no `/etc/hosts` edits or DNS daemon. Inside Docker
containers, `*.localhost` resolves to the container's own loopback, not the host proxy, so
container-to-container traffic should keep using Compose service names. Non-HTTP TCP ports (Postgres, SFTP, debuggers) continue
working unchanged through their reserved `127.0.0.1:<port>` bindings.

### Configuring `endpoints.<key>.domain`

`domain` accepts a boolean, a hostname pattern string, or an object:

```yaml
defaults:
  services: [web, mail]
  endpoint: web
endpoints:
  # Short form: `<base>` for `defaults.endpoint`, `<endpoint>.<base>` for others; HTTPS on :443
  web: { service: web, port: web, domain: true }
  mail: { service: mail, port: mail, domain: true }

  # Pattern form: placeholders {base}, {project}, {workspace}, {endpoint}
  admin: { service: web, port: web, domain: 'admin.{base}' }

  # Object form: full control over host, wildcard, TLS and proxy
  tenants:
    service: web
    port: web
    domain:
      host: 'app.{base}' # optional; defaults to {base} or {endpoint}.{base}
      wildcard: true # also routes *.<host> for multi-tenant apps
      tls: true # default when proxy: true (HTTPS on :443); false serves HTTP on :80
      proxy: true # default; false serves direct http://<host>:<port>/ without the proxy
```

- **Placeholders** in `host` (or string form): `{base}`, `{project}`, `{workspace}`, `{endpoint}`.
  Every resolved hostname must be a valid multi-label DNS name and unique within the workspace.
- **`proxy: true` (default)** routes the endpoint through Ace's shared local Caddy proxy on
  `127.0.0.1:80` and `127.0.0.1:443`. `ACE_URL_<KEY>` omits the port (`https://shop.localhost/` or
  `http://shop.localhost/` when `tls: false`). If `scheme:` is also set on the endpoint, it must
  match `tls`.
- **`proxy: false`** skips the proxy container and serves directly on the workspace's reserved host
  port (`http://<host>:<port>/`), which still isolates cookies and sessions by hostname. Do not set
  `tls` with `proxy: false`; use `scheme: https` instead if the service itself terminates TLS.
- **Variables and placeholders**: every domain-enabled endpoint exports `ACE_HOST_<KEY>` (for
  example `ACE_HOST_WEB=shop-feature.localhost`) alongside `ACE_URL_<KEY>`, and `{host.<endpoint>}`
  can be used in `variables:` and `variants:` (for example `APP_DOMAIN: '{host.web}'`). For an
  endpoint without `domain`, `{host.<endpoint>}` resolves to `127.0.0.1`.

### Shared local Caddy proxy

When any running stack declares proxied endpoints, `ace up`, `ace stop` and `ace down` sync a
single shared `ace-proxy` container (`caddy:2.11.4-alpine`) automatically from running containers'
`ace.proxy.routes` labels — Ace keeps no global route registry file.

- Ace adds a unique alias `ace-<slug>-<hash>` (via `.ace/proxy-routes.json`) to each routed
  service on its **own** non-internal stack network. `ace-proxy` connects directly to each active
  routed stack's network, and disconnects before `ace down` / `ace workspace remove`. Workspaces
  never share a network with each other, and internal-only networks (such as database networks) are
  skipped whenever the routed service has a non-internal network.
- `ace up` syncs the proxy even when the stack is already running (self-healing after
  `ace proxy down` or a port conflict is resolved); `ace proxy up` can also be run directly.
- When the last stack with proxied endpoints stops, Ace stops and removes `ace-proxy` automatically
  while keeping its `ace-proxy-data` CA volume.
- Run `ace proxy trust` once to export Caddy's public root CA certificate (never private keys) and
  install it in your system trust store, or `ace proxy trust --print` to inspect the path and
  command first. Use `ace proxy status` to list active routes across all running projects and
  workspaces.

## Keeping Ace out of the Compose file

A project whose committed files must not know about Ace can name the variables itself. `variables:`
in `ace.yaml` sets any Compose interpolation variable from Ace values, and a port's `variable:` may
be any name outside `ACE_`:

```yaml
ports:
  web: { service: web, target: 3000, preferred: 3000 }
variables:
  SHOP_WEB_PORT: '{port.web}' # the host port reserved for port key `web`
  SHOP_IMAGE: '{namespace}-dev' # the workspace's Compose project name, plus a suffix
  APP_DOMAIN: '{host.web}' # the endpoint's resolved hostname (or 127.0.0.1)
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

Placeholders: `{namespace}`, `{workspace}`, `{project}`, `{port.<port key>}`, `{url.<endpoint key>}`
and `{host.<endpoint key>}`; other text is kept as written. An unknown placeholder is refused when
`ace.yaml` loads. The rules above are checked on the rendered model, not on variable names, so the
published port must still be the reserved one and a built image's name must still start with the
namespace. These values win over the project's env files and over the shell.

## Variants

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

## Root-written files in task worktrees

Task containers that run as root can create directories the host user cannot empty in a
bind-mounted deploy worktree or named workspace. Prefer running task services as the host uid
and gid in Compose:

```yaml
services:
  test:
    user: '${UID}:${GID}' # or numeric ids, for example "1000:1000"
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
