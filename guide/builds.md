# Image builds

[← Back to the README](../README.md)

## Copies share their image builds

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
- **A build holds CPUs** from the machine's pool ([Heavy tasks take turns](tasks.md#heavy-tasks-take-turns))
  while it runs: `services.<name>.buildCpus`, 2 by default. `--no-wait` on `ace run` covers the build
  too.
- **Files Git ignores are not inputs.** A Dockerfile that copies one (an ignored `.env`, a generated
  file) can reuse an image built with another version of it. `ace up --build` builds anyway and
  replaces the shared image; it also rebuilds a stack that is already running.
- **Not shared:** a build folder outside Git, a remote build context, or `additional_contexts`. Those
  build every time, as before.
- **In `--json`:** each build is reported as `{ service, outcome, seconds }`. `ace up` puts the
  stack's builds under `builds` in the report and the builds of a startup task's run under
  `taskBuilds`; `ace run` gives `taskBuilds` in its data.

## Removing images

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

## Automatic maintenance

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

## Notices about builds

- Ace says when a project builds more than it needs to. After a build that leaves a service's
  image as it was: `[build] the web image was built again and came out the same`, which means a
  file in the build context that the image does not use changed; a `.dockerignore` that lets
  through only what the Dockerfile copies avoids that build (a `Dockerfile.dockerignore` beside a
  Dockerfile applies to it alone). When ten or more new images of one service appear inside
  `ACE_BUILD_IMAGE_HOURS`: `[build] 12 images of app in the last 6h`, which means the image
  copies files that are edited all the time; mount them instead and build what they produce at
  run time, in a task.
