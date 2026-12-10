import { assertEquals, assertRejects } from '@std/assert';
import { Rejection, reject } from '@/core/operation.ts';
import { lockHeld } from '@/infrastructure/localSockets.ts';
import { admissionLock } from '@/runs/lib/admission.ts';
import { HoldAdmission } from '@/runs/operations/holdAdmission.ts';
import { slotsDir } from '../../../tests/helpers/testRoot.ts';

Deno.test('Runs.HoldAdmission holds the lock of the project while the work runs', async () => {
  const lock = await admissionLock(slotsDir, 'shop-main');

  const held = await HoldAdmission.execute({
    project: 'shop-main',
    work: () => lockHeld(lock),
  });

  assertEquals(held, true);
  assertEquals((await Deno.stat(lock)).isFile, true);
  assertEquals(await lockHeld(lock), false);
});

Deno.test('Runs.HoldAdmission passes on what the work refuses and lets the lock go', async () => {
  const lock = await admissionLock(slotsDir, 'shop-main');

  const refused = await assertRejects(
    () => HoldAdmission.execute({ project: 'shop-main', work: () => reject('stack_task_running') }),
    Rejection,
  );

  assertEquals(refused.errors, [{ id: 'stack_task_running' }]);
  assertEquals(await lockHeld(lock), false);
});
