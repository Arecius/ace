# Examples

[← Back to the README](../README.md)

Both examples below were run against real Docker. To try one, put its files in a new Git repository
with one commit. The Compose progress lines are left out of the first one.

## A minimal project

The [Quickstart](../README.md#quickstart) example: a Git repository `blog` with a web service and a
volume. `compose.yaml`:

```yaml
services:
  web:
    image: nginx
    ports:
      - '8080:80'
    volumes:
      - pages:/usr/share/nginx/html
volumes:
  pages:
```

`ace init` drafts `ace.yaml` from it, asks whether new workspaces get a copy of the volume and prints
the one line to change. It never edits the Compose file:

```console
$ ace init
Give each new workspace a copy of volume pages (size unknown)?
It is copied at the first ace up -w, with the source's service stopped meanwhile; a full copy asks first. [y/N] y
Wrote ace.yaml for blog: /home/me/blog/ace.yaml

Volumes:
  pages: seeded from default

Change compose.yaml before ace up (Ace never edits it):
Ace refuses the stack until then, as a second copy cannot share a fixed host port or a container's name.
  compose.yaml:5 (web): publish through the variable
    -       - '8080:80'
    +       - '127.0.0.1:${ACE_PORT_WEB:-8080}:80'

Notes:
  - Commit compose.yaml before ace up -w <name>: a new workspace is a worktree of the commit you are on and holds only what is committed. Commit ace.yaml too, so each branch carries its own.

Next: ace up, then ace up -w <name> for a second copy.
```

The `ace.yaml` it wrote. `seed: default` is what gives a new workspace a copy of the volume
([Volumes](volumes.md)):

```yaml
schemaVersion: 1
project:
  id: blog
compose:
  files: [compose.yaml]
defaults:
  services: [web]
  endpoint: web
resources:
  volumes:
    pages: { scope: workspace, seed: default }
ports:
  web: { service: web, target: 80, variable: ACE_PORT_WEB, preferred: 8080 }
endpoints:
  web: { service: web, port: web }
```

Make the change to `compose.yaml`, commit both files, then:

```console
$ git add ace.yaml compose.yaml
$ git commit -m 'Run with Ace'
$ ace up
blog · default is up
  web  running (no health check)
$ ace exec web sh -c 'echo "from the first copy" > /usr/share/nginx/html/index.html'
$ ace up -w feature
Seeding volume pages from workspace default (reflink)
Created workspace feature on branch ace/feature, from 4f2a9c17d8b3 (the commit this checkout is on).
blog · feature is up
  web  running (no health check)
$ ace open --print
http://127.0.0.1:8080/
$ ace open -w feature --print
http://127.0.0.1:8081/
$ curl "$(ace open -w feature --print)"
from the first copy
$ ace workspace remove feature --delete-data
Remove workspace feature? [y/N]: y
Removed workspace feature.
Deleted volumes: ace-blog-feature-90623451_pages
Kept branch ace/feature in project.
$ ace down --volumes
blog · default is down
Deleted volumes: ace-blog-default-e240d84e_pages
```

## A fuller project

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
