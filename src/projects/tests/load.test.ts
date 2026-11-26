import { assertEquals, assertMatch, assertRejects } from '@std/assert';
import { join } from '@std/path';
import { Rejection } from '@/core/operation.ts';
import { runWithTrace, type Trace } from '@/core/trace.ts';
import { Load } from '@/projects/operations/load.ts';

const testRoot = Deno.env.get('ACE_TEST_ROOT') ?? '/tmp/ace-tests';

const base = [
  'schemaVersion: 1',
  'project: { id: loading-fixture }',
  'compose: { files: [compose.yaml] }',
  'defaults: { services: [web] }',
];

function loading() {
  const events: string[] = [];

  const trace: Trace = {
    invocationId: 'invocation-1',
    projectId: null,
    workspaceId: null,
    report: {},
    emit: ({ event }) => {
      events.push(event as string);
    },
  };

  return { trace, events };
}

async function withProject(
  manifest: string[],
  run: (root: string) => Promise<void>,
  { compose = true } = {},
): Promise<void> {
  await Deno.mkdir(testRoot, { recursive: true });

  const root = await Deno.realPath(await Deno.makeTempDir({ dir: testRoot }));

  try {
    await Deno.writeTextFile(join(root, 'ace.yaml'), manifest.join('\n'));

    if (compose) {
      await Deno.writeTextFile(join(root, 'compose.yaml'), 'services: { web: { image: nginx } }');
    }

    await run(root);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}

async function refusal(root: string, { trace, events } = loading()) {
  const rejection = await assertRejects(
    () => runWithTrace(trace, () => Load.execute({ manifestFile: join(root, 'ace.yaml') })),
    Rejection,
  );

  assertEquals(events, ['started', 'rejected']);

  return rejection.errors;
}

Deno.test(
  'Projects.Load returns the manifest, its folders and the hash of its definition files',
  async () => {
    await withProject(base, async (root) => {
      const { trace, events } = loading();

      const project = await runWithTrace(trace, () =>
        Load.execute({ manifestFile: join(root, 'ace.yaml') }),
      );

      assertEquals(project.manifest.project.id, 'loading-fixture');
      assertEquals(project.manifestPath, join(root, 'ace.yaml'));
      assertEquals(project.directory, root);
      assertEquals(project.root, root);
      assertEquals(project.unresolvedDefinitions, []);
      assertMatch(project.hash, /^[0-9a-f]{64}$/);
      assertEquals(events, ['started', 'completed']);

      await Deno.writeTextFile(join(root, 'compose.yaml'), 'services: { web: { image: caddy } }');

      const changed = await Load.execute({ manifestFile: join(root, 'ace.yaml') });

      assertEquals(changed.hash === project.hash, false);
    });
  },
);

Deno.test(
  'Projects.Load lists a definition file that is not there instead of refusing',
  async () => {
    await withProject(
      base,
      async (root) => {
        const project = await Load.execute({ manifestFile: join(root, 'ace.yaml') });

        assertEquals(project.unresolvedDefinitions, [join(root, 'compose.yaml')]);
      },
      { compose: false },
    );
  },
);

Deno.test(
  'Projects.Load rejects a file that cannot be read, parsed or matched to the schema',
  async () => {
    await withProject(base, async (root) => {
      const { trace, events } = loading();

      const missing = await assertRejects(
        () => runWithTrace(trace, () => Load.execute({ manifestFile: join(root, 'missing.yaml') })),
        Rejection,
      );

      assertEquals(missing.errors, [{ id: 'manifest_invalid' }]);
      assertEquals(events, ['started', 'rejected']);
    });

    await withProject(['project: [unclosed'], async (root) => {
      assertEquals(await refusal(root), [{ id: 'manifest_invalid' }]);
    });

    await withProject(['schemaVersion: 2'], async (root) => {
      assertEquals(await refusal(root), [{ id: 'manifest_invalid' }]);
    });
  },
);

Deno.test(
  'Projects.Load rejects with the identifiers of the references the manifest breaks',
  async () => {
    await withProject(
      [...base, 'repositories:', '  api: { path: api, requires: [ghost] }'],
      async (root) => {
        assertEquals(await refusal(root), [{ id: 'repository_unknown' }]);
      },
    );
  },
);

Deno.test(
  'Projects.Load rejects a repository or its environment file that leaves the project',
  async () => {
    await withProject(
      [...base, 'repositories:', '  api: { path: api }', '  inner: { path: api/inner }'],
      async (root) => {
        assertEquals(await refusal(root), [{ id: 'repository_path_invalid' }]);
      },
    );

    await withProject(
      [
        ...base,
        'repositories:',
        '  api:',
        '    path: api',
        '    environmentFiles: [{ source: ../outside.env, destination: .env }]',
      ],
      async (root) => {
        assertEquals(await refusal(root), [{ id: 'repository_path_invalid' }]);
      },
    );
  },
);

Deno.test('Projects.Load rejects directory workspaces when repositories are declared', async () => {
  await withProject(
    [...base, 'repositories:', '  api: { path: api }', 'workspaces: { mode: directory }'],
    async (root) => {
      assertEquals(await refusal(root), [{ id: 'workspace_mode_unsupported' }]);
    },
  );
});

Deno.test('Projects.Load rejects a task or deploy environment file outside its owner', async () => {
  await withProject(
    [
      ...base,
      'tasks:',
      '  check:',
      '    service: web',
      '    argv: ["true"]',
      '    environmentFiles: [../outside.env]',
    ],
    async (root) => {
      assertEquals(await refusal(root), [{ id: 'task_environment_path_invalid' }]);
    },
  );

  await withProject(
    [
      ...base,
      'deploy:',
      '  prod:',
      '    argv: ["true"]',
      '    environmentFiles: [/etc/secret.env]',
    ],
    async (root) => {
      assertEquals(await refusal(root), [{ id: 'deploy_environment_path_invalid' }]);
    },
  );
});

Deno.test('Projects.Load rejects a Compose file that leaves the project', async () => {
  await withProject(
    [
      'schemaVersion: 1',
      'project: { id: loading-fixture }',
      'compose: { files: [compose.yaml, ../outside.yaml] }',
      'defaults: { services: [web] }',
    ],
    async (root) => {
      assertEquals(await refusal(root), [{ id: 'definition_path_invalid' }]);
    },
  );
});
