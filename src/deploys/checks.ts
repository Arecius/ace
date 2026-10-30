import { join, relative, resolve } from '@std/path';
import {
  fail,
  type Failure,
  failWithDetails,
  type OperationResult,
  renameFailure,
  succeed,
} from '@/core/operation.ts';
import { loadEnvironmentFiles } from '@/environment/precedence.ts';
import type { Git } from '@/infrastructure/git.ts';
import type { Manifest } from '@/projects/schemas.ts';
import { scriptCommand } from '@/tasks/plan.ts';
import type { ResolveOutput } from '@/workspaces/operations/resolve.ts';

// What `ace deploy` and `ace plan deploy` both establish, in the same order. `ace deploy` stops at
// the first failed check; the plan carries on and reports them all.

export type InspectInput = {
  context: ResolveOutput;
  environment: string;
  ref: string;
  forwarded: string[];
};

type Check = { name: string; error: string | null };

export type Inspection = {
  checks: Check[];
  // What keeps the working tree from being clean, one `XY path` entry each.
  changes: string[];
  commit: string | null;
  version: string | null;
  command: string[] | null;
  repository: string;
  // The folder the script runs from, relative to the top of the repository.
  folder: string;
  timeoutSeconds: number | null;
  environmentFiles: string[];
  // Never shown, recorded or traced: only `ace deploy` reads this, to hand it to the script.
  values: Record<string, string>;
  // The first failed check, with the tool's own words or the files in the way.
  refusal: Failure | null;
};

type Definition = Manifest['deploy'][string];

type ResolvedRef = { commit: string | null; error: string | null };

// Deno refuses to start a program with one of these under a scoped --allow-run, unless it is empty.
const loaderVariable = /^\s*(LD_|DYLD_)/;

const refused = (error: string): ResolvedRef => ({ commit: null, error });

function sourceFolder({ manifest, project }: ResolveOutput, definition?: Definition): string {
  return definition?.repository
    ? resolve(project.root, manifest.repositories[definition.repository].path)
    : project.directory;
}

export async function exists(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);

    return true;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) {
      return false;
    }

    throw error;
  }
}

// A branch means what origin has: a local branch that differs from it, or that origin does not
// have, is refused, so a stale or unpushed branch never deploys.
async function resolveBranch(
  git: Git,
  root: string,
  branch: string,
  local: boolean,
): Promise<Failure | ResolvedRef> {
  const published = await git.commitOf(root, `refs/remotes/origin/${branch}`);

  if (!published.success) {
    return published;
  }

  const held = local ? await git.commitOf(root, `refs/heads/${branch}`) : published;

  if (!held.success) {
    return held;
  }

  return {
    commit: published.data,
    error: held.data === published.data ? null : 'deploy_branch_differs',
  };
}

