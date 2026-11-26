import { assert, assertEquals } from '@std/assert';
import { join } from '@std/path';
import { composeProjectName } from '@/projects/compose-name.ts';
import { fakeStack } from './helpers/fake-docker.ts';
import { createProject, envelope, runAce } from './helpers/derived-project.ts';
import { resultOf } from './helpers/result.ts';

type Doctor = {
  project: {
    orphans: { composeProject: string; volumes: string[] }[];
    leftoverVolumes: unknown[];
    ownerUnknown: {
      composeProject: string;
      volumes: string[];
      networks: string[];
      measured: string | null;
      suggested: boolean;
      command: string | null;
    }[];
  };
};

const volume = (composeProject: string, key = 'records') => ({
  [`volume:${composeProject}_${key}`]: {
    'com.docker.compose.project': composeProject,
    'com.docker.compose.volume': key,
  },
});

const doctor = async (
  cwd: string,
  objects: Record<string, Record<string, string>>,
  containers = [],
) => {
  const { code, stdout } = await runAce({
    args: ['doctor', '--json'],
    cwd,
    runner: fakeStack({ objects, containers }).runner,
  });

  assertEquals(code, 0, stdout);

  return envelope(stdout).result.data as Doctor;
};

const nameOf = async (project: string, workspace: string, folder: string) => {
  const named = await resultOf(() => composeProjectName({ project, workspace, folder }));

  return named.success ? named.data : '';
};

Deno.test(
  'volumes of a stack with no container are listed as owner unknown, with no command',
  async () => {
    const { project } = await createProject('leftover');
    const objects = volume('ace-shop-gone-12345678');

    const { project: report } = await doctor(project, objects);

    assertEquals(report.orphans, []);
    assertEquals(report.leftoverVolumes, []);
    assertEquals(report.ownerUnknown, [
      {
        composeProject: 'ace-shop-gone-12345678',
        volumes: ['ace-shop-gone-12345678_records'],
        networks: [],
        measured: null,
        suggested: false,
        command: null,
      },
    ]);
  },
);

Deno.test('plain output lists the stack of unknown owner without a removal command', async () => {
  const { project } = await createProject('leftover');

  const { stdout } = await runAce({
    args: ['doctor'],
    cwd: project,
    runner: fakeStack({ objects: volume('ace-shop-gone-12345678') }).runner,
  });

  assert(
    stdout.includes(
      'Stack whose owner is unknown: ace-shop-gone-12345678 (volumes ace-shop-gone-12345678_records)',
    ),
    stdout,
  );

  assert(stdout.includes('Ace cannot tell whose it is'), stdout);
  assert(stdout.includes('Docker gave no creation date'), stdout);
  assert(!stdout.includes('docker volume rm'), stdout);
});

Deno.test('the volumes of a workspace that exists are never leftovers', async () => {
  const { base, project } = await createProject('leftover');

  await runAce({
    args: ['workspace', 'create', 'feature'],
    cwd: project,
    runner: fakeStack().runner,
  });

  const defaultName = await nameOf('shop', 'default', project);
  const featureName = await nameOf('shop', 'feature', join(base, 'shop-workspaces', 'feature'));

  const { project: report } = await doctor(project, {
    ...volume(defaultName),
    ...volume(defaultName, 'cache'),
    ...volume(featureName),
  });

  assertEquals(report.leftoverVolumes, []);
  assertEquals(report.orphans, []);
});

Deno.test('the volumes of an orphan that still has containers stay in its entry only', async () => {
  const { base, project } = await createProject('leftover');

  const { project: report } = await doctor(project, volume('ace-shop-gone-12345678'), [
    {
      name: 'ace-shop-gone-12345678-web-1',
      project: 'ace-shop-gone-12345678',
      service: 'web',
      status: 'running',
      hostPorts: {},
      labels: { 'com.docker.compose.project.working_dir': join(base, 'shop-workspaces', 'gone') },
    },
  ] as never);

  assertEquals(
    report.orphans.map((orphan) => [orphan.composeProject, orphan.volumes]),
    [['ace-shop-gone-12345678', ['ace-shop-gone-12345678_records']]],
  );

  assertEquals(report.leftoverVolumes, []);
});

Deno.test('the live stack of shop-admin is never a leftover of shop', async () => {
  const { base, project } = await createProject('leftover');

  const { project: report } = await doctor(
    project,
    {
      ...volume('ace-shop-admin-default-12345678'),
      ...volume('ace-shop-admin-feature-12345678'),
      ...volume('ace-elsewhere-gone-12345678'),
    },
    [
      {
        name: 'ace-shop-admin-default-12345678-web-1',
        project: 'ace-shop-admin-default-12345678',
        service: 'web',
        status: 'running',
        hostPorts: {},
        labels: { 'com.docker.compose.project.working_dir': join(base, 'shop-admin') },
      },
      {
        name: 'ace-shop-admin-feature-12345678-web-1',
        project: 'ace-shop-admin-feature-12345678',
        service: 'web',
        status: 'exited',
        hostPorts: {},
        labels: {
          'com.docker.compose.project.working_dir': join(base, 'shop-admin-workspaces', 'feature'),
        },
      },
    ] as never,
  );

  assertEquals(report.leftoverVolumes, []);
  assertEquals(report.orphans, []);
});

