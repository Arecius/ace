import { ListContainersByLabel } from '@/docker/operations/listContainersByLabel.ts';
import { z } from 'zod';
import { operation, reject } from '@/core/operation.ts';
import type { DockerInspection, Inspection } from '@/docker/lib/client.ts';
import type { Manifest } from '@/projects/schemas.ts';

type ResolvePortsInput = {
  inspection: DockerInspection;
  // Whether a host port is free; defaults to a probe of the machine.
  probe?: Probe;
  ports: Manifest['ports'];
  composeProject: string;
  // The stack's containers when the caller has listed them already.
  containers?: Inspection[];
};

type ResolvePortsOutput = {
  ports: { key: string; port: number }[];
  environment: Record<string, string>;
};

type Protocol = 'tcp' | 'udp';

// Whether a host port is free; tests inject one so port choice does not depend on the machine.
export type Probe = (port: number, protocol: Protocol) => Promise<boolean>;

type ValidatedPorts = { containers: Inspection[] };

type PortRequests = Manifest['ports'];

type HostBinding = { running: boolean; hostPort: number };

// `<service>:<target>/<protocol>` -> host ports published by existing containers, best first:
// running before stopped, then the lowest host port.
type PublishedBindings = Map<string, HostBinding[]>;

const firstDynamicPort = 20000;
const lastPort = 65535;

// Bindings requested for a container, whether it is running or stopped.
const HostConfigSchema = z.object({
  PortBindings: z
    .record(
      z.string(),
      z.array(z.object({ HostPort: z.string().nullable().optional() })).nullable(),
    )
    .nullable()
    .optional(),
});

const probeHosts = ['127.0.0.1', '0.0.0.0', '::'];

/**
 * Stacks.ResolvePorts: gives each declared port a host port. A port a container of the stack
 * already publishes is kept; the others take the preferred port, or the first free one after it.
 *
 * @returns The host port of each key, and the variables that carry them.
 * @error `stack_project_invalid`: the Compose project name is not one Compose accepts.
 * @error `ports_required`: no port was declared.
 * @error `port_conflict`: no free host port is left for a key.
 */
export const ResolvePorts = operation({
  name: 'Stacks.ResolvePorts',
  validate,
  process,
});

async function validate(input: ResolvePortsInput): Promise<ValidatedPorts> {
  const { inspection, ports, composeProject, containers } = input;
  const errors: string[] = [];

  if (!/^[a-z0-9][a-z0-9_-]*$/.test(composeProject)) {
    errors.push('stack_project_invalid');
  }

  if (Object.keys(ports).length === 0) {
    errors.push('ports_required');
  }

  if (errors.length) {
    return reject(...errors);
  }

  return {
    containers:
      containers ??
      (await ListContainersByLabel.execute({
        inspection,
        label: 'com.docker.compose.project',
        value: composeProject,
      })),
  };
}

async function process(
  input: ResolvePortsInput,
  loaded: ValidatedPorts,
): Promise<ResolvePortsOutput> {
  const { probe = probeFreeOnAllInterfaces, ports } = input;
  const { containers } = loaded;
  const keys = Object.keys(ports).sort();
  const reused = await reusePublishedPorts(ports, keys, publishedBindings(containers), probe);
  const assigned = await assignFreePorts(ports, keys, reused, probe);

  return {
    ports: keys.map((key) => ({ key, port: assigned.get(key) as number })),
    environment: portVariables(ports, keys, assigned),
  };
}

function publishedBindings(containers: Inspection[]): PublishedBindings {
  const candidates: PublishedBindings = new Map();

  for (const container of containers) {
    for (const { id, running, hostPort } of bindingsOf(container)) {
      candidates.set(id, [...(candidates.get(id) ?? []), { running, hostPort }]);
    }
  }

  return candidates;
}

