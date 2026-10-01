import { dirname, join, resolve } from '@std/path';
import { fail, type OperationResult, succeed } from '@/core/operation.ts';
import type { Project } from '@/projects/schemas.ts';
import { ComposeSchema, type ComposeModel } from '@/stacks/plan.ts';
import type { Reservation, Workspace } from '@/workspaces/schemas.ts';
import { endpointURL, labels } from '@/workspaces/identity.ts';
import { validateIsolation } from '@/diagnostics/isolation.ts';
import { atomicWrite } from './state.ts';
import type { Trace } from './trace.ts';
import {
  hostEnvironment,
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
  stateDirectory,
  trace,
}: {
  runner: ProcessRunner;
  signal: AbortSignal;
  stateDirectory: string;
  trace: Trace;
}) {
  const { report } = trace;

  async function command({
    invocation,
    argv,
    stream = false,
    output = stream ? 'stream' : 'capture',
    stdin = 'closed',
    timeoutMs = 120000,
  }: {
    invocation: Omit<ComposeInvocation, 'model'>;
    argv: string[];
    stream?: boolean;
    // `inherit` hands the terminal to the child, which interactive commands need.
    output?: 'capture' | 'stream' | 'inherit';
    stdin?: 'closed' | 'inherit';
    timeoutMs?: number | null;
  }): Promise<OperationResult<ProcessOutcome>> {
    const result = await runner.run({
      executable: 'docker',
      argv: [...invocation.prefix, ...argv],
      cwd: invocation.directory,
      env: invocation.environment,
      stdin,
      output,
      timeoutMs,
      signal,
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
    const result = await command({ invocation, argv: ['config', '--format', 'json'] });

    if (!result.success) {
      return result;
    }

    if (!processSucceeded(result.data)) {
      report.childExitCode = result.data.exitCode;
      trace.output?.(result.data.stderr);

      return fail('compose_failed');
    }

    try {
      const parsed = ComposeSchema.safeParse(JSON.parse(result.data.stdout));

      return parsed.success ? succeed(parsed.data) : fail('compose_output_invalid');
    } catch {
      return fail('compose_output_invalid');
    }
  }

  async function prepare({
    project,
    workspace,
    reservations,
    overlay = true,
  }: {
    project: Project;
    workspace: Workspace;
    reservations: Reservation[];
    overlay?: boolean;
  }): Promise<OperationResult<ComposeInvocation>> {
    const { manifest } = project;
    const definitionDirectory = dirname(project.manifestPath);
    const prefix = ['compose'];

    for (const file of manifest.compose.files) {
      prefix.push('-f', resolve(definitionDirectory, file));
    }

    for (const file of manifest.compose.environmentFiles) {
      prefix.push('--env-file', resolve(definitionDirectory, file));
    }

    prefix.push('--project-directory', project.root, '--project-name', workspace.composeProject);

    for (const profile of workspace.profiles) {
      prefix.push('--profile', profile);
    }

    const environment = {
      ...hostEnvironment(),
      ACE_PROJECT_ID: manifest.project.id,
      ACE_INSTALLATION_ID: workspace.installationId,
      ACE_WORKSPACE_ID: workspace.id,
      ACE_WORKSPACE: workspace.name,
      ACE_NAMESPACE: workspace.composeProject,
      ACE_WORKSPACE_ROOT: workspace.root,
    };

    const portEnvironment = Object.fromEntries(
      reservations.map((reservation) => [
        manifest.ports[reservation.key].variable,
        String(reservation.port),
      ]),
    );

    const invocation = {
      prefix,
      environment: { ...environment, ...portEnvironment },
      directory: project.root,
    };

    const normalized = await normalize(invocation);

    if (!normalized.success) {
      return normalized;
    }

    if (!overlay) {
      return succeed({ ...invocation, model: normalized.data });
    }

    const errors = await validateIsolation({
      project,
      workspace,
      model: normalized.data,
      reservations,
    });

    if (errors.length) {
      return fail(...errors);
    }

    const generated = generateOverlay({ project, workspace, reservations, model: normalized.data });
    const directory = join(stateDirectory, 'overlays');
    await Deno.mkdir(directory, { recursive: true, mode: 0o700 });
    const overlayPath = join(directory, `${workspace.id}.json`);
    await atomicWrite(overlayPath, generated);
    prefix.push('-f', overlayPath);
    const effective = await normalize(invocation);

    return effective.success ? succeed({ ...invocation, model: effective.data }) : effective;
  }

  return { prepare, command };
}

function generateOverlay({
  project,
  workspace,
  reservations,
  model,
}: {
  project: Project;
  workspace: Workspace;
  reservations: Reservation[];
  model: ComposeModel;
}): Record<string, unknown> {
  const ownership = labels(project.manifest.project.id, workspace);

  const services = Object.fromEntries(
    Object.entries(model.services).map(([name, service]) => {
      const environment = Object.fromEntries(
        project.manifest.environmentBindings
          .filter((binding) => binding.service === name)
          .map((binding) => [
            binding.variable,
            endpointURL(project.manifest, reservations, binding.endpoint),
          ]),
      );

      return [
        name,
        {
          labels: ownership,
          ...(service.build ? { build: { labels: ownership } } : {}),
          ...(Object.keys(environment).length ? { environment } : {}),
        },
      ];
    }),
  );

  const volumes = Object.fromEntries(
    Object.entries(model.volumes)
      .filter(([, volume]) => !volume.external)
      .map(([name]) => [name, { labels: ownership }]),
  );

  const networks = Object.fromEntries(
    Object.entries(model.networks)
      .filter(([, network]) => !network.external)
      .map(([name]) => [name, { labels: ownership }]),
  );

  return { services, volumes, networks };
}

export type Compose = ReturnType<typeof createCompose>;
