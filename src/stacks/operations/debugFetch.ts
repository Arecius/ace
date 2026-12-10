import { ListContainersByLabel } from '@/docker/operations/listContainersByLabel.ts';
import { operation } from '@/core/operation.ts';
import type { DockerInspection } from '@/docker/docker.ts';
import {
  type Debugger,
  describeDebugger,
  reachesDebugPort,
  readyDebugger,
} from '@/stacks/lib/debuggers.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';

// Whether something accepts a connection on a port of this machine.
export type Reaches = (port: number) => Promise<boolean>;

type DebugFetchInput = {
  inspection: DockerInspection;
  context: DerivedContext;
  // The service to debug now, or null for every debugger ace.yaml declares.
  service: string | null;
  reaches?: Reaches;
};

export type DebugFetchOutput = { debuggers: Debugger[] };

/**
 * Debug.Fetch: how the services of the workspace are debugged, as ace.yaml declares it and the
 * stack has it now. Naming a service asks for it to be ready to debug.
 *
 * @returns One debugger per declared service, in the order of ace.yaml, or the named one alone.
 *   `listening` says whether something answers at its address.
 * @error `debug_service_unknown` (`service`): ace.yaml declares no debugger for the named service.
 * @error `debug_variant_inactive` (`service`, `variant`, `running`): the named service needs a
 *   variant the stack does not run.
 * @error `debug_service_not_running` (`service`): no container runs the named service.
 */
export const DebugFetch = operation({
  name: 'Debug.Fetch',
  validate,
  process,
});

async function validate({ inspection, context, service }: DebugFetchInput): Promise<Debugger[]> {
  const containers = await ListContainersByLabel.execute({
    inspection,
    label: 'com.docker.compose.project',
    value: context.composeProject,
  });

  if (service !== null) {
    return [readyDebugger({ context, service, containers })];
  }

  return Object.keys(context.manifest.debug).map((declared) =>
    describeDebugger({ context, service: declared, containers }),
  );
}

async function process(
  { reaches = reachesDebugPort }: DebugFetchInput,
  found: Debugger[],
): Promise<DebugFetchOutput> {
  const debuggers = await Promise.all(
    found.map(async (entry) => ({
      ...entry,
      listening: entry.address && entry.running ? await reaches(entry.address.port) : null,
    })),
  );

  return { debuggers };
}
