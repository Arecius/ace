import { assertEquals, assertRejects } from '@std/assert';
import { dirname, join } from '@std/path';
import type { Notice } from '@/core/notice.ts';
import { createGit } from '@/git/git.ts';
import { createProcessRunner } from '@/infrastructure/process/runner.ts';
import { Init } from '@/projects/operations/init.ts';
import { Load } from '@/projects/operations/load.ts';
import { PlanInit } from '@/projects/operations/planInit.ts';
import { resultOf } from '../../../tests/helpers/result.ts';
import { testRoot } from '../../../tests/helpers/testRoot.ts';

const git = createGit({ runner: createProcessRunner(), signal: new AbortController().signal });

const compose = `services:
  web:
    image: nginx:1.27-alpine
    ports:
      - '127.0.0.1:\${ACE_PORT_WEB:-8080}:80'
    env_file: [config/web.env]
volumes:
  data:
`;

async function gitIn(cwd: string, ...args: string[]): Promise<void> {
  const { success, stderr } = await new Deno.Command('git', {
    args,
    cwd,
    stderr: 'piped',
  }).output();

  if (!success) {
    throw new Error(new TextDecoder().decode(stderr));
  }
}

async function withFolder(run: (root: string) => Promise<void>): Promise<void> {
  await Deno.mkdir(testRoot, { recursive: true });

  const root = await Deno.realPath(await Deno.makeTempDir({ dir: testRoot }));

  try {
    await run(join(root, 'shop'));
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}

// A Git repository with a Compose file, an untracked `.env` and a tracked env file.
async function repository(root: string): Promise<void> {
  await Deno.mkdir(join(root, 'config'), { recursive: true });
  await Deno.writeTextFile(join(root, 'compose.yaml'), compose);
  await Deno.writeTextFile(join(root, '.env'), 'SECRET=1\n');
  await Deno.writeTextFile(join(root, 'config', 'web.env'), 'MODE=dev\n');
  await gitIn(root, 'init', '--quiet', '--initial-branch=trunk');
  await gitIn(root, 'add', 'config/web.env');
}

Deno.test(
  'Projects.Init writes an ace.yaml that loads and declares nothing Ace does by itself',
  () =>
    withFolder(async (root) => {
      await repository(root);

      const written = await resultOf(async () =>
        Init.execute({ plan: await PlanInit.execute({ git, directory: root }) }),
      );

      assertEquals(written.success && written.data.manifestPath, join(root, 'ace.yaml'));
      assertEquals(written.success && written.data.edits, []);

      assertEquals(written.success && written.data.notes, [
        { id: 'init_volumes_not_seeded', volumes: ['data'] },
        { id: 'init_environment_file_unignored', files: ['.env'] },
        { id: 'init_commit_needed', files: ['compose.yaml'] },
      ]);

      assertEquals(
        await Deno.readTextFile(join(root, 'ace.yaml')),
        `schemaVersion: 1
project:
  id: shop
compose:
  files: [compose.yaml]
defaults:
  services: [web]
  endpoint: web
resources:
  volumes:
    data: { scope: workspace }
ports:
  web: { service: web, target: 80, variable: ACE_PORT_WEB, preferred: 8080 }
endpoints:
  web: { service: web, port: web }
`,
      );

      const loaded = await resultOf(() => Load.execute({ manifestFile: join(root, 'ace.yaml') }));

      assertEquals(loaded.success && loaded.data.manifest.project.id, 'shop');

      assertEquals(
        await resultOf(async () =>
          Init.execute({ plan: await PlanInit.execute({ git, directory: root }) }),
        ),
        {
          success: false,
          errors: [{ id: 'manifest_exists' }],
        },
      );
    }),
);

Deno.test('Projects.Init.Plan gives the same file and writes nothing', () =>
  withFolder(async (root) => {
    await repository(root);

    const planned = await resultOf(() => PlanInit.execute({ git, directory: root }));

    assertEquals(planned.success && planned.data.projectId, 'shop');
    assertEquals(planned.success && planned.data.manifest.split('\n').slice(0, 6), [
      'schemaVersion: 1',
      'project:',
      '  id: shop',
      'compose:',
      '  files: [compose.yaml]',
      'defaults:',
    ]);

    assertEquals(
      await Array.fromAsync(Deno.readDir(root), ({ name }) => name).then((names) => names.sort()),
      ['.env', '.git', 'compose.yaml', 'config'],
    );
  }),
);

Deno.test('Projects.Init outside Git writes no repository and says so', () =>
  withFolder(async (root) => {
    await Deno.mkdir(root);
    await Deno.writeTextFile(join(root, 'docker-compose.yml'), compose);
    await Deno.writeTextFile(join(root, '.env'), 'SECRET=1\n');

    const written = await resultOf(async () =>
      Init.execute({ plan: await PlanInit.execute({ git, directory: root }) }),
    );

    assertEquals(written.success && written.data.notes, [
      { id: 'init_volumes_not_seeded', volumes: ['data'] },
      { id: 'init_repository_missing' },
    ]);

    const text = await Deno.readTextFile(join(root, 'ace.yaml'));

    assertEquals(text.includes('repositories'), false);
    assertEquals(text.includes('files: [docker-compose.yml]'), true);
  }),
);

Deno.test('Projects.Init.Plan refuses what it cannot make an ace.yaml for', () =>
  withFolder(async (root) => {
    await Deno.mkdir(root);

    const refusal = () => resultOf(() => PlanInit.execute({ git, directory: root }));

    assertEquals(await refusal(), { success: false, errors: [{ id: 'compose_file_not_found' }] });

    await Deno.writeTextFile(join(root, 'compose.yaml'), 'services: [web\n');
    assertEquals(await refusal(), { success: false, errors: [{ id: 'compose_file_invalid' }] });

    await Deno.writeTextFile(join(root, 'compose.yaml'), 'name: shop\n');
    assertEquals(await refusal(), {
      success: false,
      errors: [{ id: 'compose_services_missing' }],
    });

    await Deno.writeTextFile(join(root, 'compose.yaml'), 'services: [web]\n');
    assertEquals(await refusal(), { success: false, errors: [{ id: 'compose_file_invalid' }] });

    await Deno.writeTextFile(
      join(root, 'compose.yaml'),
      'services:\n  web:\n    profiles: [dev]\n',
    );

    assertEquals(await refusal(), {
      success: false,
      errors: [{ id: 'compose_services_missing' }],
    });

    await Deno.writeTextFile(join(root, 'compose.yaml'), compose);
    await Deno.writeTextFile(join(root, 'ace.yaml'), 'schemaVersion: 1\n');
    assertEquals(await refusal(), { success: false, errors: [{ id: 'manifest_exists' }] });
  }),
);

Deno.test('Projects.Init says nothing of an env file Git ignores or already holds', () =>
  withFolder(async (root) => {
    await repository(root);
    await Deno.writeTextFile(join(root, '.gitignore'), '.env\n');

    const planned = await resultOf(() => PlanInit.execute({ git, directory: root }));

    assertEquals(planned.success && planned.data.notes, [
      { id: 'init_volumes_not_seeded', volumes: ['data'] },
      { id: 'init_commit_needed', files: ['compose.yaml'] },
    ]);
  }),
);

// A repository `acme` with the project in `services/api`, its `.env` untracked.
async function belowTop(base: string) {
  const top = join(base, 'acme');
  const project = join(top, 'services', 'api');

  await Deno.mkdir(join(project, 'config'), { recursive: true });
  await Deno.writeTextFile(join(project, 'compose.yaml'), compose);
  await Deno.writeTextFile(join(project, '.env'), 'SECRET=1\n');
  await Deno.writeTextFile(join(project, 'config', 'web.env'), 'MODE=dev\n');
  await gitIn(top, 'init', '--quiet', '--initial-branch=trunk');
  await gitIn(top, 'add', 'services/api/config/web.env');

  return { top, project };
}

// What it says about its workspaces is `Workspaces.ListInitNotes`'s.
Deno.test('Projects.Init below the top of a repository plans and writes the same ace.yaml', () =>
  withFolder(async (root) => {
    const { top, project } = await belowTop(dirname(root));

    const notes: Notice[] = [
      { id: 'init_volumes_not_seeded', volumes: ['data'] },
      { id: 'init_environment_file_unignored', files: ['.env'] },
      { id: 'init_commit_needed', files: ['compose.yaml'] },
    ];

    const planned = await resultOf(() => PlanInit.execute({ git, directory: project }));

    assertEquals(planned.success && planned.data.notes, notes);
    assertEquals(planned.success && planned.data.projectId, 'api');
    await assertRejects(() => Deno.stat(join(project, 'ace.yaml')), Deno.errors.NotFound);

    const written = await resultOf(async () =>
      Init.execute({ plan: await PlanInit.execute({ git, directory: project }) }),
    );

    assertEquals(written.success && written.data.notes, notes);
    assertEquals(
      await Deno.readTextFile(join(project, 'ace.yaml')),
      planned.success && planned.data.manifest,
    );

    await assertRejects(() => Deno.stat(join(top, 'ace.yaml')), Deno.errors.NotFound);
  }),
);

Deno.test('Projects.Init.Plan below the top reads the ignore file of the repository top', () =>
  withFolder(async (root) => {
    const { top, project } = await belowTop(dirname(root));

    await Deno.writeTextFile(join(top, '.gitignore'), '.env\n');

    const planned = await resultOf(() => PlanInit.execute({ git, directory: project }));

    assertEquals(planned.success && planned.data.notes, [
      { id: 'init_volumes_not_seeded', volumes: ['data'] },
      { id: 'init_commit_needed', files: ['compose.yaml'] },
    ]);
  }),
);

Deno.test('Projects.Init.Plan reads an override file that has no services', () =>
  withFolder(async (root) => {
    await Deno.mkdir(root);
    await Deno.writeTextFile(join(root, 'compose.yaml'), compose);
    await Deno.writeTextFile(join(root, 'compose.override.yaml'), 'volumes:\n  cache:\n');

    const planned = await resultOf(() => PlanInit.execute({ git, directory: root }));
    const lines = planned.success ? planned.data.manifest.split('\n') : [];

    assertEquals(lines.slice(3, 5), ['compose:', '  files: [compose.yaml, compose.override.yaml]']);
    assertEquals(lines.includes('    cache: { scope: workspace }'), true);

    await Deno.writeTextFile(join(root, 'compose.override.yaml'), '- web\n');

    assertEquals(await resultOf(() => PlanInit.execute({ git, directory: root })), {
      success: false,
      errors: [{ id: 'compose_file_invalid' }],
    });
  }),
);

Deno.test('Projects.Init refuses a seed it cannot write, and writes nothing', () =>
  withFolder(async (root) => {
    await Deno.mkdir(root);
    await Deno.writeTextFile(
      join(root, 'compose.yaml'),
      `${compose}  shared:\n    external: true\n`,
    );

    const refusal = (seed: string[]) =>
      resultOf(async () =>
        Init.execute({ plan: await PlanInit.execute({ git, directory: root, seed }) }),
      );

    assertEquals(await refusal(['data', 'pgdata']), {
      success: false,
      errors: [{ id: 'seed_volume_unknown', volume: 'pgdata' }],
    });

    assertEquals(await refusal(['shared']), {
      success: false,
      errors: [{ id: 'volume_seed_invalid', volume: 'shared' }],
    });

    assertEquals(await Array.fromAsync(Deno.readDir(root), ({ name }) => name), ['compose.yaml']);
  }),
);

Deno.test('Projects.Init.Plan names the volume plain Compose made, after .env when it says', () =>
  withFolder(async (root) => {
    await repository(root);

    const volumes = async (composeProjectName?: string) => {
      const planned = await resultOf(() =>
        PlanInit.execute({ git, directory: root, composeProjectName }),
      );

      return planned.success && planned.data.volumes.map(({ composeVolume }) => composeVolume);
    };

    assertEquals(await volumes(), ['shop_data']);

    await Deno.writeTextFile(join(root, '.env'), 'COMPOSE_PROJECT_NAME="acme"\n');

    assertEquals(await volumes(), ['acme_data']);
    assertEquals(await volumes('other'), ['other_data']);
  }),
);
