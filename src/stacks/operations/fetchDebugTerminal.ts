import { operation } from '@/core/operation.ts';
import type { Manifest } from '@/projects/schemas.ts';

type FetchDebugTerminalInput = { manifest: Manifest; service: string | null; atTerminal: boolean };

/**
 * Stacks.FetchDebugTerminal: checks whether the requested service declares a debug terminal.
 *
 * @returns The service to attach to, or null when the command should describe its debuggers.
 */
export const FetchDebugTerminal = operation({
  name: 'Stacks.FetchDebugTerminal',
  context: ({ service }: FetchDebugTerminalInput) => ({ service }),
  process({ manifest, service, atTerminal }): string | null {
    return service !== null && manifest.debug[service]?.terminal === true && atTerminal
      ? service
      : null;
  },
});