// The commit a ref means. A name that is both a tag and a branch is refused, because either guess
// could deploy the wrong thing; `refs/tags/<name>` and `origin/<name>` say which one.
export async function resolveRef({
  git,
  root,
  ref,
}: {
  git: Git;
  root: string;
  ref: string;
}): Promise<Failure | ResolvedRef> {
  if (!ref || ref.startsWith('-') || ref.includes('\0')) {
    return refused('deploy_ref_invalid');
  }

  const valid = await git.refFormatValid(root, ref);

  if (!valid.success) {
    return valid;
  }

  if (!valid.data) {
    return refused('deploy_ref_invalid');
  }

  const branch = ref.replace(/^(refs\/)?heads\//, '');
  const tag = await git.refExists(root, `refs/tags/${ref}`);

  if (!tag.success) {
    return tag;
  }

  const local = await git.refExists(root, `refs/heads/${branch}`);

  if (!local.success) {
    return local;
  }

  const remote = await git.refExists(root, `refs/remotes/origin/${branch}`);

  if (!remote.success) {
    return remote;
  }

  if (tag.data && (local.data || remote.data)) {
    return refused('deploy_ref_ambiguous');
  }

  if (remote.data) {
    return resolveBranch(git, root, branch, local.data);
  }

  if (local.data) {
    return refused('deploy_commit_unpublished');
  }

  const commit = await git.commitOf(root, ref);

  if (!commit.success) {
    return commit;
  }

  return { commit: commit.data, error: commit.data ? null : 'deploy_ref_unresolved' };
}

function commandOf(definition: Definition, forwarded: string[]): string[] {
  const command =
    definition.script === undefined
      ? (definition.argv as string[])
      : [scriptCommand(definition.script)];

  return [...command, ...forwarded];
}

// The environment files in order, then whether those variables and the host's can be passed on. A
// failure names the file or the variable, never a value, and no parser message is carried over.
async function readEnvironment(
  folder: string,
  definition: Definition,
  record: (name: string, error: string | null) => void,
): Promise<Record<string, string>> {
  const values: Record<string, string> = {};

  for (const file of definition.environmentFiles) {
    const loaded = await loadEnvironmentFiles([resolve(folder, file)]);

    if (!loaded.success) {
      const error =
        loaded.errors[0] === 'environment_file_missing'
          ? 'deploy_environment_file_missing'
          : 'deploy_environment_file_malformed';

      record(`environment file ${file}`, `${error}:${file}`);

      return values;
    }

    Object.assign(values, ...loaded.data);
    record(`environment file ${file}`, null);
  }

  const blocked = Object.entries({ ...Deno.env.toObject(), ...values }).find(
    ([key, value]) => loaderVariable.test(key) && value.trim(),
  );

  record('variables can be passed on', blocked ? `deploy_environment_refused:${blocked[0]}` : null);

  return values;
}

export async function inspect({
  git,
  input,
  fetching,
}: {
  git: Git;
  input: InspectInput;
  // `ace deploy` fetches and stops at the first failure; the plan does neither.
  fetching: boolean;
}): Promise<OperationResult<Inspection>> {
  const { context, environment, ref, forwarded } = input;
  const definition = context.manifest.deploy[environment];
  const folder = sourceFolder(context, definition);

  const inspection: Inspection = {
    checks: [],
    changes: [],
    commit: null,
    version: null,
    command: definition ? commandOf(definition, forwarded) : null,
    repository: folder,
    folder: '',
    timeoutSeconds: definition?.timeoutSeconds ?? null,
    environmentFiles: definition?.environmentFiles ?? [],
    values: {},
    refusal: null,
  };

  const record = (name: string, error: string | null, refusal?: Failure) => {
    inspection.checks.push({ name, error });

    if (error) {
      inspection.refusal ??= refusal ?? fail(error);
    }
  };

  const stopped = () => fetching && inspection.refusal !== null;

  record('environment is declared', definition ? null : 'deploy_environment_unknown');

  if (stopped()) {
    return succeed(inspection);
  }

  const root = (await exists(folder)) ? await git.checkoutTop(folder) : succeed(null);

  if (!root.success) {
    return root;
  }

  if (root.data === null) {
    record('folder is a Git checkout', 'deploy_repository_missing');

    return succeed(inspection);
  }

  inspection.repository = root.data;
  inspection.folder = relative(root.data, folder);

  const dirty = await git.status(root.data);

  if (!dirty.success) {
    return dirty;
  }

  inspection.changes = dirty.data;

  record(
    'working tree is clean',
    dirty.data.length ? 'deploy_tree_dirty' : null,
    failWithDetails('deploy_tree_dirty', { stderr: dirty.data.join('\n'), exitCode: null }),
  );

  if (stopped()) {
    return succeed(inspection);
  }

  if (fetching) {
    const fetched = await git.fetchOrigin(root.data);

    if (!fetched.success && fetched.errors[0] === 'operation_cancelled') {
      return fetched;
    }

    record(
      'origin was fetched',
      fetched.success ? null : 'deploy_fetch_failed',
      fetched.success ? undefined : renameFailure(fetched, 'deploy_fetch_failed'),
    );

    if (stopped()) {
      return succeed(inspection);
    }
  }

  const resolved = await resolveRef({ git, root: root.data, ref });

  if ('success' in resolved) {
    return resolved;
  }

  const { commit, error } = resolved;

  record('ref resolves to a commit', error);

  if (stopped() || !commit) {
    return succeed(inspection);
  }

  const published = await git.onOrigin(root.data, commit);

  if (!published.success) {
    return published;
  }

  record('commit is on origin', published.data ? null : 'deploy_commit_unpublished');

  if (stopped()) {
    return succeed(inspection);
  }

  const version = await git.describe(root.data, commit);

  if (!version.success) {
    return version;
  }

  inspection.commit = commit;
  inspection.version = version.data;

  if (!definition) {
    return succeed(inspection);
  }

  if (definition.script !== undefined) {
    const script = definition.script.replace(/^\.\//, '');
    const mode = await git.fileMode(root.data, commit, join(inspection.folder, script));

    if (!mode.success) {
      return mode;
    }

    if (mode.data === null) {
      record('script exists at the commit', `deploy_script_missing:${script}`);
    } else {
      record(
        'script is executable at the commit',
        mode.data === '100644' ? `deploy_script_not_executable:${script}` : null,
      );
    }

    if (stopped()) {
      return succeed(inspection);
    }
  }

  inspection.values = await readEnvironment(folder, definition, record);

  return succeed(inspection);
}
