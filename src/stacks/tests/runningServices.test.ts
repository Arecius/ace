import { assertEquals } from '@std/assert';
import type { Inspection } from '@/infrastructure/docker.ts';
import {
  containerOfService,
  inspectedLabels,
  oneShotServices,
  settledServices,
} from '@/stacks/lib/runningServices.ts';
import { container, modelOf } from './fakes.ts';

Deno.test('oneShotServices names the services another service waits on to finish', () => {
  const model = modelOf({
    web: {
      depends_on: {
        migrate: { condition: 'service_completed_successfully' },
        db: { condition: 'service_healthy' },
        cache: null,
      },
    },
    worker: { depends_on: ['db'] },
    seed: { depends_on: { db: { condition: 'service_completed_successfully' } } },
    migrate: {},
    db: {},
  });

  assertEquals([...oneShotServices(model)], ['migrate', 'db']);
  assertEquals([...oneShotServices(modelOf({ web: {} }))], []);
});

Deno.test('inspectedLabels reads the labels of the config, or of the inspection itself', () => {
  assertEquals(
    inspectedLabels({ Config: { Labels: { a: '1' } }, Labels: { b: '2' } } as Inspection),
    {
      a: '1',
    },
  );

  assertEquals(inspectedLabels({ Labels: { b: '2' } } as unknown as Inspection), { b: '2' });
  assertEquals(inspectedLabels({} as Inspection), undefined);
});

Deno.test('containerOfService finds the container of a service by its Compose label', () => {
  const owned = [container('web'), container('db')];

  assertEquals(containerOfService(owned, 'db')?.Id, 'id-db');
  assertEquals(containerOfService(owned, 'ghost'), undefined);
});

Deno.test('settledServices counts a running service, and a one-shot that finished well', () => {
  const owned = [
    container('web'),
    container('migrate', { Status: 'exited', ExitCode: 0 }),
    container('seed', { Status: 'exited', ExitCode: 1 }),
    container('db', { Status: 'exited', ExitCode: 0 }),
    container('cache', { Status: 'created', ExitCode: 0 }),
  ];

  const oneShots = new Set(['migrate', 'seed']);

  assertEquals(
    settledServices(owned, ['web', 'migrate', 'seed', 'db', 'cache', 'ghost'], oneShots),
    ['web', 'migrate'],
  );

  assertEquals(settledServices([], ['web'], oneShots), []);
});
