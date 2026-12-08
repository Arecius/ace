# Volumes: seeding and importing data

[← Back to the README](../README.md)

## Giving a new workspace a copy of another workspace's data

A named workspace starts with empty volumes. Mark a volume with `seed` and the first `ace up -w X`
gives X its own copy of that volume from another workspace, before X's services start:

```yaml
resources:
  volumes:
    pgdata: { seed: default } # or a named workspace, such as production
```

`ace init` writes `seed: default` only for the volumes you choose, when it asks or with `--seed`
([Commands](commands.md#starting-from-a-compose-project)).

- It acts only on a volume X does not have yet. `ace down -w X -v`, then `ace up -w X`, copies it
  again. A workspace never seeds from itself. If the source workspace does not exist or has no
  such volume, X starts with an empty one and Ace says so.
- Ace stops the source's service that mounts the volume while it copies (a live database folder is
  not consistent), then starts it again. It says which services of which workspace before it stops
  them, and when it has started them again; `--json` lists them in `report.sourceStops`
  (`workspace`, `volume`, `services`, `startedAgain`). A task running in the source refuses the seed.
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
  delete a workspace's upper volumes, and a snapshot of this checkout that no workspace uses any
  more. `prune` lists those snapshots before it asks.
- Each snapshot carries the Docker label `dev.ace.seed-checkout`: the folder of the checkout that
  made it. Another checkout's snapshot stays. A snapshot does not follow a checkout that is moved,
  renamed or deleted: once no checkout of the project is at that folder, `ace doctor` and
  `ace workspace prune --volumes` list it (when no workspace uses it) as of unknown owner, with the
  `docker volume rm` that deletes it; Ace never deletes it. A snapshot made by an earlier build has
  no label and is told from the name of the stack it was copied from.

## Bringing data from a stack that ran before Ace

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
  volume, the workspace's volume holds data that is not a copy of the old volume, the image is
  missing, or Docker lacks the disk.
- An import that stopped halfway is finished by running it again: a volume whose copy is already
  in place and checks out is left as it is, and with `--move` its old volume is deleted. An old
  volume Docker refuses to delete is reported; its copy stays.
- An `external` volume is not a substitute: every workspace would share it.
