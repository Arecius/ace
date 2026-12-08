<!-- Part of the ace skill: ace skill install replaces this file, and removes it once the skill no longer has it. -->

## Stack domains and shared proxy

Ace says each time it starts, replaces, reloads or removes the shared proxy, or connects it to or
disconnects it from a network (`report.proxyChanges` in `--json`). When a proxy step fails during
`stop`, `start`, `down` or `workspace remove`, the command finishes and succeeds, and says what
failed (`report.proxyFailures`); `ace proxy up` tries again. A new proxy container replaces the old
one, which goes first; if the new one does not start, Ace says that no proxy is running.

Browsers scope cookies by hostname, not port, so stacks on `127.0.0.1:<port>` share cookies.
Adding `domain:` to an endpoint in `ace.yaml` gives each workspace a 2-label `.localhost` domain
(`*.localhost` resolves to loopback natively in modern browsers, `curl` and macOS / `systemd-resolved` without editing `/etc/hosts`, but inside Docker containers it resolves to the container's own loopback, so keep Compose service names for container-to-container traffic; non-HTTP TCP ports
keep their reserved `127.0.0.1:<port>` bindings):

- `default` workspace → `<project>.localhost` (for example `https://shop.localhost/`)
- Named workspace `<name>` → `<project>-<name>.localhost` (for example
  `https://shop-feature.localhost/`)
- Non-default endpoints → `<endpoint>.<base>` (for example `https://mail.shop-feature.localhost/`)

Two labels (`<project>-<workspace>.localhost`) prevent parent-domain cookies
(`Domain=.<project>.localhost`) from leaking across workspaces (browsers block `Domain=.localhost`)
and keep single-label tenant subdomains (`*.<project>-<workspace>.localhost`) working with
frameworks like Rails (`tld_length = 1`).

```yaml
endpoints:
  web: { service: web, port: web, domain: true } # <base>, HTTPS on :443 via shared Caddy
  admin: { service: web, port: web, domain: 'admin.{base}' } # placeholders: {base}, {project}, {workspace}, {endpoint}
  tenants:
    service: web
    port: web
    domain:
      host: 'app.{base}' # optional; defaults to {base} or {endpoint}.{base}
      wildcard: true # also routes *.<host>
      tls: true # default when proxy: true (:443); false for HTTP on :80
      proxy: true # default; false uses http://<host>:<port>/ with no proxy container
```

- `ACE_URL_<KEY>` reflects the domain URL (no port when proxied; with port when `proxy: false`).
  Domain-enabled endpoints also export `ACE_HOST_<KEY>` and support `{host.<endpoint>}` in
  `variables:` / `variants:` (`127.0.0.1` when no domain is set).
- `tls` is invalid when `proxy: false` (use `scheme: https` instead); when `proxy: true`, an
  explicit `scheme` must match `tls`.
- `ace up`, `ace stop` and `ace down` sync the shared `ace-proxy` container (`caddy:2.11.4-alpine`,
  listening on `127.0.0.1:80/443`) automatically from running containers' `ace.proxy.routes` labels
  — no global registry file. Ace adds unique aliases `ace-<slug>-<hash>` (via
  `.ace/proxy-routes.json`) to routed services on their own non-internal stack network, and
  `ace-proxy` connects to each active routed stack's network (disconnecting before `ace down` /
  `ace workspace remove`). Workspaces never share a network, and internal-only networks (such as
  database networks) are skipped whenever the routed service has a non-internal network. `ace up` syncs the proxy even when the stack is already
  running; `ace proxy up` can also be run directly.
- Runtime proxy files live in `ACE_PROXY_DIR`, else `$XDG_RUNTIME_DIR/ace/proxy`, else
  `$TMPDIR/ace-proxy-<uid>`. Caddy's local CA persists in the `ace-proxy-data` Docker volume until
  `ace proxy down --volumes`.
- `ace proxy trust` runs `sudo` to install the exported public root CA certificate (never private
  keys) into the OS trust store. As an agent, prefer `ace proxy trust --print` or ask the user to
  run `ace proxy trust`.
