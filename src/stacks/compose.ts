import { resolve } from '@std/path';
import { fail, type OperationResult, succeed } from '@/core/operation.ts';
import type { Trace } from '@/core/trace.ts';
import { type ComposeInvocation, createComposeCommands } from '@/infrastructure/compose.ts';
import { hostEnvironment, type ProcessRunner } from '@/infrastructure/process.ts';
import { writeGitMounts } from '@/stacks/lib/git-mounts.ts';
import { checkIsolation } from '@/stacks/lib/isolation.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';
import { writeVariant } from '@/stacks/variants.ts';

// Compose for the stack of one workspace: `prepare` builds the invocation from the derived
// context, and `command` runs Compose with it.
export function createCompose({
  runner,
  signal,
  trace,
}: {
  runner: ProcessRunner;
  signal: AbortSignal;
  trace: Trace;
}) {
  const { command, normalize } = createComposeCommands({ runner, signal, trace });

  // Argv and environment come from ace.yaml and the derived context. The only files written are a
  // named workspace's Git mounts, which Ace adds after checking the project's own model, and the
  // variant the stack is rendered with.
  async function prepare({
    context,
  }: {
    context: DerivedContext;
  }): Promise<OperationResult<ComposeInvocation>> {
    const { project, manifest, composeProject } = context;
    const definitionDirectory = project.directory;

    // A workspace made before its definition was complete (or edited since) must say which file
    // is missing rather than hand Compose a path that does not exist.
    const [missing] = project.unresolvedDefinitions ?? [];

    if (missing) {
      return fail(`definition_missing:${missing}`);
    }

    const prefix = ['compose'];

    for (const file of manifest.compose.files) {
      prefix.push('-f', resolve(definitionDirectory, file));
    }

    for (const file of manifest.compose.environmentFiles) {
      prefix.push('--env-file', resolve(definitionDirectory, file));
    }

    prefix.push('--project-directory', project.root, '--project-name', composeProject);

    for (const profile of manifest.compose.profiles) {
      prefix.push('--profile', profile);
    }

    const invocation = {
      prefix,
      environment: { ...hostEnvironment(), ...context.environment },
      directory: project.root,
    };

    const normalized = await normalize(invocation);

    if (!normalized.success) {
      return normalized;
    }

    const errors = await checkIsolation({
      manifest,
      projectRoot: project.root,
      composeProject,
      model: normalized.data,
      reservations: context.ports.map(({ key, port }) => ({ key, port, host: '127.0.0.1' })),
    });

    if (errors.length) {
      return fail(...errors);
    }

    // Worktrees need their common Git directory; any checkout may also use external objects.
    const gitMounts = await writeGitMounts({
      manifest,
      projectRoot: project.root,
      workspaceRoot: context.workspaceRoot,
      model: normalized.data,
      alternatesOnly: context.workspaceName === 'default',
    });

    if (gitMounts) {
      const files = prefix.lastIndexOf('-f') + 2;

      prefix.splice(files, 0, '-f', gitMounts);
    }

    // Every later command renders the stack with the variant it was brought up with.
    await writeVariant({
      workspaceRoot: context.workspaceRoot,
      composeProject,
      variant: context.variant,
    });

    return succeed({ ...invocation, model: normalized.data });
  }

  return { prepare, command };
}

export type Compose = ReturnType<typeof createCompose>;
