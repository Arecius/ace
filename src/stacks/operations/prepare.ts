import { dirname, resolve } from '@std/path';
import { operation, reject } from '@/core/operation.ts';
import type { ComposeInvocation } from '@/infrastructure/compose.ts';
import type { ComposeModel } from '@/infrastructure/composeModel.ts';
import { hostEnvironment } from '@/infrastructure/process.ts';
import { gitMountsFile, gitMountsOverride } from '@/stacks/lib/gitMounts.ts';
import { missingAsNull } from '@/stacks/lib/missingAsNull.ts';
import { proxyMountsFile, proxyMountsOverride } from '@/stacks/lib/proxyMounts.ts';
import { variantActive, variantFile } from '@/stacks/lib/variants.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';
import { gitDirectoriesByService } from '@/stacks/queries/gitDirectoriesByService.ts';
import { isolationOf } from '@/stacks/queries/isolationOf.ts';

type Invocation = Omit<ComposeInvocation, 'model'>;

type PrepareInput = {
  // Compose's own rendering of the model, which refuses what Compose cannot read.
  normalize: (invocation: Invocation) => Promise<ComposeModel>;
  context: DerivedContext;
  // False for a look at the model that goes before the stack is brought up, which must not
  // leave a variant that was never started.
  saveVariant?: boolean;
};

type Loaded = { invocation: Invocation; model: ComposeModel };

/**
 * Stacks.Prepare: the Compose invocation of the workspace's stack, from ace.yaml and the derived
 * context, checked against what would break isolation between workspaces. It writes the
 * workspace's Git mounts, which Ace adds after checking the project's own model; unless the call
 * only looks at the model, it also writes the proxy mounts and saves the variant the stack is
 * rendered with.
 *
 * @returns The invocation (argv prefix, environment, directory) with the rendered model.
 * @error `definition_missing` (`file`): a definition file of the workspace is not there.
 * @error What Compose refuses of the model passes through.
 * @error `compose_feature_unsupported`: a service names its container, borrows volumes or shares
 *   the host's or another service's namespaces.
 * @error `resource_ownership_unknown`: a bind source, volume or network is not the workspace's.
 * @error `directory_bind_unsupported`: a service binds a folder in a project with no repository.
 * @error `port_binding_invalid`: a published port is not the one Ace reserved for it.
 * @error `build_image_not_isolated`: a built image is not named after the Compose project.
 * @error `resource_scope_invalid`: a volume is external where ace.yaml says otherwise.
 */
export const Prepare = operation({
  name: 'Stacks.Prepare',
  validate,
  process,
});

async function validate({ normalize, context }: PrepareInput): Promise<Loaded> {
  const { project } = context;

  // A workspace made before its definition was complete (or edited since) must say which file
  // is missing rather than hand Compose a path that does not exist.
  const [missing] = project.unresolvedDefinitions ?? [];

  if (missing) {
    return reject({ id: 'definition_missing', file: missing });
  }

  const invocation = {
    prefix: composePrefix(context),
    environment: { ...hostEnvironment(), ...context.environment },
    directory: project.root,
  };

  const model = await normalize(invocation);

  const errors = await isolationOf({
    manifest: context.manifest,
    projectRoot: project.root,
    composeProject: context.composeProject,
    model,
    reservations: context.ports.map(({ key, port }) => ({ key, port, host: '127.0.0.1' })),
  });

  if (errors.length) {
    return reject(...errors);
  }

  return { invocation, model };
}

async function process(input: PrepareInput, loaded: Loaded): Promise<ComposeInvocation> {
  const { context, saveVariant = true } = input;
  const { invocation, model } = loaded;

  addFile(invocation.prefix, await writeGitMounts(context, model));

  // Every later command renders the stack with the variant it was brought up with, and with its
  // routed endpoints' alias and route label; a look at the model leaves neither behind.
  if (saveVariant) {
    addFile(invocation.prefix, await writeProxyMounts(context, model));
    await writeVariant(context);
  }

  return { ...invocation, model };
}

// The arguments Compose takes before its command: the project's files, env files and profiles.
function composePrefix(context: DerivedContext): string[] {
  const { project, manifest, composeProject } = context;
  const prefix = ['compose'];

  for (const file of manifest.compose.files) {
    prefix.push('-f', resolve(project.directory, file));
  }

  for (const file of manifest.compose.environmentFiles) {
    prefix.push('--env-file', resolve(project.directory, file));
  }

  prefix.push('--project-directory', project.root, '--project-name', composeProject);

  for (const profile of manifest.compose.profiles) {
    prefix.push('--profile', profile);
  }

  return prefix;
}

// An override file goes after the last Compose file, so it applies after them.
function addFile(prefix: string[], file: string | null): void {
  if (file) {
    prefix.splice(prefix.lastIndexOf('-f') + 2, 0, '-f', file);
  }
}

// Worktrees need their common Git directory; any checkout may also use external objects. Writes
// the override that mounts them, or removes it when none is needed; the file to pass, or null.
async function writeGitMounts(
  context: DerivedContext,
  model: ComposeModel,
): Promise<string | null> {
  const needed = await gitDirectoriesByService({
    manifest: context.manifest,
    projectRoot: context.project.root,
    model,
    alternatesOnly: context.workspaceName === 'default',
  });

  return writeOverride(gitMountsFile(context.workspaceRoot), gitMountsOverride(needed));
}

// The routed services' aliases and route labels, or no file when no endpoint is proxied.
function writeProxyMounts(context: DerivedContext, model: ComposeModel): Promise<string | null> {
  return writeOverride(
    proxyMountsFile(context.workspaceRoot),
    proxyMountsOverride({ context, model }),
  );
}

// Writes the override unless the file already says the same, or removes the file when there is
// no override. The file to pass to Compose, or null.
async function writeOverride(file: string, override: unknown): Promise<string | null> {
  if (!override) {
    await Deno.remove(file).catch(missingAsNull);

    return null;
  }

  const text = `${JSON.stringify(override, null, 2)}\n`;

  if ((await readText(file)) !== text) {
    await Deno.mkdir(dirname(file), { recursive: true });
    await Deno.writeTextFile(file, text);
  }

  return file;
}

async function readText(path: string): Promise<string | null> {
  try {
    return await Deno.readTextFile(path);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound || error instanceof Deno.errors.IsADirectory) {
      return null;
    }

    throw error;
  }
}

// Saves the variant the stack is rendered with, as `Stacks.Derive` reads it; a stack without one
// leaves no file. A file that already says the same is not written again, so its time keeps
// saying when the variant changed.
async function writeVariant(context: DerivedContext): Promise<void> {
  const { workspaceRoot, composeProject, variant } = context;
  const file = variantFile(workspaceRoot);

  if (!variantActive(variant)) {
    await Deno.remove(file).catch(missingAsNull);

    return;
  }

  const text = `${JSON.stringify(
    { stack: composeProject, variant: variant.name, set: variant.set },
    null,
    2,
  )}\n`;

  const saved = await Deno.readTextFile(file).catch(missingAsNull);

  if (saved === text) {
    return;
  }

  await Deno.mkdir(dirname(file), { recursive: true });
  await Deno.writeTextFile(file, text);
}
