import { importVolumes } from '../volumes.ts';
import type { Call, Outcome } from './call.ts';

// `ace volume import`: copies the volumes of a stack that ran before Ace into this workspace's.
export async function volumeCommand(call: Call): Promise<Outcome> {
  const { input, trace, runner, signal, question, complete } = call;

  call.performs('Volumes.Import');

  const derived = await call.derive();

  if (!derived.success) {
    return complete(derived);
  }

  return complete(
    await importVolumes({ input, context: derived.data, trace, runner, signal, question }),
  );
}
