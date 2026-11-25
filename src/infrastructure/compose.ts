import { resolve } from '@std/path';
import { fail, type OperationResult, succeed, toolFailure } from '@/core/operation.ts';
import { checkIsolation } from '@/diagnostics/isolation.ts';
import type { DerivedContext } from '@/workspaces/operations/derive.ts';
import { writeGitMounts } from '@/workspaces/git-mounts.ts';
import { writeVariant } from '@/stacks/variants.ts';
import { ComposeSchema, type ComposeModel } from '@/infrastructure/compose-model.ts';
import type { Trace } from './trace.ts';
import {
  DockerReadCaptureBytes,
  hostEnvironment,
  runDocker,
  type ProcessOutcome,
  type ProcessRunner,
  processSucceeded,
} from './process.ts';

export type ComposeInvocation = {
  prefix: string[];
  environment: Record<string, string>;
  directory: string;
  model: ComposeModel;
};

export function createCompose({
  runner,
  signal,
  trace,
}: {
  runner: ProcessRunner;
  signal: AbortSignal;
  trace: Trace;
}) {
  const { report } = trace;

  function stepEvents(): (bytes: Uint8Array, source: 'stdout' | 'stderr') => void {
    const decoder = new TextDecoder();
    let pending = '';

    return (bytes, source) => {
      if (source !== 'stderr') {
        return;
      }

      const lines = (pending + decoder.decode(bytes, { stream: true })).split('\n');

      pending = lines.pop()!;

      for (const line of lines.filter((text) => text.trim())) {
        trace.emit({
          timestamp: new Date().toISOString(),
          level: 'info',
          event: 'compose_step',
          invocationId: trace.invocationId,
          correlationId: trace.invocationId,
          transactionId: null,
          operation: 'Compose',
          projectId: trace.projectId,
          workspaceId: trace.workspaceId,
          context: { line },
        });
      }
    };
  }

  async function command({
    invocation,
    argv,
    stream = false,
    output = stream ? 'stream' : 'capture',
    stdin = 'closed',
    timeoutMs = 120000,
    linePrefix,
    until,
    beforeInterrupt,
    onInterrupt,
    captureBytes,
    steps = false,
  }: {
    invocation: Omit<ComposeInvocation, 'model'>;
    argv: string[];
    stream?: boolean;
    // `inherit` hands the terminal to the child, which interactive commands need.
    output?: 'capture' | 'stream' | 'inherit';
    stdin?: 'closed' | 'inherit';
    timeoutMs?: number | null;
    linePrefix?: string;
    // Ends this command early, as a cancel does: a sharded run's task deadline.
    until?: AbortSignal;
    beforeInterrupt?: (exited: Promise<unknown>) => Promise<void>;
    onInterrupt?: () => void;
    // Raised for output Ace parses; see DockerReadCaptureBytes.
    captureBytes?: number;
    // Compose's lines on standard error (`Container … Started`) go out as `compose_step` events
    // while it runs, for a command whose output is otherwise only read at its end.
    steps?: boolean;
  }): Promise<OperationResult<ProcessOutcome>> {
    const result = await runDocker(runner, {
      argv: [...invocation.prefix, ...argv],
      cwd: invocation.directory,
      env: invocation.environment,
      stdin,
      output,
      timeoutMs,
      signal: until ? AbortSignal.any([signal, until]) : signal,
      ...(linePrefix === undefined ? {} : { linePrefix }),
      ...(beforeInterrupt === undefined ? {} : { beforeInterrupt }),
      ...(onInterrupt === undefined ? {} : { onInterrupt }),
      ...(captureBytes === undefined ? {} : { captureBytes }),
      ...(steps ? { onOutput: stepEvents() } : {}),
    });

    if (!result.success) {
      return result;
    }

    if (result.data.cancelled) {
      return fail('operation_cancelled');
    }

    if (result.data.timedOut) {
      return fail('operation_timeout');
    }

    return result;
  }

  async function normalize(invocation: Omit<ComposeInvocation, 'model'>) {
    const result = await command({
      invocation,
      argv: ['config', '--format', 'json'],
      captureBytes: DockerReadCaptureBytes,
    });

    if (!result.success) {
      return result;
    }

    if (result.data.truncated) {
      return fail('compose_output_invalid');
    }

    if (!processSucceeded(result.data)) {
      report.childExitCode = result.data.exitCode;

      return toolFailure('docker compose', 'compose_failed', result.data);
    }

    try {
      const parsed = ComposeSchema.safeParse(JSON.parse(result.data.stdout));

      return parsed.success ? succeed(parsed.data) : fail('compose_output_invalid');
    } catch {
      return fail('compose_output_invalid');
    }
  }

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
