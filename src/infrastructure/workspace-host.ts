import { z } from 'zod';
import { fail, failWithDetails, succeed, type OperationResult } from '@/core/operation.ts';
import type { WorkspaceHost } from '@/workspaces/contracts.ts';
import type { Docker } from './docker.ts';
import { hostEnvironment, processSucceeded } from './process.ts';

const ContextSchema = z
  .array(
    z.object({
      Endpoints: z.object({ docker: z.object({ Host: z.string() }) }),
    }),
  )
  .length(1);

const PortBindingsSchema = z
  .record(z.string(), z.array(z.object({ HostPort: z.string() })).nullable())
  .nullable();

export function createHostInspector(docker: Docker, environment = hostEnvironment()) {
  return async function inspectHost(): Promise<OperationResult<WorkspaceHost>> {
    let endpoint = environment.DOCKER_CONTEXT ? undefined : environment.DOCKER_HOST;

    if (!endpoint) {
      const context = await docker.command(['context', 'inspect']);

      if (!context.success) {
        return context;
      }

      if (!processSucceeded(context.data)) {
        return failWithDetails('docker_context_invalid', {
          stderr: context.data.stderr,
          exitCode: context.data.exitCode,
        });
      }

      try {
        endpoint = ContextSchema.parse(JSON.parse(context.data.stdout))[0].Endpoints.docker.Host;
      } catch {
        return fail('docker_output_invalid');
      }
    }

    const daemon = await docker.daemon();

    if (!daemon.success) {
      return daemon;
    }

    const listed = await docker.command(['ps', '--all', '--quiet', '--no-trunc']);

    if (!listed.success) {
      return listed;
    }

    if (!processSucceeded(listed.data)) {
      return failWithDetails('docker_inspect_failed', {
        stderr: listed.data.stderr,
        exitCode: listed.data.exitCode,
      });
    }

    const ids = listed.data.stdout.split(/\s+/).filter(Boolean);
    const bindings: WorkspaceHost['bindings'] = [];

    if (ids.length) {
      if (ids.some((id) => !/^[a-f0-9]{12,64}$/.test(id))) {
        return fail('docker_output_invalid');
      }

      const inspected = await docker.command([
        'container',
        'inspect',
        '--format',
        '{{json .HostConfig.PortBindings}}',
        ...ids,
      ]);

      if (!inspected.success) {
        return inspected;
      }

      if (!processSucceeded(inspected.data)) {
        return failWithDetails('docker_inspect_failed', {
          stderr: inspected.data.stderr,
          exitCode: inspected.data.exitCode,
        });
      }

      try {
        const records = inspected.data.stdout.trim().split('\n');

        if (records.length !== ids.length) {
          return fail('docker_output_invalid');
        }

        const containers = records.map((record) => PortBindingsSchema.parse(JSON.parse(record)));

        for (const container of containers) {
          for (const [target, ports] of Object.entries(container ?? {})) {
            const protocol = target.endsWith('/udp') ? 'udp' : 'tcp';

            for (const port of ports ?? []) {
              const published = Number(port.HostPort);

              if (Number.isInteger(published) && published > 0 && published <= 65535) {
                bindings.push({ port: published, protocol });
              }
            }
          }
        }
      } catch {
        return fail('docker_output_invalid');
      }
    }

    return succeed({ daemonId: daemon.data, local: endpoint.startsWith('unix://'), bindings });
  };
}
