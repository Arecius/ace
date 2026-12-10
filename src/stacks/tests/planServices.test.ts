import { assertEquals, assertRejects } from '@std/assert';
import { Rejection } from '@/core/operation.ts';
import { PlanServices } from '@/stacks/operations/planServices.ts';
import { contextOf, modelOf } from './fakes.ts';

Deno.test(
  'Stacks.PlanServices includes runtime dependencies, build owners and sources',
  async () => {
    const { manifest } = contextOf({
      services: { web: { buildOwner: 'builder' }, builder: { repositories: ['app'] } },
      repositories: { app: { path: 'app', remote: 'https://example.test/app.git' } },
    });

    const model = modelOf({
      web: { depends_on: ['db'], image: 'web' },
      db: { image: 'db' },
      builder: { image: 'web', build: '.' },
    });

    assertEquals(await PlanServices.execute({ manifest, model, roots: ['web'] }), {
      roots: ['web'],
      runtime: ['db', 'web'],
      builds: ['builder'],
      repositories: ['app'],
    });
  },
);

Deno.test('Stacks.PlanServices rejects invalid Compose and repository references', async () => {
  const { manifest } = contextOf();

  const cases = [
    { manifest, model: modelOf({ web: {} }), roots: ['missing'], id: 'service_unknown' },
    {
      manifest,
      model: modelOf({ web: { depends_on: ['db'] }, db: { depends_on: ['web'] } }),
      roots: ['web'],
      id: 'dependency_cycle',
    },
    {
      manifest: contextOf({ resources: { volumes: { data: {} } } }).manifest,
      model: modelOf({ web: {} }),
      roots: ['web'],
      id: 'volume_unknown',
    },
    {
      manifest: contextOf({ services: { web: { buildOwner: 'builder' } } }).manifest,
      model: modelOf({ web: { image: 'web' }, builder: { image: 'web' } }),
      roots: ['web'],
      id: 'build_owner_invalid',
    },
    {
      manifest: contextOf({ services: { web: { repositories: ['missing'] } } }).manifest,
      model: modelOf({ web: {} }),
      roots: ['web'],
      id: 'reference_unknown',
    },
  ];

  for (const { id, ...input } of cases) {
    const error = await assertRejects(() => PlanServices.execute(input), Rejection);
    assertEquals(error.errors, [{ id }]);
  }
});