Deno.test('a volume of another project with a different name shape is ignored', async () => {
  const { project } = await createProject('leftover');

  const { project: report } = await doctor(project, {
    ...volume('ace-elsewhere-gone-12345678'),
    ...volume('shop_records'),
    ...volume('ace-shop-gone-nothash'),
    ...volume('ace-shop-gone-12345678-extra'),
  });

  assertEquals(report.leftoverVolumes, []);
  assertEquals(report.ownerUnknown, []);
});

Deno.test(
  'two stacks of unknown owner are listed in name order with all their volumes',
  async () => {
    const { project } = await createProject('leftover');

    const { project: report } = await doctor(project, {
      ...volume('ace-shop-zeta-12345678'),
      ...volume('ace-shop-alpha-12345678', 'records'),
      ...volume('ace-shop-alpha-12345678', 'cache'),
    });

    assertEquals(
      report.ownerUnknown.map((entry) => [entry.composeProject, entry.volumes, entry.command]),
      [
        [
          'ace-shop-alpha-12345678',
          ['ace-shop-alpha-12345678_cache', 'ace-shop-alpha-12345678_records'],
          null,
        ],
        ['ace-shop-zeta-12345678', ['ace-shop-zeta-12345678_records'], null],
      ],
    );
  },
);

Deno.test(
  'doctor gives the exit code of a Compose that refused in the report, not the result',
  async () => {
    const { project } = await createProject('leftover');

    const { code, stdout } = await runAce({
      args: ['doctor', '--json'],
      cwd: project,
      runner: fakeStack({
        failCompose: { verb: 'config', exitCode: 9, stderr: 'yaml: bad indent' },
      }).runner,
    });

    assertEquals(code, 0, stdout);

    const { report } = JSON.parse(stdout) as { report: Record<string, unknown> };
    const data = envelope(stdout).result.data as Record<string, unknown>;

    assertEquals(report.childExitCode, 9);
    assertEquals(Object.keys(report), ['childExitCode']);
    assertEquals('composeExitCode' in data, false);
    assertEquals(Object.keys(data), ['tools', 'project']);
  },
);

const now = new Date('2026-11-25T12:00:00.000Z');
const stack = 'ace-shop-idle-12345678';

// Docker gives a volume and a network a creation time and no last-use time, so the suggestion is
// measured from the newest creation time of the stack's objects, with no container using them.
const doctorWithCreated = async (created: Record<string, string>) => {
  const { project } = await createProject('leftover');

  const objects = {
    ...volume(stack),
    [`network:${stack}_default`]: { 'com.docker.compose.project': stack },
  };

  const { code, stdout } = await runAce({
    args: ['doctor', '--json'],
    cwd: project,
    runner: fakeStack({ objects, created }).runner,
    now: () => now,
  });

  assertEquals(code, 0, stdout);

  const human = await runAce({
    args: ['doctor'],
    cwd: project,
    runner: fakeStack({ objects, created }).runner,
    now: () => now,
  });

  return { report: (envelope(stdout).result.data as Doctor).project, human: human.stdout };
};

Deno.test('a stack of unknown owner made 29 days ago gets no removal command', async () => {
  const { report, human } = await doctorWithCreated({
    [`volume:${stack}_records`]: '2026-09-01T00:00:00Z',
    [`network:${stack}_default`]: '2026-10-27T12:00:00Z',
  });

  assertEquals(report.ownerUnknown, [
    {
      composeProject: stack,
      volumes: [`${stack}_records`],
      networks: [`${stack}_default`],
      measured: '2026-10-27T12:00:00.000Z',
      suggested: false,
      command: null,
    },
  ]);

  assert(human.includes('Created on 2026-10-27 (newest of these) and no container uses it'), human);
  assert(!human.includes('docker volume rm'), human);
  assert(!human.includes('looks unused since'), human);
});

Deno.test(
  'a stack of unknown owner made 30 days ago is suggested for removal, worded as unsure',
  async () => {
    const { report, human } = await doctorWithCreated({
      [`volume:${stack}_records`]: '2026-09-01T00:00:00Z',
      [`network:${stack}_default`]: '2026-10-26T12:00:00Z',
    });

    assertEquals(report.ownerUnknown, [
      {
        composeProject: stack,
        volumes: [`${stack}_records`],
        networks: [`${stack}_default`],
        measured: '2026-10-26T12:00:00.000Z',
        suggested: true,
        command: `docker network rm ${stack}_default && docker volume rm ${stack}_records`,
      },
    ]);

    assert(human.includes('Ace cannot tell whose it is'), human);
    assert(
      human.includes(
        `looks unused since 2026-10-26; if it is yours, remove it and its data: docker network rm ${stack}_default && docker volume rm ${stack}_records`,
      ),
      human,
    );
  },
);
