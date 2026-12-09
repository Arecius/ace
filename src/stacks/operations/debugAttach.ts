import { ListContainersByLabel } from '@/docker/operations/listContainersByLabel.ts';
import type { NoticeSink } from '@/core/notice.ts';
import { operation, reject } from '@/core/operation.ts';
import type { ComposeInvocation } from '@/docker/lib/compose.ts';
import type { DockerInspection } from '@/docker/lib/client.ts';
import type { Compose } from '@/stacks/compose.ts';
import {
  type Debugger,
  readyDebugger,
  runningNumbers,
  serviceRunning,
} from '@/stacks/lib/debuggers.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';

type DebugAttachInput = {
  compose: Compose;
  inspection: DockerInspection;
  context: DerivedContext;
  service: string;
  // Which container of a service that runs several, counted from 1; null for the first.
  index: number | null;
  notice?: NoticeSink;
};

type ValidatedAttach = { invocation: ComposeInvocation; found: Debugger };

/**
 * Debug.Attach: hands the terminal to the running container of a service, so a breakpoint prompt
 * in it (byebug, pry, pdb) can be answered. It ends when the person detaches, which leaves the
 * service running, or when the service ends. Compose's exit code says neither apart (a detach is
 * an error to it), so the stack is read again.
 *
 * @returns The service that was attached to, and whether it still runs.
 * @error `debug_service_unknown` (`service`): ace.yaml declares no debugger for the service.
 * @error `debug_terminal_undeclared` (`service`): its debugger declares no terminal.
 * @error `debug_variant_inactive` (`service`, `variant`, `running`): it needs a variant the stack
 *   does not run.
 * @error `debug_service_not_running` (`service`): no container runs it.
 * @error `debug_terminal_missing` (`service`): the Compose service lacks `tty` or `stdin_open`, so
 *   its container has no terminal to attach to.
 * @error `debug_index_unknown` (`service`, `index`): no running container of the service has
 *   that number.
 */
export const DebugAttach = operation({
  name: 'Debug.Attach',
  validate,
  process,
});

async function validate(input: DebugAttachInput): Promise<ValidatedAttach> {
  const { compose, inspection, context, service } = input;
  const declared = context.manifest.debug[service];

  if (declared && !declared.terminal) {
    return reject({ id: 'debug_terminal_undeclared', service });
  }

  const containers = await ListContainersByLabel.execute({
    inspection,
    label: 'com.docker.compose.project',
    value: context.composeProject,
  });

  const found = readyDebugger({ context, service, containers });

  if (input.index !== null && !runningNumbers(containers, service).includes(input.index)) {
    return reject({ id: 'debug_index_unknown', service, index: input.index });
  }

  const invocation = await compose.prepare({ context });
  const model = invocation.model.services[service];

  if (!model?.tty || !model.stdin_open) {
    return reject({ id: 'debug_terminal_missing', service });
  }

  return { invocation, found };
}

async function process(input: DebugAttachInput, loaded: ValidatedAttach) {
  const { compose, inspection, context, service, index, notice = () => {} } = input;
  const { invocation, found } = loaded;
  const { address } = found;

  notice({
    id: 'debug_attaching',
    service,
    address: address ? `${address.host}:${address.port}` : null,
  });

  await compose.command({
    invocation,
    argv: ['attach', ...(index === null ? [] : ['--index', String(index)]), service],
    output: 'inherit',
    stdin: 'inherit',
    // A debugging session has no deadline; it ends when the person detaches.
    timeoutMs: null,
  });

  const containers = await ListContainersByLabel.execute({
    inspection,
    label: 'com.docker.compose.project',
    value: context.composeProject,
  });

  return { service, running: serviceRunning(containers, service) };
}
