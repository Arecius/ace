import { join } from '@std/path';
import { z } from 'zod';
import { succeed } from '@/core/operation.ts';
import type { Compose } from '@/infrastructure/compose.ts';
import type { Docker, DockerInspection, Inspection } from '@/infrastructure/docker.ts';
import { processSucceeded, type ProcessRunner } from '@/infrastructure/process.ts';
import type { ProcessProbe, State } from '@/infrastructure/state.ts';
import { operation, type Trace } from '@/infrastructure/trace.ts';
import type { Project } from '@/projects/schemas.ts';
import { validateIsolation } from '@/diagnostics/isolation.ts';
import { generateOwnershipLabels, owns } from '@/stacks/ownership.ts';
import type { ComposeModel } from '@/stacks/plan.ts';
import type { Installation, Registry, Reservation, Workspace } from '@/workspaces/schemas.ts';

// Release metadata is P6 work; until then the source tree reports a development version.
export const aceVersion = '0.0.0-development';

// Matches the default lease in state.ts: a heartbeat older than this may belong to a dead owner.
const defaultStaleAfterMs = 30_000;

export type RecommendationStrategy = 'no_repair' | 'recover' | 'refresh' | 'manual_action';

export type Recommendation = {
  strategy: RecommendationStrategy;
  argv?: string[];
  message: string;
};

export type Finding = {
  id: string;
  subject: string;
  expected: string;
  observed: string;
  recommendation?: Recommendation;
};

type Versions = {
  ace: string;
  deno: string;
  docker: string | null;
  compose: string | null;
  git: string | null;
};

type ServiceState = { service: string; state: string };

type DoctorInput = {
  installation: Installation | null;
  project: Project | null;
  workspace: Workspace | null;
  // Error ids from context resolution; doctor still reports what it can without a project.
  resolution: string[];
  cwd?: string;
};

export type DoctorOutput = {
  versions: Versions;
  workspace: string | null;
  services: ServiceState[];
  findings: Finding[];
};

const LockOwnerSchema = z.object({
  host: z.string(),
  pid: z.number().int(),
  processStart: z.string().nullable(),
  operationId: z.string(),
  heartbeatAt: z.iso.datetime(),
});

const MarkerSchema = z.object({ installationId: z.string(), workspaceId: z.string() });

const PortBindingsSchema = z
  .object({
    HostConfig: z
      .object({
        PortBindings: z
          .record(z.string(), z.array(z.object({ HostPort: z.string() })).nullable())
          .nullable()
          .optional(),
      })
      .optional(),
  })
  .passthrough();

async function exists(path: string): Promise<boolean> {
  try {
    await Deno.lstat(path);

    return true;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) {
      return false;
    }

    throw error;
  }
}

function labelsOf(item: Inspection): Record<string, string> {
  return item.Config?.Labels ?? item.Labels ?? {};
}

