import { assertEquals } from '@std/assert';
import { collectUnknown, unknownStacks, workingDirectories } from '@/diagnostics/lib/stacks.ts';
import { unusableProject } from '@/diagnostics/lib/unusableProject.ts';
import { named } from '@/workspaces/tests/fakes.ts';

Deno.test(
  'diagnostic stack helpers group directories and report only unknown objects',
  async () => {
    const directories = workingDirectories([
      named('web', {
        'com.docker.compose.project': 'active',
        'com.docker.compose.project.working_dir': '/work',
      }),
    ]);

    assertEquals([...directories], [['active', ['/work']]]);

    const objects = await collectUnknown(
      new Map(),
      [
        named('db', { 'com.docker.compose.project': 'unknown' }),
        named('live', { 'com.docker.compose.project': 'active' }),
      ],
      'volume',
      new Set(),
      directories,
      () => Promise.resolve('unknown'),
    );

    assertEquals(unknownStacks(objects), [
      { composeProject: 'unknown', volumes: ['db'], networks: [], measured: null },
    ]);

    assertEquals(unusableProject({ id: 'project_required' }), null);
    assertEquals(unusableProject({ id: 'manifest_invalid' })?.manifest, {
      valid: false,
      error: { id: 'manifest_invalid' },
    });
  },
);
