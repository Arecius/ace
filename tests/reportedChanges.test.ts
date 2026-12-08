import { assert, assertEquals, assertStringIncludes } from '@std/assert';
import { join } from '@std/path';
import { fakeStack } from './helpers/fakeDocker.ts';
import { createProject, git, manifestText, runAce, withRealGit } from './helpers/derivedProject.ts';

const run = (cwd: string, args: string[]) =>
  runAce({ args, cwd, runner: withRealGit(fakeStack().runner) });

const quiet = (cwd: string, ...args: string[]) => run(cwd, [...args, '--json', '--quiet']);

const reportOf = (stdout: string) =>
  (JSON.parse(stdout) as { report: Record<string, unknown> }).report;

async function committed(name: string) {
  const { base, project } = await createProject(name);

  await Deno.writeTextFile(join(project, 'ace.yaml'), manifestText());
  await git(project, 'init', '-q', '-b', 'main');
  await git(project, 'add', '.');
  await git(project, 'commit', '-q', '-m', 'init');

  return { base, project, workspaces: join(base, 'shop-workspaces') };
}

Deno.test('--json --quiet carries the branch checked out for a new workspace', async () => {
  const { project, workspaces } = await committed('changes-branch');
  const created = await quiet(project, 'workspace', 'create', 'feature');

  assertEquals(created.stderr, '');
  assertEquals(reportOf(created.stdout).branchesCheckedOut, [
    { branch: 'ace/feature', folder: join(workspaces, 'feature') },
  ]);

  const loud = await run(project, ['workspace', 'create', 'other', '--json']);

  assertStringIncludes(loud.stderr, '"event":"change"');
});

Deno.test('creating a workspace says which deleted worktrees Git forgot', async () => {
  const { project, workspaces } = await committed('changes-forgot');

  await quiet(project, 'workspace', 'create', 'gone');
  await Deno.remove(join(workspaces, 'gone'), { recursive: true });

  const created = await run(project, ['workspace', 'create', 'feature']);

  assertEquals(created.code, 0, created.stderr);
  assertStringIncludes(
    created.stderr,
    `Git no longer records the worktree deleted from ${join(workspaces, 'gone')}`,
  );

  await Deno.remove(join(workspaces, 'feature'), { recursive: true });

  const again = await quiet(project, 'workspace', 'create', 'other');

  assertEquals(reportOf(again.stdout).worktreesForgotten, [
    { folder: join(workspaces, 'feature') },
  ]);
});

Deno.test('--json --quiet carries the links repaired after a rename', async () => {
  const { base, project, workspaces } = await committed('changes-links');

  await quiet(project, 'workspace', 'create', 'feature');
  await Deno.rename(project, join(base, 'store'));

  const status = await quiet(join(base, 'store'), 'status', '-w', 'feature');
  const repaired = reportOf(status.stdout).linksRepaired as { path: string }[];

  assert(
    repaired.some(({ path }) => path === join(workspaces, 'feature')),
    JSON.stringify(repaired),
  );
});

Deno.test('status gives the URL open prints, and changes nothing', async () => {
  const { project } = await createProject('status-urls');
  const stack = fakeStack();
  const ace = (args: string[]) => runAce({ args, cwd: project, runner: stack.runner });

  assertEquals((await ace(['up'])).code, 0);

  const before = stack.requests.length;
  const status = await ace(['status', '--json']);
  const opened = await ace(['open', 'web', '--print', '--json']);

  const dataOf = (stdout: string) =>
    (JSON.parse(stdout) as { result: { data: Record<string, unknown> } }).result.data;

  assertEquals(
    (dataOf(status.stdout).endpoints as { url: string }[]).map(({ url }) => url),
    [dataOf(opened.stdout).url],
  );

  const wrote = stack.requests
    .slice(before)
    .filter(({ argv }) => ['run', 'rm', 'start', 'stop', 'create'].includes(argv[0]));

  assertEquals(wrote, []);
});