function nameOf(item: Inspection): string {
  return (item.Name ?? item.Id ?? '').replace(/^\//, '');
}

function persistentVolumes(project: Project, model: ComposeModel): string[] {
  return Object.entries(model.volumes)
    .filter(
      ([key, volume]) =>
        !volume.external && (project.manifest.resources.volumes[key]?.persistent ?? true),
    )
    .map(([, volume]) => volume.name ?? '')
    .filter(Boolean);
}

function publishedPorts(containers: Inspection[]): Set<string> {
  const published = new Set<string>();

  for (const container of containers) {
    const parsed = PortBindingsSchema.safeParse(container);
    const bindings = parsed.success ? parsed.data.HostConfig?.PortBindings : null;

    for (const [target, ports] of Object.entries(bindings ?? {})) {
      const protocol = target.endsWith('/udp') ? 'udp' : 'tcp';

      for (const port of ports ?? []) {
        published.add(`${port.HostPort}/${protocol}`);
      }
    }
  }

  return published;
}

function firstLine(text: string): string | null {
  return text.trim().split('\n')[0]?.trim() || null;
}

// Stable recommendation map: every known finding id maps to a deterministic strategy.
const recommendationMap: Record<string, Recommendation> = {
  lock_stale: {
    strategy: 'recover',
    argv: ['recover', '--workspace'],
    message: 'A stale lock blocks operations; recover the workspace to reclaim it.',
  },
  workspace_state: {
    strategy: 'recover',
    argv: ['recover', '--workspace'],
    message: 'The workspace is in a non-ready state; recover it to inspect and repair.',
  },
  operation_interrupted: {
    strategy: 'recover',
    argv: ['recover', '--workspace'],
    message: 'An interrupted operation leaves the workspace inconsistent; recover it.',
  },
  marker_missing: {
    strategy: 'manual_action',
    message: 'The workspace marker is missing; verify the workspace root and recreate if needed.',
  },
  marker_mismatch: {
    strategy: 'manual_action',
    message: 'The workspace marker points to a different workspace; verify and reallocate.',
  },
  worktree_missing: {
    strategy: 'manual_action',
    message: 'A declared worktree checkout is absent; verify the repository and re-checkout.',
  },
  resource_missing: {
    strategy: 'manual_action',
    message: 'A declared resource is absent; verify its existence and ownership.',
  },
  definition_missing: {
    strategy: 'manual_action',
    message: 'A referenced definition file is missing; verify the project manifest.',
  },
  definition_changed: {
    strategy: 'refresh',
    argv: ['workspace', 'refresh'],
    message: 'The definition changed since provisioning; refresh the workspace to apply.',
  },
  port_reservation_missing: {
    strategy: 'refresh',
    argv: ['workspace', 'refresh'],
    message: 'A port is not reserved; refresh the workspace to allocate one.',
  },
  port_reservation_orphaned: {
    strategy: 'refresh',
    argv: ['workspace', 'refresh'],
    message: 'A port reservation is orphaned; refresh the workspace to clean it up.',
  },
  compose_invalid: {
    strategy: 'manual_action',
    message: 'The Compose definition is invalid; fix the compose file and retry.',
  },
  isolation_invalid: {
    strategy: 'manual_action',
    message: 'The workspace violates isolation rules; fix the definition and retry.',
  },
  resource_foreign: {
    strategy: 'manual_action',
    message: 'A Docker object is not owned by this workspace; remove or rename it.',
  },
  volume_missing: {
    strategy: 'no_repair',
    message: 'A persistent volume is missing; Ace will not recreate it empty.',
  },
  port_in_use: {
    strategy: 'refresh',
    argv: ['workspace', 'refresh', '--reallocate-ports'],
    message: 'The allocated port is in use; refresh with reallocation to resolve.',
  },
  docker_unavailable: {
    strategy: 'manual_action',
    message: 'Docker is not available; install or start the Docker daemon.',
  },
  compose_unavailable: {
    strategy: 'manual_action',
    message: 'Docker Compose is not available; install Docker Compose.',
  },
  git_unavailable: {
    strategy: 'manual_action',
    message: 'Git is not available; install Git.',
  },
  project_unresolved: {
    strategy: 'manual_action',
    message: 'No registered project resolves this directory; register a manifest.',
  },
  state_invalid: {
    strategy: 'manual_action',
    message: 'The state registry is invalid; preserve it for inspection.',
  },
};

function recommendationFor(id: string): Recommendation | undefined {
  return recommendationMap[id];
}

/**
 * Read-only diagnosis (design 8.7): it issues only version, config, ps, ls and inspect
 * commands, never takes a lock, never writes state and never starts or recreates anything.
 */
export function createDoctor({
  state,
  compose,
  docker,
  inspection,
  runner,
  trace,
  signal,
  available,
  processProbe,
  staleAfterMs = defaultStaleAfterMs,
}: {
  state: State;
  compose: Compose;
  docker: Docker;
  inspection: DockerInspection;
  runner: ProcessRunner;
  trace: Trace;
  signal: AbortSignal;
  available: (port: number, protocol: 'tcp' | 'udp') => Promise<boolean>;
  processProbe: ProcessProbe;
  staleAfterMs?: number;
}) {
  const { report } = trace;

  async function dockerVersion(argv: string[]): Promise<string | null> {
    const result = await docker.command(argv);

    return result.success && processSucceeded(result.data) ? firstLine(result.data.stdout) : null;
  }

  async function gitVersion(): Promise<string | null> {
    const result = await runner.run({
      executable: 'git',
      argv: ['--version'],
      cwd: state.directory || '/',
      env: {},
      stdin: 'closed',
      output: 'capture',
      timeoutMs: 30000,
      signal,
    });

    if (!result.success || !processSucceeded(result.data)) {
      return null;
    }

    return firstLine(result.data.stdout)?.replace(/^git version\s+/, '') ?? null;
  }

  async function versions(): Promise<Versions> {
    return {
      ace: aceVersion,
      deno: Deno.version.deno,
      docker: await dockerVersion(['version', '--format', '{{.Server.Version}}']),
      compose: await dockerVersion(['compose', 'version', '--short']),
      git: await gitVersion(),
    };
  }

  async function staleLocks(): Promise<Finding[]> {
    const directory = join(state.directory, 'locks');
    const findings: Finding[] = [];
    const entries: string[] = [];

    try {
      for await (const entry of Deno.readDir(directory)) {
        // Staging and reclaim guards are transient siblings, not locks.
        if (entry.isDirectory && !entry.name.includes('~')) {
          entries.push(entry.name);
        }
      }
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) {
        return [];
      }

      throw error;
    }

    for (const key of entries.sort()) {
      const path = join(directory, key);
      let owner: z.infer<typeof LockOwnerSchema> | null = null;

      try {
        const parsed = LockOwnerSchema.safeParse(
          JSON.parse(await Deno.readTextFile(join(path, 'owner.json'))),
        );

        owner = parsed.success ? parsed.data : null;
      } catch {
        owner = null;
      }

      if (!owner) {
        const { mtime } = await Deno.stat(path);

        if (mtime && Date.now() - mtime.getTime() >= staleAfterMs) {
          findings.push({
            id: 'lock_stale',
            subject: key,
            expected: 'live owner',
            observed: 'owner record missing',
            recommendation: recommendationFor('lock_stale'),
          });
        }
      } else if (Date.now() - Date.parse(owner.heartbeatAt) >= staleAfterMs) {
        const local = owner.host === Deno.hostname();
        // Same as state.ts: a local owner is stale only with proof its process is gone.
        const dead = !local || (await processProbe(owner.pid, owner.processStart)) === 'absent';

        if (dead) {
          findings.push({
            id: 'lock_stale',
            subject: key,
            expected: 'live owner',
            observed: `pid ${owner.pid} on ${owner.host} absent (operation ${owner.operationId})`,
            recommendation: recommendationFor('lock_stale'),
          });
        }
      }
    }

    return findings;
  }

  function registryFindings(workspace: Workspace): Finding[] {
    const findings: Finding[] = [];

    if (workspace.state !== 'ready') {
      findings.push({
        id: 'workspace_state',
        subject: workspace.name,
        expected: 'ready',
        observed: workspace.state,
        recommendation: recommendationFor('workspace_state'),
      });
    }

    if (workspace.activeOperationId) {
      findings.push({
        id: 'operation_interrupted',
        subject: workspace.name,
        expected: 'none',
        observed: workspace.activeOperationId,
        recommendation: recommendationFor('operation_interrupted'),
      });
    }

    return findings;
  }

  async function sourceFindings(
    installation: Installation,
    workspace: Workspace,
  ): Promise<Finding[]> {
    const findings: Finding[] = [];

    // The primary checkout carries no marker; every other workspace root must.
    if (workspace.root !== installation.primaryRoot) {
      const markerPath = join(workspace.root, '.ace', 'workspace.json');
      const expected = `${workspace.installationId}/${workspace.id}`;
      let text: string | null = null;

      try {
        text = await Deno.readTextFile(markerPath);
      } catch (error) {
        if (!(error instanceof Deno.errors.NotFound)) {
          throw error;
        }
      }

      if (text === null) {
        findings.push({
          id: 'marker_missing',
          subject: markerPath,
          expected,
          observed: 'absent',
          recommendation: recommendationFor('marker_missing'),
        });
      } else {
        let observed = 'invalid';

        try {
          const marker = MarkerSchema.safeParse(JSON.parse(text));
          observed = marker.success
            ? `${marker.data.installationId}/${marker.data.workspaceId}`
            : 'invalid';
        } catch {
          observed = 'invalid';
        }

        if (observed !== expected) {
          findings.push({
            id: 'marker_mismatch',
            subject: markerPath,
            expected,
            observed,
            recommendation: recommendationFor('marker_mismatch'),
          });
        }
      }
    }

    for (const [key, repository] of Object.entries(workspace.repositories)) {
      if (!(await exists(repository.workspacePath))) {
        findings.push({
          id: 'worktree_missing',
          subject: key,
          expected: repository.workspacePath,
          observed: 'absent',
          recommendation: recommendationFor('worktree_missing'),
        });
      }
    }

    for (const resource of workspace.resources) {
      const onDisk = resource.kind === 'worktree' || resource.kind === 'file';

      if (onDisk && resource.state === 'present' && !(await exists(resource.id))) {
        findings.push({
          id: 'resource_missing',
          subject: `${resource.kind}:${resource.id}`,
          expected: 'present',
          observed: 'absent',
          recommendation: recommendationFor('resource_missing'),
        });
      }
    }

    return findings;
  }

  function definitionFindings(project: Project, workspace: Workspace): Finding[] {
    const findings: Finding[] = (project.unresolvedDefinitions ?? []).map((path) => ({
      id: 'definition_missing',
      subject: path,
      expected: 'present',
      observed: 'absent',
      recommendation: recommendationFor('definition_missing'),
    }));

    if (workspace.definitionHash !== project.hash) {
      findings.push({
        id: 'definition_changed',
        subject: project.manifestPath,
        expected: workspace.definitionHash,
        observed: project.hash,
        recommendation: recommendationFor('definition_changed'),
      });
    }

    return findings;
  }

  function reservationFindings(
    project: Project,
    reservations: Reservation[],
  ): { findings: Finding[]; declared: Reservation[] } {
    const findings: Finding[] = [];
    const { ports } = project.manifest;

    for (const key of Object.keys(ports).sort()) {
      if (!reservations.some((reservation) => reservation.key === key)) {
        findings.push({
          id: 'port_reservation_missing',
          subject: key,
          expected: 'reserved',
          observed: 'none',
          recommendation: recommendationFor('port_reservation_missing'),
        });
      }
    }

    for (const reservation of reservations) {
      if (!ports[reservation.key]) {
        findings.push({
          id: 'port_reservation_orphaned',
          subject: reservation.key,
          expected: 'declared',
          observed: `${reservation.host}:${reservation.port}/${reservation.protocol}`,
          recommendation: recommendationFor('port_reservation_orphaned'),
        });
      }
    }

    return {
      findings,
      declared: reservations.filter((reservation) => ports[reservation.key]),
    };
  }

  async function dockerFindings(
    project: Project,
    workspace: Workspace,
    reservations: Reservation[],
  ): Promise<{ findings: Finding[]; services: ServiceState[] }> {
    const findings: Finding[] = [];
    const subject = workspace.composeProject;

    // No overlay: generating it would write state; the isolation checks run in memory instead.
    const prepared = await compose.prepare({ project, workspace, reservations, overlay: false });

    if (!prepared.success) {
      findings.push({
        id: 'compose_invalid',
        subject,
        expected: 'valid',
        observed: prepared.errors.join(','),
        recommendation: recommendationFor('compose_invalid'),
      });

      return { findings, services: [] };
    }

    const { model } = prepared.data;
    const isolation = await validateIsolation({ project, workspace, model, reservations });

    if (isolation.length) {
      findings.push({
        id: 'isolation_invalid',
        subject,
        expected: 'none',
        observed: isolation.join(','),
        recommendation: recommendationFor('isolation_invalid'),
      });
    }

    const ownership = generateOwnershipLabels(
      workspace.installationId,
      workspace.id,
      project.manifest.project.id,
    );

    const label = `com.docker.compose.project=${workspace.composeProject}`;

    const observed: Record<'container' | 'volume' | 'network', Inspection[]> = {
      container: [],
      volume: [],
      network: [],
    };

    for (const kind of ['container', 'volume', 'network'] as const) {
      const listed = await inspection.listByLabel(kind, label);

      if (!listed.success) {
        findings.push({
          id: 'docker_inspect_failed',
          subject: `${kind}:${label}`,
          expected: 'listed',
          observed: listed.errors.join(','),
          recommendation: recommendationFor('docker_inspect_failed'),
        });
      } else {
        observed[kind] = listed.data;
      }
    }

    for (const kind of ['container', 'volume', 'network'] as const) {
      for (const item of observed[kind]) {
        if (!owns(labelsOf(item), ownership)) {
          findings.push({
            id: 'resource_foreign',
            subject: `${kind}:${nameOf(item)}`,
            expected: `dev.ace.workspace=${workspace.id}`,
            observed: `dev.ace.workspace=${labelsOf(item)['dev.ace.workspace'] ?? 'none'}`,
            recommendation: recommendationFor('resource_foreign'),
          });
        }
      }
    }

    // A missing persistent volume is reported, never replaced with an empty one.
    const volumeNames = new Set(observed.volume.map(nameOf));

    for (const name of persistentVolumes(project, model)) {
      if (!volumeNames.has(name)) {
        findings.push({
          id: 'volume_missing',
          subject: name,
          expected: 'present',
          observed: 'absent',
          recommendation: recommendationFor('volume_missing'),
        });
      }
    }

    const owned = observed.container.filter((item) => owns(labelsOf(item), ownership));

    const serviceOf = (item: Inspection) => labelsOf(item)['com.docker.compose.service'];

    const services = workspace.selectedServices.map((service) => ({
      service,
      state: owned.find((item) => serviceOf(item) === service)?.State?.Status ?? 'absent',
    }));

    const published = publishedPorts(owned.filter((item) => item.State?.Status === 'running'));

    for (const reservation of reservations) {
      const tuple = `${reservation.host}:${reservation.port}/${reservation.protocol}`;

      if (
        !published.has(`${reservation.port}/${reservation.protocol}`) &&
        !(await available(reservation.port, reservation.protocol))
      ) {
        findings.push({
          id: 'port_in_use',
          subject: reservation.key,
          expected: `${tuple} free or published by ${workspace.composeProject}`,
          observed: `${tuple} bound by another listener`,
          recommendation: recommendationFor('port_in_use'),
        });
      }
    }

    return { findings, services };
  }

  async function diagnoseWorkspace(
    installation: Installation,
    project: Project,
    workspace: Workspace,
    registry: Registry,
    dockerReady: boolean,
  ): Promise<{ findings: Finding[]; services: ServiceState[] }> {
    const reservations = registry.reservations.filter(
      (reservation) => reservation.workspaceId === workspace.id,
    );

    const ports = reservationFindings(project, reservations);

    const findings = [
      ...registryFindings(workspace),
      ...(await sourceFindings(installation, workspace)),
      ...definitionFindings(project, workspace),
      ...ports.findings,
    ];

    if (!dockerReady) {
      return { findings, services: [] };
    }

    const observed = await dockerFindings(project, workspace, ports.declared);

    return { findings: [...findings, ...observed.findings], services: observed.services };
  }

  return operation<DoctorInput, DoctorOutput>('Diagnostics.Doctor', trace, async (input) => {
    const found = await versions();
    const findings: Finding[] = [];
    let services: ServiceState[] = [];

    for (const tool of ['docker', 'compose', 'git'] as const) {
      if (found[tool] === null) {
        findings.push({
          id: `${tool}_unavailable`,
          subject: tool,
          expected: 'available',
          observed: 'unavailable',
          recommendation: recommendationFor(`${tool}_unavailable`),
        });
      }
    }

    for (const error of input.resolution) {
      findings.push({
        id: 'project_unresolved',
        subject: input.cwd ?? '',
        expected: 'registered project',
        observed: error,
        recommendation: recommendationFor('project_unresolved'),
      });
    }

    const registry = await state.read();

    if (!registry.success) {
      findings.push({
        id: 'state_invalid',
        subject: join(state.directory, 'registry.json'),
        expected: 'valid',
        observed: registry.errors.join(','),
        recommendation: recommendationFor('state_invalid'),
      });
    }

    findings.push(...(await staleLocks()));

    const { installation, project, workspace } = input;

    if (registry.success && installation && project && workspace) {
      const diagnosed = await diagnoseWorkspace(
        installation,
        project,
        workspace,
        registry.data,
        found.docker !== null && found.compose !== null,
      );

      findings.push(...diagnosed.findings);
      services = diagnosed.services;
    }

    findings.sort((a, b) => a.id.localeCompare(b.id) || a.subject.localeCompare(b.subject));
    report.findings = findings.length;

    return succeed({
      versions: found,
      workspace: workspace?.name ?? null,
      services,
      findings,
    });
  });
}
