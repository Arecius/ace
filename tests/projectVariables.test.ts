import { assertEquals } from '@std/assert';
import { join } from '@std/path';
import { ManifestSchema } from '@/projects/schemas.ts';
import { validateReferences } from '@/projects/lib/validation.ts';
import { fakeStack } from './helpers/fakeDocker.ts';
import {
  createProject,
  defaultPort,
  fixtureProjectName,
  runAce,
} from './helpers/derivedProject.ts';

function manifest(values: Record<string, unknown> = {}) {
  return ManifestSchema.parse({
    schemaVersion: 1,
    project: { id: 'shop' },
    compose: { files: ['compose.yaml'] },
    defaults: { services: ['web'] },
    ports: { web: { service: 'web', target: 80 } },
    endpoints: { web: { service: 'web', port: 'web' } },
    ...values,
  });
}

Deno.test('project variables hand Ace values to names the project chose', async () => {
  const { project } = await createProject('project-variables');
  const composeProject = await fixtureProjectName('project-variables');

  await Deno.writeTextFile(
    join(project, 'ace.yaml'),
    [
      'schemaVersion: 1',
      'project: { id: shop }',
      'compose: { files: [compose.yaml] }',
      'defaults: { services: [web, store], endpoint: web }',
      'resources: { volumes: { records: { scope: workspace } } }',
      `ports: { web: { service: web, target: 80, preferred: ${defaultPort} } }`,
      'endpoints: { web: { service: web, port: web } }',
      'variables:',
      '  SHOP_WEB_PORT: "{port.web}"',
      '  SHOP_IMAGE: "{namespace}-dev"',
      '  SHOP_URL: "{url.web}"',
      '  SHOP_WHERE: "{project}/{workspace}"',
      '  SHOP_PLAIN: "literal"',
    ].join('\n'),
  );

  const stack = fakeStack({ published: { web: { variable: 'SHOP_WEB_PORT', target: 80 } } });

  const { code, stderr } = await runAce({
    args: ['restart', 'web'],
    cwd: project,
    runner: stack.runner,
  });

  assertEquals(stderr, '');
  assertEquals(code, 0);

  const restart = stack.requests.filter((r) => r.argv[0] === 'compose').at(-1)!;

  const shop = Object.fromEntries(
    Object.entries(restart.env).filter(([key]) => key.startsWith('SHOP_')),
  );

  assertEquals(shop, {
    SHOP_WEB_PORT: '38080',
    SHOP_IMAGE: `${composeProject}-dev`,
    SHOP_URL: 'http://127.0.0.1:38080/',
    SHOP_WHERE: 'shop/default',
    SHOP_PLAIN: 'literal',
  });

  // A port without a variable hands Compose no ACE_PORT_ name.
  assertEquals(
    Object.keys(restart.env).filter((key) => key.startsWith('ACE_PORT_')),
    [],
  );
});

Deno.test('a port variable may use any name outside ACE_, and ACE_PORT_ names still work', () => {
  assertEquals(
    validateReferences(
      manifest({ ports: { web: { service: 'web', target: 80, variable: 'SHOP_PORT' } } }),
    ),
    [],
  );

  assertEquals(
    validateReferences(
      manifest({ ports: { web: { service: 'web', target: 80, variable: 'ACE_PORT_WEB' } } }),
    ),
    [],
  );

  assertEquals(
    validateReferences(
      manifest({ ports: { web: { service: 'web', target: 80, variable: 'ACE_WEB' } } }),
    ),
    ['variable_name_reserved'],
  );

  assertEquals(
    ManifestSchema.safeParse({
      schemaVersion: 1,
      project: { id: 'shop' },
      compose: { files: ['compose.yaml'] },
      defaults: { services: ['web'] },
      ports: { web: { service: 'web', target: 80, variable: 'shop-port' } },
    }).success,
    false,
  );
});

Deno.test('project variables refuse reserved names, unknown placeholders and duplicates', () => {
  const errors = (variables: Record<string, string>, extra: Record<string, unknown> = {}) =>
    validateReferences(manifest({ variables, ...extra }));

  assertEquals(errors({ SHOP_A: '{namespace}', SHOP_B: '{port.web}:{url.web}' }), []);
  assertEquals(errors({ ACE_IMAGE: '{namespace}' }), ['variable_name_reserved']);
  assertEquals(errors({ SHOP_A: '{nope}' }), ['variable_placeholder_unknown']);
  assertEquals(errors({ SHOP_A: '{port.ghost}' }), ['variable_placeholder_unknown']);
  assertEquals(errors({ SHOP_A: '{url.ghost}' }), ['variable_placeholder_unknown']);
  assertEquals(errors({ SHOP_A: '{namespace' }), ['variable_placeholder_unknown']);

  assertEquals(
    errors(
      { SHOP_PORT: '{port.web}' },
      { ports: { web: { service: 'web', target: 80, variable: 'SHOP_PORT' } } },
    ),
    ['variable_invalid'],
  );

  assertEquals(
    ManifestSchema.safeParse({
      schemaVersion: 1,
      project: { id: 'shop' },
      compose: { files: ['compose.yaml'] },
      defaults: { services: ['web'] },
      variables: { 'shop-a': 'x' },
    }).success,
    false,
  );
});
