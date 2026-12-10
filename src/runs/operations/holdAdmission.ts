import { operation } from '@/core/operation.ts';
import { withFolderMutex } from '@/infrastructure/localSockets.ts';
import { admissionLock } from '@/runs/lib/admission.ts';
import { FetchFolder } from '@/slots/operations/fetchFolder.ts';

type HoldAdmissionInput<T> = {
  // The Compose project whose runs are admitted one at a time.
  project: string;
  work: () => Promise<T>;
};

/**
 * Runs.HoldAdmission: holds the project's admission lock while `work` runs, so a run registers its
 * owner and a teardown checks for live owners one at a time. Runs hold it only until their owner is
 * registered, so pulls, tasks and shard teardowns never hold it.
 *
 * @returns What `work` returns.
 * @error What `work` refuses passes through.
 */
export const HoldAdmission = operation({
  name: 'Runs.HoldAdmission',
  context: ({ project }: HoldAdmissionInput<unknown>) => ({ project }),
  validate,
  process,
}) as { execute<T>(input: HoldAdmissionInput<T>): Promise<T> };

async function validate({ project }: HoldAdmissionInput<unknown>): Promise<string> {
  return admissionLock(await FetchFolder.execute({}), project);
}

function process({ work }: HoldAdmissionInput<unknown>, lock: string): Promise<unknown> {
  return withFolderMutex(lock, work);
}
