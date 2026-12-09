import { reject } from '@/core/operation.ts';
import type { Inspection } from '@/infrastructure/docker.ts';
import { acceptsConnection } from '@/infrastructure/tcpPorts.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';
import { describeVariant, noVariant } from '@/stacks/lib/variants.ts';

export const debugHost = '127.0.0.1';

const reachTimeoutMs = 1000;

// Whether something accepts a connection on a debug port of this machine, within a second.
export function reachesDebugPort(port: number): Promise<boolean> {
  return acceptsConnection(debugHost, port, reachTimeoutMs);
}

// Whether `ace debug` attaches to the terminal of the service's container: only for a named service
// whose container has one, and only with somebody at a terminal; otherwise it says how to debug.
export function attachesTerminal(
  context: Pick<DerivedContext, 'manifest'>,
  service: string | null,
  atTerminal: boolean,
): boolean {
  return service !== null && context.manifest.debug[service]?.terminal === true && atTerminal;
}

// How one service is debugged in this workspace, and whether it can be now.
export type Debugger = {
  service: string;
  running: boolean;
  // Its container has a terminal a breakpoint prompt reads from.
  terminal: boolean;
  // Where an editor's debugger connects; null when the service declares no port.
  address: { host: string; port: number } | null;
  // Whether something answers at the address; null when there is none or it was not tried.
  listening: boolean | null;
  // The variant that starts the service in its debug mode, and whether the stack runs it.
  variant: string | null;
  variantActive: boolean | null;
};

type Described = { context: DerivedContext; service: string; containers: Inspection[] };

// The numbers Compose gives the running containers of the service (1 for a service that runs
// one); task containers (Compose one-offs) do not count.
export function runningNumbers(containers: Inspection[], service: string): number[] {
  return containers.flatMap((container) => {
    const labels = container.Config?.Labels ?? {};

    const runs =
      labels['com.docker.compose.service'] === service &&
      labels['com.docker.compose.oneoff'] !== 'True' &&
      container.State?.Status === 'running';

    return runs ? [Number(labels['com.docker.compose.container-number'] ?? 1)] : [];
  });
}

export function serviceRunning(containers: Inspection[], service: string): boolean {
  return runningNumbers(containers, service).length > 0;
}

// The debugger ace.yaml declares for the service, as the workspace has it now.
export function describeDebugger({ context, service, containers }: Described): Debugger {
  const { terminal, port, variant = null } = context.manifest.debug[service];
  const hostPort = context.ports.find(({ key }) => key === port)?.port;

  return {
    service,
    running: serviceRunning(containers, service),
    terminal,
    address: hostPort === undefined ? null : { host: debugHost, port: hostPort },
    listening: null,
    variant,
    variantActive: variant === null ? null : context.runningVariant?.name === variant,
  };
}

// The debugger of a service somebody wants to debug now. Rejects with `debug_service_unknown`
// (`service`) when ace.yaml declares none for it, `debug_variant_inactive` (`service`, `variant`,
// `running`) when the stack does not run the variant it needs, and `debug_service_not_running`
// (`service`) when no container runs it.
export function readyDebugger(described: Described): Debugger {
  const { context, service } = described;

  if (!Object.hasOwn(context.manifest.debug, service)) {
    return reject({ id: 'debug_service_unknown', service });
  }

  const found = describeDebugger(described);

  if (found.variant !== null && !found.variantActive) {
    return reject({
      id: 'debug_variant_inactive',
      service,
      variant: found.variant,
      running: describeVariant(context.runningVariant ?? noVariant, { values: false }),
    });
  }

  return found.running ? found : reject({ id: 'debug_service_not_running', service });
}
