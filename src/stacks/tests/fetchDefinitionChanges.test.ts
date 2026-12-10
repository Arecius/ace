import { assertEquals } from '@std/assert';
import { FetchDefinitionChanges } from '@/stacks/operations/fetchDefinitionChanges.ts';
import { container, contextOf, fakeCompose, fakeInspection, modelOf } from './fakes.ts';

Deno.test(
  'Stacks.FetchDefinitionChanges checks the selected services in dependency order',
  async () => {
    const context = contextOf();

    const { compose, commands } = fakeCompose({
      model: modelOf({ web: { depends_on: ['db'] }, db: {} }),
      answer: () => ({ stdout: 'db unchanged\nweb new\n' }),
    });

    const web = container('web');
    const db = container('db');
    web.Config!.Labels!['com.docker.compose.config-hash'] = 'old';
    db.Config!.Labels!['com.docker.compose.config-hash'] = 'unchanged';
    const inspection = fakeInspection([web, db]);

    assertEquals(
      await FetchDefinitionChanges.execute({ compose, inspection, context, services: ['web'] }),
      ['web'],
    );

    assertEquals(commands, [['config', '--hash', 'db,web']]);
  },
);

Deno.test(
  'Stacks.FetchDefinitionChanges skips an unrenderable definition or unreadable hashes',
  async () => {
    const context = contextOf();
    const inspection = fakeInspection();
    const unrendered = fakeCompose({ refusal: 'compose_failed' });
    const unreadable = fakeCompose({ answer: () => ({ stdout: 'no hashes' }) });

    for (const { compose } of [unrendered, unreadable]) {
      assertEquals(
        await FetchDefinitionChanges.execute({ compose, inspection, context, services: [] }),
        [],
      );
    }

    assertEquals(unrendered.commands, []);
    assertEquals(unreadable.commands, [['config', '--hash', 'web']]);
  },
);
