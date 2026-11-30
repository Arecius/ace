import { assertEquals } from '@std/assert';
import { identity, imageNames } from '@/workspaces/lib/dockerNames.ts';
import { named } from '@/workspaces/tests/fakes.ts';

Deno.test('Docker names use object names and image tags with ID fallback', () => {
  assertEquals(identity(named('/web')), 'web');
  assertEquals(imageNames({ RepoTags: ['web:latest'], Id: 'sha256:1' }), ['web:latest']);
  assertEquals(imageNames({ Id: 'sha256:1' }), ['sha256:1']);
});
