import { assert, assertEquals } from '@std/assert';
import { join } from '@std/path';
import { composeProjectName } from '@/projects/compose-name.ts';
import { fakeStack } from './helpers/fake-docker.ts';
import { createProject, envelope, runAce } from './helpers/derived-project.ts';
import { resultOf } from './helpers/result.ts';

const note =
  "Volumes named like this project's workspaces, with no stack and no workspace folder. A project whose id starts with this one's can have volumes named the same way: check them before deleting. The command deletes their data.";

type Doctor = {
  project: {
    orphans: { composeProject: string; volumes: string[] }[];
    leftoverVolumes: {
      composeProject: string;
      volumes: string[];
      deleteDataCommand: string;
      note: string;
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
  'volumes of a stack and folder that are both gone are listed with their command',
  async () => {
    const { project } = await createProject('leftover');
    const objects = volume('ace-shop-gone-12345678');

    const { project: report } = await doctor(project, objects);

    assertEquals(report.orphans, []);
    assertEquals(report.leftoverVolumes, [
      {
        composeProject: 'ace-shop-gone-12345678',
        volumes: ['ace-shop-gone-12345678_records'],
        deleteDataCommand: 'docker volume rm ace-shop-gone-12345678_records',
        note,
      },
    ]);
  },
);

Deno.test('plain output carries the leftover section and its honest wording', async () => {
  const { project } = await createProject('leftover');

  const { stdout } = await runAce({
    args: ['doctor'],
    cwd: project,
    runner: fakeStack({ objects: volume('ace-shop-gone-12345678') }).runner,
  });

  assert(
    stdout.includes('Leftover volumes of ace-shop-gone-12345678: ace-shop-gone-12345678_records'),
    stdout,
  );

  assert(stdout.includes('docker volume rm ace-shop-gone-12345678_records'), stdout);
  assert(stdout.includes('with no stack and no workspace folder'), stdout);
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
});

Deno.test('two leftover stacks are listed in name order with all their volumes', async () => {
  const { project } = await createProject('leftover');

  const { project: report } = await doctor(project, {
    ...volume('ace-shop-zeta-12345678'),
    ...volume('ace-shop-alpha-12345678', 'records'),
    ...volume('ace-shop-alpha-12345678', 'cache'),
  });

  assertEquals(
    report.leftoverVolumes.map((entry) => [
      entry.composeProject,
      entry.volumes,
      entry.deleteDataCommand,
    ]),
    [
      [
        'ace-shop-alpha-12345678',
        ['ace-shop-alpha-12345678_cache', 'ace-shop-alpha-12345678_records'],
        'docker volume rm ace-shop-alpha-12345678_cache ace-shop-alpha-12345678_records',
      ],
      [
        'ace-shop-zeta-12345678',
        ['ace-shop-zeta-12345678_records'],
        'docker volume rm ace-shop-zeta-12345678_records',
      ],
    ],
  );
});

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
