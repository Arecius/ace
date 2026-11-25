import { z } from 'zod';
import { fail, succeed } from '@/core/operation.ts';
import type { DockerInspection, Inspection } from '@/infrastructure/docker.ts';
import { operation, type Trace } from '@/infrastructure/trace.ts';
import type { Manifest } from '@/projects/schemas.ts';

type ResolvePortsInput = {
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

function validate({ ports, composeProject }: ResolvePortsInput): string[] {
  const errors: string[] = [];

  if (!/^[a-z0-9][a-z0-9_-]*$/.test(composeProject)) {
    errors.push('stack_project_invalid');
  }

  if (Object.keys(ports).length === 0) {
    errors.push('ports_required');
  }

  return errors;
}

// Whether a host port is free; tests inject one so port choice does not depend on the machine.
export type Probe = (port: number, protocol: Protocol) => Promise<boolean>;

export function createResolvePorts({
  inspection,
  probe = probeFreeOnAllInterfaces,
  trace,
}: {
  inspection: DockerInspection;
  probe?: Probe;
  trace: Trace;
}) {
  return operation<ResolvePortsInput, ResolvePortsOutput>(
    'Stacks.ResolvePorts',
    trace,
    async (input) => {
      const errors = validate(input);

      if (errors.length) {
        return fail(...errors);
      }

      const { ports, composeProject } = input;

      const listed = input.containers
        ? { success: true as const, data: input.containers }
        : await inspection.listByLabel('container', `com.docker.compose.project=${composeProject}`);

      if (!listed.success) {
        return listed;
      }

      // `<service>:<target>/<protocol>` -> host ports published by existing containers, best first:
      // running before stopped, then the lowest host port.
      const candidates = new Map<string, { running: boolean; hostPort: number }[]>();

      for (const container of listed.data) {
        const service = container.Config?.Labels?.['com.docker.compose.service'];
        const config = HostConfigSchema.safeParse(container.HostConfig);
        const running = container.State?.Status === 'running';

        if (service && config.success) {
          for (const [target, bindings] of Object.entries(config.data.PortBindings ?? {})) {
            for (const binding of bindings ?? []) {
              const hostPort = Number(binding.HostPort);

              if (Number.isInteger(hostPort) && hostPort > 0 && hostPort <= lastPort) {
                const id = `${service}:${target}`;

                candidates.set(id, [...(candidates.get(id) ?? []), { running, hostPort }]);
              }
            }
          }
        }
      }

      const keys = Object.keys(ports).sort();
      const assigned = new Map<string, number>();

      // Reused ports are claimed first so no other key can be handed one of them. A running
      // container holds its port for certain; a stopped one only remembers it, and the port may
      // have been taken since, so it is reused only when the probe says it is free.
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

      for (const key of keys.filter((entry) => !assigned.has(entry))) {
        const { preferred, protocol } = ports[key];
        const taken = new Set(assigned.values());
        let chosen: number | null = null;

        for (
          let candidate = preferred ?? firstDynamicPort;
          chosen === null && candidate <= lastPort;
          candidate += 1
        ) {
          if (!taken.has(candidate) && (await probe(candidate, protocol))) {
            chosen = candidate;
          }
        }

        if (chosen === null) {
          return fail('port_conflict');
        }

        assigned.set(key, chosen);
      }

      return succeed({
        ports: keys.map((key) => ({ key, port: assigned.get(key) as number })),
        environment: Object.fromEntries(
          keys.flatMap((key) => {
            const { variable } = ports[key];

            return variable ? [[variable, String(assigned.get(key))]] : [];
          }),
        ),
      });
    },
  );
}