function bindingsOf(container: Inspection): (HostBinding & { id: string })[] {
  const service = container.Config?.Labels?.['com.docker.compose.service'];
  const config = HostConfigSchema.safeParse(container.HostConfig);
  const running = container.State?.Status === 'running';
  const found: (HostBinding & { id: string })[] = [];

  if (!service || !config.success) {
    return found;
  }

  for (const [target, bindings] of Object.entries(config.data.PortBindings ?? {})) {
    for (const binding of bindings ?? []) {
      const hostPort = Number(binding.HostPort);

      if (Number.isInteger(hostPort) && hostPort > 0 && hostPort <= lastPort) {
        found.push({ id: `${service}:${target}`, running, hostPort });
      }
    }
  }

  return found;
}

// Reused ports are claimed first so no other key can be handed one of them. A running
// container holds its port for certain; a stopped one only remembers it, and the port may
// have been taken since, so it is reused only when the probe says it is free.
async function reusePublishedPorts(
  ports: PortRequests,
  keys: string[],
  candidates: PublishedBindings,
  probe: Probe,
): Promise<Map<string, number>> {
  const assigned = new Map<string, number>();

  for (const key of keys) {
    const { service, target, protocol } = ports[key];
    const taken = new Set(assigned.values());

    const ordered = (candidates.get(`${service}:${target}/${protocol}`) ?? [])
      .filter(({ hostPort }) => !taken.has(hostPort))
      .sort((a, b) => Number(b.running) - Number(a.running) || a.hostPort - b.hostPort);

    for (const { running, hostPort } of ordered) {
      if (!assigned.has(key) && (running || (await probe(hostPort, protocol)))) {
        assigned.set(key, hostPort);
      }
    }
  }

  return assigned;
}

// Gives every key that reused nothing the preferred port or the first free one after it.
async function assignFreePorts(
  ports: PortRequests,
  keys: string[],
  reused: Map<string, number>,
  probe: Probe,
): Promise<Map<string, number>> {
  const assigned = new Map(reused);

  for (const key of keys.filter((entry) => !assigned.has(entry))) {
    const { preferred, protocol } = ports[key];
    const chosen = await firstFreePort(preferred ?? firstDynamicPort, protocol, assigned, probe);

    if (chosen === null) {
      return reject('port_conflict');
    }

    assigned.set(key, chosen);
  }

  return assigned;
}

async function firstFreePort(
  start: number,
  protocol: Protocol,
  assigned: Map<string, number>,
  probe: Probe,
): Promise<number | null> {
  const taken = new Set(assigned.values());

  for (let candidate = start; candidate <= lastPort; candidate += 1) {
    if (!taken.has(candidate) && (await probe(candidate, protocol))) {
      return candidate;
    }
  }

  return null;
}

function portVariables(
  ports: PortRequests,
  keys: string[],
  assigned: Map<string, number>,
): Record<string, string> {
  const variables: [string, string][] = [];

  for (const key of keys) {
    const { variable } = ports[key];

    if (variable) {
      variables.push([variable, String(assigned.get(key))]);
    }
  }

  return Object.fromEntries(variables);
}

// A port is free only if nothing holds it on loopback, on every IPv4 interface or, where the host
// has IPv6, on every IPv6 interface: another project may publish on 0.0.0.0 or ::.
export function probeFreeOnAllInterfaces(port: number, protocol: Protocol): Promise<boolean> {
  for (const hostname of probeHosts) {
    try {
      const socket =
        protocol === 'tcp'
          ? Deno.listen({ hostname, port })
          : Deno.listenDatagram({ hostname, port, transport: 'udp' });

      socket.close();
    } catch (error) {
      if (error instanceof Deno.errors.AddrInUse) {
        return Promise.resolve(false);
      }

      // No IPv6 on this host: nothing can be published there. Missing permission is still an error.
      if (
        hostname !== '::' ||
        error instanceof Deno.errors.NotCapable ||
        error instanceof Deno.errors.PermissionDenied
      ) {
        throw error;
      }
    }
  }

  return Promise.resolve(true);
}
