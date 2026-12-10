import { assertEquals } from '@std/assert';
import { join } from '@std/path';
import { composeProjectName } from '@/projects/lib/composeName.ts';
import { fakeStack } from './helpers/fakeDocker.ts';
import {
  createProject,
  envelope,
  git,
  manifestText,
  runAce,
  withRealGit,
} from './helpers/derivedProject.ts';

const stackLabel = 'com.docker.compose.project';
const directoryLabel = 'com.docker.compose.project.working_dir';

// A committed project with a worktree workspace `feature`, and what Docker holds of its stack.
async function withRunningWorkspace(name: string) {
  const { base, project } = await createProject(name);

  await Deno.writeTextFile(join(project, 'ace.yaml'), manifestText());
  await git(project, 'init', '-q', '-b', 'main');
  await git(project, 'add', '.');
  await git(project, 'commit', '-q', '-m', 'init');

  const workspace = join(base, 'shop-workspaces', 'feature');

  const stack = await composeProjectName({
    project: 'shop',
    workspace: 'feature',
    folder: workspace,
  });

  const docker = (running: boolean) =>
    fakeStack({
      containers: running
        ? [
            {
              name: `${stack}-web-1`,
              project: stack,
              service: 'web',
              status: 'running',
              hostPorts: {},
              labels: { [directoryLabel]: workspace },
            },
          ]
        : [],
      objects: { [`volume:${stack}_records`]: { [stackLabel]: stack } },
    });

  const created = await runAce({
    args: ['workspace', 'create', 'feature', '--json'],
    cwd: project,
    runner: withRealGit(docker(false).runner),
  });

  assertEquals(created.code, 0, created.stdout);

  return { base, project, workspace, stack, docker };
}

type Listed = { composeProject: string; owner: string };

// The stacks `ace workspace prune` would take in a folder, running or stopped, volumes included.
async function listed(
  cwd: string,
  docker: ReturnType<typeof fakeStack>,
): Promise<[Listed[], Listed[]]> {
  const asked: Listed[][] = [];

  for (const flags of [[], ['--volumes']]) {
    const answered = await runAce({
      args: ['workspace', 'prune', ...flags, '--json'],
      cwd,
      runner: withRealGit(docker.runner),
    });

    const envelopeOf = envelope(answered.stdout) as unknown as {
      report: { prune?: Listed[] };
    };

    asked.push(
      (envelopeOf.report.prune ?? []).map(({ composeProject, owner }) => ({
        composeProject,
        owner,
      })),
    );
  }

  return [asked[0], asked[1]];
}

Deno.test('a workspace of a renamed project is not listed, running or stopped', async () => {
  const { base, project, docker } = await withRunningWorkspace('leftover-renamed');
  const renamed = join(base, 'shop-renamed');

  await Deno.rename(project, renamed);

  assertEquals(await listed(renamed, docker(true)), [[], []]);
  assertEquals(await listed(renamed, docker(false)), [[], []]);
});

Deno.test('a workspace folder deleted by hand is a leftover, and prune removes it', async () => {
  const { project, workspace, stack, docker } = await withRunningWorkspace('leftover-deleted');
  const running = docker(true);

  await Deno.remove(workspace, { recursive: true });

  const expected = [{ composeProject: stack, owner: 'leftover' }];

  assertEquals(await listed(project, running), [expected, expected]);

  const pruned = await runAce({
    args: ['workspace', 'prune', '--volumes', '-f', '--json'],
    cwd: project,
    runner: withRealGit(running.runner),
  });

  assertEquals(pruned.code, 0, pruned.stdout);
  assertEquals([...running.containers.keys()], []);
  assertEquals(`volume:${stack}_records` in running.objects, false);
});

Deno.test("a second clone does not list the first one's workspace", async () => {
  const { base, project, docker } = await withRunningWorkspace('leftover-clones');
  const clone = join(base, 'shop-two');

  await git(base, 'clone', '-q', project, clone);

  assertEquals(await listed(clone, docker(true)), [[], []]);
  assertEquals(await listed(clone, docker(false)), [[], []]);
});

Deno.test('a marker this Ace cannot read does not make its stack a leftover', async () => {
  const { project, workspace, docker } = await withRunningWorkspace('leftover-marker');
  const marker = join(workspace, '.ace', 'workspace.json');
  // As an earlier Ace wrote it: a worktree workspace gets none now.
  const written = { schemaVersion: 1, project: 'shop', workspace: 'feature', primaryRoot: project };

  // Without the worktree's `.git`, as in a folder workspace, the marker alone speaks.
  await Deno.remove(join(workspace, '.git'));

  for (const unreadable of [
    JSON.stringify({ ...written, later: true }),
    JSON.stringify({ ...written, schemaVersion: 2 }),
    'not json',
  ]) {
    await Deno.writeTextFile(marker, unreadable);

    assertEquals(await listed(project, docker(true)), [[], []]);
    assertEquals(await listed(project, docker(false)), [[], []]);
  }
});
