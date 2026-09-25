import { fail, type OperationResult, succeed } from '@/core/operation.ts';
import type { Manifest } from '@/projects/schemas.ts';
import type { Reservation, Workspace } from './schemas.ts';

export function namespace(project: string, installation: string, name: string, id: string): string {
  const projectSlug = project.slice(0, 20);
  const workspaceSlug = name.replace(/[^a-z0-9-]/g, '-').slice(0, 20);
  const installationSuffix = installation.slice(0, 8);
  const workspaceSuffix = id.slice(0, 8);

  return `ace-${projectSlug}-${installationSuffix}-${workspaceSlug}-${workspaceSuffix}`;
}

export async function allocatePorts({
  manifest,
  workspaceId,
  reservations,
  daemonId,
  available,
}: {
  manifest: Manifest;
  workspaceId: string;
  reservations: Reservation[];
  daemonId: string;
  available: (port: number, transport: 'tcp' | 'udp') => Promise<boolean>;
}): Promise<OperationResult<Reservation[]>> {
  const result: Reservation[] = [];

  for (const key of Object.keys(manifest.ports).sort()) {
    const port = manifest.ports[key];

    const existing = reservations.find(
      (entry) => entry.workspaceId === workspaceId && entry.key === key,
    );

    if (existing) {
      result.push(existing);
    } else {
      const chosen = await findAvailablePort({
        preferred: port.preferred,
        protocol: port.protocol,
        reservations: [...reservations, ...result],
        available,
      });

      if (!chosen) {
        return fail('port_conflict');
      }

      result.push({
        daemonId,
        host: '127.0.0.1',
        port: chosen,
        protocol: port.protocol,
        workspaceId,
        key,
      });
    }
  }

  return succeed(result);
}

export function probePort(port: number, protocol: 'tcp' | 'udp'): Promise<boolean> {
  try {
    const socket =
      protocol === 'tcp'
        ? Deno.listen({
            hostname: '127.0.0.1',
            port,
          })
        : Deno.listenDatagram({
            hostname: '127.0.0.1',
            port,
            transport: 'udp',
          });

    socket.close();

    return Promise.resolve(true);
  } catch (error) {
    if (error instanceof Deno.errors.AddrInUse) {
      return Promise.resolve(false);
    }

    throw error;
  }
}

export function labels(projectId: string, workspace: Workspace): Record<string, string> {
  return {
    'dev.ace.managed': 'true',
    'dev.ace.project': projectId,
    'dev.ace.installation': workspace.installationId,
    'dev.ace.workspace': workspace.id,
  };
}

export function owns(actual: Record<string, string>, expected: Record<string, string>): boolean {
  return Object.entries(expected).every(([key, value]) => actual[key] === value);
}

export function endpointURL(
  manifest: Manifest,
  reservations: Reservation[],
  key: string,
): string | null {
  const endpoint = manifest.endpoints[key];
  const port = reservations.find((entry) => entry.key === endpoint?.port);

  return endpoint && port
    ? new URL(endpoint.path, `${endpoint.scheme}://${port.host}:${port.port}`).href
    : null;
}

async function findAvailablePort({
  preferred,
  protocol,
  reservations,
  available,
}: {
  preferred?: number;
  protocol: 'tcp' | 'udp';
  reservations: Reservation[];
  available: (port: number, transport: 'tcp' | 'udp') => Promise<boolean>;
}): Promise<number | null> {
  const candidates = [
    ...(preferred ? [preferred] : []),
    ...Array.from({ length: 20000 }, (_, index) => index + 20000),
  ];

  for (const candidate of candidates) {
    const reserved = reservations.some(
      (entry) => entry.port === candidate && entry.protocol === protocol,
    );

    if (!reserved && (await available(candidate, protocol))) {
      return candidate;
    }
  }

  return null;
}
