# Deploys

[← Back to the README](../README.md)

`ace deploy` runs **your** deploy script for one exact published commit and notes the outcome as a
Git tag on `origin`. Like `ace run`, Ace gives the verb and the project declares the script. Ace
resolves the ref, makes the safety checks, starts the script and pushes the tag. Your script does the
build, copy, install, health check and rollback; Ace has no notion of any of those, and it is not a
deployment system.

```yaml
deploy:
  homelab:
    script: scripts/deploy-homelab.sh
    status: scripts/deploy-status.sh
    environmentFiles: [.env.deploy]
    timeoutSeconds: 3600
```

Environment names are lower-case slugs. An environment takes **exactly one** of `argv` or `script`,
as a task does. A script is relative with no `..` segment, must exist at the deployed commit and
must be committed executable.

| Key                | Default | Meaning                                                                                                                                                                                  |
| ------------------ | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `repository`       | none    | The repository to deploy, when the project declares several. Without it: the Git checkout holding `ace.yaml`.                                                                            |
| `status`           | none    | A script `ace deploys <environment>` runs after the history, to show what is deployed now. Relative, with no `..` segment. See [the history](#the-deploy-history-and-the-status-script). |
| `environmentFiles` | `[]`    | Files read from your checkout, in order, into the script's environment. They are gitignored, so they are not in the worktree. A missing one is refused.                                  |
| `timeoutSeconds`   | `3600`  | Longest run, up to 86400.                                                                                                                                                                |
| `tags`             | `push`  | Where the deploy tag goes: `push` to origin, `local` in your checkout only, `off` for no tag. See [the deploy tag](#the-deploy-tag).                                                     |

```sh
ace plan deploy homelab v1.2   # what would happen; nothing runs
ace deploy homelab v1.2        # a tag, a commit, a branch name, or a revision such as HEAD~1
ace deploy homelab main -- --fast
ace deploys                    # what was deployed, newest first; asks origin
ace deploys homelab            # that environment, then its status script
```

## The checks

Ace checks, in this order, and stops at the first failure:

| Check                                                                                                                                              | Refused with                                                                                                                                                                   |
| -------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| The environment is declared.                                                                                                                       | `deploy_environment_unknown`                                                                                                                                                   |
| A declared `repository` path is a Git root of its own, not a folder inside one.                                                                    | `deploy_repository_missing`                                                                                                                                                    |
| The working tree is clean: untracked files count, ignored ones do not.                                                                             | `deploy_tree_dirty`                                                                                                                                                            |
| `git fetch --prune origin` and `git ls-remote --tags origin` work.                                                                                 | `deploy_fetch_failed`                                                                                                                                                          |
| The ref names a commit.                                                                                                                            | `deploy_ref_unresolved`                                                                                                                                                        |
| A tag the ref names is at the same commit on `origin`, if `origin` has it.                                                                         | `deploy_tag_differs`                                                                                                                                                           |
| A branch or a tag of `origin` reaches the commit, so it is published.                                                                              | `deploy_commit_unpublished`                                                                                                                                                    |
| A branch name means `origin/<branch>`; a local branch that differs from it fails.                                                                  | `deploy_branch_differs`                                                                                                                                                        |
| The folder the deploy runs from exists at the commit.                                                                                              | `deploy_folder_missing`                                                                                                                                                        |
| The script exists at the commit and is executable.                                                                                                 | `deploy_script_missing`, `deploy_script_not_executable`                                                                                                                        |
| The environment files exist, can be read and parse, no variable starts with `LD_` or `DYLD_`, in any case, with a value, and no value holds a NUL. | `deploy_environment_file_missing`, `deploy_environment_file_unreadable`, `deploy_environment_file_malformed`, `deploy_environment_refused`, `deploy_environment_value_refused` |
| A temporary folder can be made and, for a script, can run programs.                                                                                | `deploy_temp_unavailable`, `deploy_temp_not_executable`                                                                                                                        |

A name that is both a tag and a branch is refused with `deploy_ref_ambiguous`: write
`refs/tags/<name>` or `origin/<name>`.

## Which refs count

`ace deploy` reads refs as `origin` has them right now. It fetches with prune, so a branch deleted on
`origin` no longer counts, and it reads `origin`'s tags once, comparing each by the commit it holds:
a tag at another commit there is refused, and a tag at the same commit publishes a commit that is on
no branch. Tags under `deploy/` never publish anything, so a commit from a deleted branch does not
stay deployable because it was deployed once; a `deploy/` tag given as the ref is refused unless a
branch of `origin` holds its commit. A tag on `origin` you never fetched does not resolve: run
`git fetch origin tag <name>` first. `HEAD` is the commit you have checked out, never `origin`'s default branch, and revisions such
as `HEAD~1` resolve like a sha, through the same published check.

## Planning a deploy

`ace plan deploy` makes the same checks without touching the network, so its answer is as of the last
fetch: it sees neither a deleted branch nor a moved tag. It reports every failed check instead of the
first one, including the environment files and variables when the ref does not resolve. A commit
that only a local tag reaches passes with a `note` on the check, also in `--json`, saying that it
cannot be confirmed without the network and that `ace deploy` will confirm it.

## How the script runs

The script runs on the host, not in a container, from a temporary detached Git worktree of the commit
in a new `ace-deploy-*` folder of the system's temporary folder. An old version therefore deploys
with its own script and code. The folder is removed afterwards, also after a failure or Ctrl-C.
`TMPDIR` moves it: set it when the temporary folder is a small `tmpfs`, which a build can fill, or a
mount that forbids running programs, where a script cannot start.
Submodules are not populated in the worktree; a script that needs them runs
`git submodule update --init` itself. Standard input is closed. The script gets the host environment, then the environment files, then:

| Variable             | Value                                                              |
| -------------------- | ------------------------------------------------------------------ |
| `ACE_DEPLOY_ENV`     | The environment name.                                              |
| `ACE_DEPLOY_REF`     | The ref as you typed it.                                           |
| `ACE_DEPLOY_COMMIT`  | The full commit sha.                                               |
| `ACE_DEPLOY_VERSION` | `git describe --tags --always --exclude 'deploy/*'` at the commit. |
| `ACE_PROJECT_ROOT`   | The project's own checkout.                                        |

Keep hosts, users and paths in those files. Their values never appear in plan output, `--json`, trace
events or warnings; only file and variable names do.

The script's standard output and error pass through unchanged, and `--json` puts them on standard
error, as for a task. A failed script exits `5` with `deploy_failed`, a timeout `124`, Ctrl-C `130`.
On a timeout or Ctrl-C Ace sends `SIGTERM` to the script and everything it started, then `SIGKILL`
after five seconds. A process the script leaves running on success keeps running, but it does not
hold `ace deploy` up. `ace deploy` needs no Docker unless your script does.

## The deploy tag

When the script has run to an end, whatever the result, `ace deploy` pushes **one tag** to `origin` of
the repository it deployed:

```text
deploy/<environment>/<start time, UTC, yyyymmddThhmmssZ>-<result>
deploy/homelab/20261031T050817Z-succeeded
```

The result is `succeeded`, `failed`, `timed_out` or `cancelled`. The tag is lightweight, points at the
deployed commit, is pushed with `git push origin <sha>:refs/tags/<tag>` from your checkout and is
never forced. **This is the only thing Ace ever pushes**, and running `ace deploy` is your consent to
that one push. `ace plan deploy` shows the prefix and pushes nothing.

- No local tag is created, but `git fetch` brings these tags in like any others, so they appear in
  your local `git tag` lists. Ace's own version and published checks ignore them.
- A refused deploy pushes nothing, and neither does a cancel before the script starts.
- The push has its own 2 minute deadline and never prompts. Ace says when it starts the push, so a
  wait for an SSH agent's key approval (1Password, for example) is not taken for a hang. It still
  runs after Ctrl-C and after a timeout; a second Ctrl-C abandons it.
- If the push fails, the deploy has still happened. Alone that is `deploy_tag_push_failed`, exit `7`,
  with the exact command to push the tag by hand, and it says when the push was abandoned or hit its
  deadline. Ace also records the tag in that repository as `refs/ace/pending/<tag>`, which `git tag`,
  a fetch and a push never see, so `ace deploys` still shows the deploy (see below). After a failed, cancelled or timed-out script, the script's identifier and exit code
  stay, and `deploy_tag_push_failed` is added.
- Two deploys of one environment that start in the same second and end with the same result want the
  same tag. The second is `deploy_tag_push_failed`, of the same commit or another: Ace adds no suffix
  and forces nothing, so `origin` shows one deploy. The message says when the tag was already there.
- A `pre-push` hook of the repository runs on this push too, within the 2 minutes.
- If Ace's own output goes away, as in `ace deploy homelab main | head -1`, the rest of the output is
  dropped and the deploy carries on: the script runs to its end, the tag is pushed, the worktree is
  removed and the exit code is the usual one for the result. A closed terminal that sends Ace
  `SIGHUP` is a cancel.
- A crash pushes no tag: after a `kill -9` of Ace or a power loss, `ace deploys` does not show that
  deploy. Nothing else remembers it.

`tags: local` makes the same tag in your checkout with `git tag` and pushes nothing, so a deploy
never waits on origin's key approval. The history is then this machine's only. A push of all your
tags (`git push --tags`, or `push.followTags`) publishes them, so leave those off in that
repository. `tags: off` makes no tag: the deploy leaves no record and `ace deploys` lists nothing for
that environment. A failed local tag is `deploy_tag_failed`, exit `7`.

With the default `push`, an SSH agent that asks for approval per use (1Password, for example) asks
once per deploy, and `ace deploys` asks again. SSH connection sharing makes one approval last a
while; in `~/.ssh/config`:

```text
Host github.com
  ControlMaster auto
  ControlPath ~/.ssh/cm-%C
  ControlPersist 10m
```

## The deploy history and the status script

`ace deploys [environment]` reads `git ls-remote --tags origin 'refs/tags/deploy/*'` and nothing else,
so every machine sees the same history and a local tag never counts. It lists the time, environment,
result, short commit and, when the commit is in your checkout, its `git describe` version, newest
first. Without an environment it reads every repository a deploy environment uses and merges them,
and checkouts with the same `origin` URL count once.
An environment with `tags: local` is read from your checkout's own `deploy/` tags instead, and
one with `tags: off` has no history. Tag names Ace cannot read are skipped and counted. If `origin` cannot be reached within 2 minutes the
command stops with `deploy_history_unreachable` (exit `3`) and says which it was, Git's refusal or the
deadline: there is no local copy of origin's history to fall back to.

The one local addition is a deploy whose tag push failed. It is listed apart, under "Not on origin
yet, recorded here", with the command that pushes its tag (`pending` in `--json`), and it is still
listed when `origin` cannot be reached (`report.pendingDeploys`), though the command still fails.
Once `origin` has that tag, the next `ace deploys` removes the local record.
The history has no typed ref and no exit code: only the tag's name and commit.

`ace deploys <environment>` then runs that environment's `status` script, if it declares one, to show
what is running now. Plain `ace deploys` never runs one, so it contacts no servers.

- It runs from your checkout as it is now, not a worktree, with no clean-tree check, and started the
  same way as a deploy script. A script of a declared `repository` runs in that checkout.
- It gets the host environment, the environment files, `ACE_DEPLOY_ENV` and `ACE_PROJECT_ROOT`, and
  has 60 seconds.
- Its output passes through as for a task, after the history. `--json` puts it on standard error and
  carries `status: { exitCode }`, or `null` when none is declared.
- A non-zero exit, the deadline, a missing or non-executable script, a missing environment file or a
  refused variable is a warning on standard error, also in `--json` as `status.warning`, and the
  command still exits `0`, because the history was shown. A warning names the file or the variable,
  never a value.
