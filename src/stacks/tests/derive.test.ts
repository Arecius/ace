import { assertEquals, assertRejects } from '@std/assert';
import { join } from '@std/path';
import { Rejection } from '@/core/operation.ts';
import { runWithTrace } from '@/core/trace.ts';
import { Derive } from '@/stacks/operations/derive.ts';
import { container, fakeInspection, tracing } from './fakes.ts';

const testRoot = Deno.env.get('ACE_TEST_ROOT') ?? '/tmp/ace-tests';

// A project `shop` that publishes one port, has one endpoint on it and one variant.
async function withProject(run: (primary: string) => Promise<void>): Promise<void> {
  await Deno.mkdir(testRoot, { recursive: true });

  const root = await Deno.realPath(await Deno.makeTempDir({ dir: testRoot }));
  const primary = join(root, 'shop');

  try {
    await Deno.mkdir(primary);

    await Deno.writeTextFile(
      join(primary, 'ace.yaml'),
      [
        'schemaVersion: 1',
        'project: { id: shop }',
        'compose: { files: [compose.yaml] }',
        'defaults: { services: [web] }',
        'ports: { web: { service: web, target: 3000, variable: ACE_PORT_WEB } }',
        'endpoints: { web: { service: web, port: web } }',
        'variables: { APP_URL: "{url.web}", MODE: plain }',
        'variants: { debug: { variables: { MODE: debug } } }',
      ].join('\n'),
    );

    await run(primary);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}

function deriving(containers = [container('web')]) {
  const { trace, events } = tracing();

  const deps = {
    inspection: fakeInspection(containers),
    probe: (port: number) => Promise.resolve(port !== 20000),
  };

  return { deps, trace, events };
}

Deno.test('Stacks.Derive gives the ports, the URLs and the variant variables of a workspace', () =>
  withProject(async (primary) => {
    const { deps, trace, events } = deriving();

    const derived = await runWithTrace(trace, () =>
      Derive.execute({ ...deps, directory: primary }),
    );

    assertEquals(derived.workspaceName, 'default');
    assertEquals(derived.workspaceRoot, primary);
    assertEquals(derived.ports, [{ key: 'web', port: 20001 }]);
    assertEquals(derived.variant, { name: null, set: {} });
    assertEquals(derived.runningVariant, { name: null, set: {} });

    assertEquals(derived.environment, {
      ACE_PROJECT_ID: 'shop',
      ACE_WORKSPACE: 'default',
      ACE_NAMESPACE: derived.composeProject,
      ACE_WORKSPACE_ROOT: primary,
      ACE_PORT_WEB: '20001',
      ACE_URL_WEB: 'http://127.0.0.1:20001/',
      APP_URL: 'http://127.0.0.1:20001/',
      MODE: 'plain',
    });

    assertEquals(events, [
      'Stacks.Derive started',
      'Projects.Select started',
      'Projects.Resolve started',
      'Git.ListCheckoutsBehind started',
      'Git.ListCheckoutsBehind completed',
      'Git.ListCheckoutsBehind started',
      'Git.ListCheckoutsBehind completed',
      'Git.FetchLocalSetting started',
      'Git.FetchLocalSetting completed',
      'Projects.Load started',
      'Projects.Load completed',
      'Projects.Resolve completed',
      'Projects.Select completed',
      'Docker.ListContainersByLabel started',
      'Docker.ListContainersByLabel completed',
      'Stacks.ResolvePorts started',
      'Stacks.ResolvePorts completed',
      'Projects.FetchWorkspaceEnvironment started',
      'Projects.FetchWorkspaceEnvironment completed',
      'Stacks.Derive completed',
    ]);

    const asked = await Derive.execute({
      ...deriving([]).deps,
      directory: primary,
      variant: { name: 'debug', set: { EXTRA: '1' } },
    });

    assertEquals(asked.variant, { name: 'debug', set: { EXTRA: '1' } });
    assertEquals(asked.runningVariant, null);
    assertEquals(asked.environment.MODE, 'debug');
    assertEquals(asked.environment.EXTRA, '1');
  }),
);

Deno.test('Stacks.Derive rejects a variant ace.yaml does not declare', () =>
  withProject(async (primary) => {
    const { deps, trace, events } = deriving();

    const rejection = await assertRejects(
      () =>
        runWithTrace(trace, () =>
          Derive.execute({ ...deps, directory: primary, variant: { name: 'ghost', set: {} } }),
        ),
      Rejection,
    );

    assertEquals(rejection.errors, [{ id: 'variant_unknown' }]);
    assertEquals(events.at(-1), 'Stacks.Derive rejected');
    assertEquals(events.includes('Stacks.ResolvePorts started'), false);
  }),
);

Deno.test('Stacks.Derive passes on the refusal of the selection', async () => {
  const { deps, trace, events } = deriving();

  const rejection = await assertRejects(
    () =>
      runWithTrace(trace, () =>
        Derive.execute({ ...deps, directory: join(testRoot, 'no-project-here') }),
      ),
    Rejection,
  );

  assertEquals(rejection.errors, [{ id: 'project_required' }]);
  assertEquals(events.at(-1), 'Stacks.Derive rejected');
});

Deno.test(
  'Stacks.Derive rejects a variant other than the running one unless it may change it',
  () =>
    withProject(async (primary) => {
      const { deps, trace, events } = deriving();
      const variant = { name: 'debug', set: { EXTRA: '1' } };

      const rejection = await assertRejects(
        () => runWithTrace(trace, () => Derive.execute({ ...deps, directory: primary, variant })),
        Rejection,
      );

      assertEquals(rejection.errors, [
        { id: 'variant_mismatch', running: 'none', asked: 'debug, EXTRA' },
      ]);

      assertEquals(rejection.fields, {});

      // The last refusal of all: the ports were resolved first.
      assertEquals(events.slice(-5), [
        'Stacks.ResolvePorts started',
        'Stacks.ResolvePorts completed',
        'Projects.FetchWorkspaceEnvironment started',
        'Projects.FetchWorkspaceEnvironment completed',
        'Stacks.Derive rejected',
      ]);

      const changing = await Derive.execute({
        ...deriving().deps,
        directory: primary,
        variant,
        changeVariant: true,
      });

      assertEquals(changing.variant, variant);
      assertEquals(changing.runningVariant, { name: null, set: {} });

      // Asking for the variant that runs, or for none, is never a mismatch.
      const same = await Derive.execute({
        ...deriving().deps,
        directory: primary,
        variant: { name: null, set: {} },
      });

      assertEquals(same.variant, { name: null, set: {} });
    }),
);
