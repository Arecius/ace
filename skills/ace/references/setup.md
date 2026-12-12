<!-- Part of the ace skill: ace skill install replaces this file, and removes it once the skill no longer has it. -->

## Setting a project up

A project that already has a Compose file starts with `ace init` in the folder of that file: run
`ace plan init` first to read the `ace.yaml` it would write and the Compose lines it asks to change
(a fixed or unbound host port, a `container_name`). It never edits the Compose file and never
overwrites an `ace.yaml` (`manifest_exists`). It writes no `repositories` or `workspaces`: in a Git
repository neither is needed. Below the top of the repository, the workspaces are worktrees of the
whole repository, and a note says where (`init_project_below_top`). New workspaces get a copy of a
volume only with `seed: default`: on a terminal `ace init` asks for each volume; elsewhere pass
`--seed all`, `--seed none` or `--seed <volume>,...`, or none is seeded (`init_volumes_not_seeded`).
When it names env files Git does not ignore, add them to `.gitignore`. Make the edits it prints,
commit them and `ace.yaml` (a named workspace is a worktree of the commit you are on), then `ace up`.
Adjust the file by hand
afterwards with the steps below. Without a Compose file, or to write it yourself:

1. Write `ace.yaml` at the project root. It is a routing file: it **points to the project's existing
   Compose files**; it never contains Compose content.

   ```yaml
   schemaVersion: 1
   project:
     id: shop # lower case letters, digits, -
   compose:
     files: [compose.yaml] # exactly where the Compose file already is
   repositories: # optional when the project is in a Git repository; declare several
     app: { path: ., baseRef: main }
   defaults:
     services: [web] # what `ace up` starts
     endpoint: web
   ports:
     web: { service: web, target: 80, variable: ACE_PORT_WEB, preferred: 8080 }
   endpoints:
     web: { service: web, port: web }
   tasks:
     test: { service: web, script: bin/test.sh } # a project script: relative path, no ..
     lint: { service: web, argv: [npm, run, lint] } # or a command; exactly one of script/argv
   ```

2. Change the Compose file only as far as workspaces need, and only with these variables Ace passes:
   publish ports as `"127.0.0.1:${ACE_PORT_WEB}:80"`; use `${ACE_URL_<ENDPOINT>}` for URLs between
   services (and `${ACE_HOST_<ENDPOINT>}` for domain-enabled endpoints); put `${ACE_NAMESPACE}` in
   names of images you build. No `container_name`, no
   `network_mode: host`, no `volumes_from`, binds inside the project (outside Git, also declare a
   repository). Ace checks this and refuses with a message; it does not fix the file. Other
   variables: `ACE_PROJECT_ID`, `ACE_WORKSPACE`, `ACE_WORKSPACE_ROOT`. `ACE_*` is reserved. When the
   Compose file must not name Ace, use the project's own names in `ace.yaml`:
   `variables: { APP_PORT: "{port.web}", APP_IMAGE: "{namespace}-dev", APP_DOMAIN: "{host.web}" }`
   (placeholders `{namespace}`, `{workspace}`, `{project}`, `{port.<key>}`, `{url.<endpoint>}`,
   `{host.<endpoint>}`); a port's `variable:` is then optional. Endpoints may opt into isolated
   `.localhost` domains with `domain: true`, a pattern string (`'admin.{base}'`), or an object (see
   [Stack domains and shared proxy](proxy.md)).
3. Put project scripts in the repository and expose them as tasks; make the Compose file mount them
   into the service. A task needs `service` and exactly one of `argv` or `script`. Other task keys:
   `mode` (`run` or `exec`), `requires` (services), `dependsOn` (tasks), `environment`,
   `environmentFiles`, `forwardArgs`, `hostFiles` (`readOnly` or `readWrite`: a `mode: run` task with
   `forwardArgs: append` gets each file or folder named after `--` that is outside the project
   mounted at the same path), `interactive`, `timeoutSeconds`, `parallel` (see
   [Tasks in shards](heavy-tasks.md#tasks-in-shards)), `cpus` and `memory` (see
   [Heavy tasks take turns](heavy-tasks.md#heavy-tasks-take-turns)). `startup.tasks` lists tasks `ace up` runs after the stack is
   up.
4. Check with `ace plan up` (what it would clone, copy and start, with ports) and
   `ace plan task <task>`; then `ace up`.

Never write Compose content for Ace's sake beyond the variables above, and never invent keys:
`ace.yaml` rejects unknown keys (`manifest_invalid`).
