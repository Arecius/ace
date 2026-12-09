import { resolve } from '@std/path';
import { reject, Rejection } from '@/core/operation.ts';
import { type ComposeInvocation, createComposeCommands } from '@/infrastructure/compose.ts';
import {
  hostEnvironment,
  type ProcessOutcome,
  type ProcessRunner,
} from '@/infrastructure/process.ts';
import { writeGitMounts } from '@/stacks/lib/gitMounts.ts';
import { checkIsolation } from '@/stacks/lib/isolation.ts';
import { writeProxyMounts } from '@/stacks/lib/proxyMounts.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';
import { writeVariant } from '@/stacks/operations/derive.ts';

type ComposeDependencies = { runner: ProcessRunner; signal: AbortSignal };

type Normalize = ReturnType<typeof createComposeCommands>['normalize'];

type PrepareRequest = {
  context: DerivedContext;
  // False for a look at the model that goes before the stack is brought up, which must not
  // leave a variant that was never started.
  saveVariant?: boolean;
};

// Compose for the stack of one workspace: `prepare` builds the invocation from the derived
// context, and `command` runs Compose with it.
export function createCompose(dependencies: ComposeDependencies) {
  const { command, normalize } = createComposeCommands(dependencies);

  return { prepare: (request: PrepareRequest) => prepareInvocation(normalize, request), command };
}

export type Compose = ReturnType<typeof createCompose>;

// The outcome of a Compose call whose refusal the caller lives with; null when Compose could not
// be run at all (the call raised a rejection).
export async function tryCompose(
  compose: Pick<Compose, 'command'>,
  request: Parameters<Compose['command']>[0],
): Promise<ProcessOutcome | null> {
  try {
    return await compose.command(request);
  } catch (error) {
    if (!(error instanceof Rejection)) {
      throw error;
    }

    return null;
  }
}

// Argv and environment come from ace.yaml and the derived context. The only files written are a
// named workspace's Git mounts, which Ace adds after checking the project's own model, and the
// variant the stack is rendered with. Rejects with `definition_missing` (`file`), what Compose
// refused of the model, or the identifiers of the isolation check.
async function prepareInvocation(
  normalize: Normalize,
  request: PrepareRequest,
): Promise<ComposeInvocation> {
  const { context, saveVariant = true } = request;
  const { project, manifest, composeProject } = context;

  // A workspace made before its definition was complete (or edited since) must say which file
  // is missing rather than hand Compose a path that does not exist.
  const [missing] = project.unresolvedDefinitions ?? [];

  if (missing) {
    return reject({ id: 'definition_missing', file: missing });
  }

  const prefix = composePrefix(context);

  const invocation = {
    prefix,
    environment: { ...hostEnvironment(), ...context.environment },
    directory: project.root,
  };

  const model = await normalize(invocation);

  const errors = await checkIsolation({
    manifest,
    projectRoot: project.root,
    composeProject,
    model,
    reservations: context.ports.map(({ key, port }) => ({ key, port, host: '127.0.0.1' })),
  });

  if (errors.length) {
    return reject(...errors);
  }

  // Worktrees need their common Git directory; any checkout may also use external objects.
  const gitMounts = await writeGitMounts({
    manifest,
    projectRoot: project.root,
    workspaceRoot: context.workspaceRoot,
    model,
    alternatesOnly: context.workspaceName === 'default',
  });

  if (gitMounts) {
    const files = prefix.lastIndexOf('-f') + 2;

    prefix.splice(files, 0, '-f', gitMounts);
  }

  // Every later command renders the stack with the variant it was brought up with, and with its
  // routed endpoints' alias and route label; a look at the model leaves neither behind.
  if (saveVariant) {
    const proxyMounts = await writeProxyMounts({ context, model });

    if (proxyMounts) {
      const files = prefix.lastIndexOf('-f') + 2;

      prefix.splice(files, 0, '-f', proxyMounts);
    }

    await writeVariant({
      workspaceRoot: context.workspaceRoot,
      composeProject,
      variant: context.variant,
    });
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
