import { assertEquals } from '@std/assert';
import { RetrieveContainerLabels } from '@/runs/operations/retrieveContainerLabels.ts';

Deno.test('Runs.RetrieveContainerLabels names the run, its owner and its task', async () => {
  assertEquals(
    await RetrieveContainerLabels.execute({
      operationId: 'op-1',
      owner: '/slots/r-1.sock',
      task: 'test',
    }),
    {
      'dev.ace.operation': 'op-1',
      'dev.ace.owner': '/slots/r-1.sock',
      'dev.ace.task': 'test',
    },
  );
});
