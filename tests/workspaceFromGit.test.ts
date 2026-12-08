import { assert, assertEquals, assertStringIncludes } from '@std/assert';
import { join } from '@std/path';
import { fakeStack } from './helpers/fakeDocker.ts';
import {
  createNestedRepositoryProject,
  createProject,
  envelope,
  git,
  manifestText,
  runAce,
  withRealGit,
} from './helpers/derivedProject.ts';

const exists = (path: string) =>
  Deno.stat(path).then(
    () => true,
    () => false,
  );

const ace = (cwd: string, ...args: string[]) =>
  runAce({ args: [...args, '--json'], cwd, runner: withRealGit(fakeStack().runner) });

const markerOf = (workspace: string) => join(workspace, '.ace', 'workspace.json');

// A committed project that declares no repository, with the workspace `feature`.
async function ownCheckout(name: string) {
  const { base, project } = await createProject(name);

  await Deno.writeTextFile(join(project, 'ace.yaml'), manifestText());
  await git(project, 'init', '-q', '-b', 'main');
  await git(project, 'add', '.');
  await git(project, 'commit', '-q', '-m', 'init');
  await create(project);

  return { base, project, workspace: join(base, 'shop-workspaces', 'feature') };
}

// A project with one declared repository at `app/`, with the workspace `feature`.
async function declared(name: string) {
  const { base, project } = await createNestedRepositoryProject(name);

  await create(project);

  return { base, project, workspace: join(base, 'shop-workspaces', 'feature') };
}

async function create(project: string): Promise<void> {
  const created = await ace(project, 'workspace', 'create', 'feature');

  assertEquals(created.code, 0, created.stdout);
}

// A marker as an earlier Ace wrote it.
async function writeOldMarker(project: string, workspace: string): Promise<string> {
  const text = JSON.stringify({
    schemaVersion: 1,
    project: 'shop',
    workspace: 'feature',
    primaryRoot: project,
  });

  await Deno.mkdir(join(workspace, '.ace'), { recursive: true });
  await Deno.writeTextFile(markerOf(workspace), text);

  return text;
}

async function names(cwd: string): Promise<string[]> {
  const listed = await ace(cwd, 'workspace', 'list');

  assertEquals(listed.code, 0, listed.stdout);

  const data = envelope(listed.stdout).result.data as unknown as { name: string }[];

  return data.map(({ name }) => name);
}

// list, status, up, down, doctor and remove of `feature`, as run from the main checkout.
async function worksOn(project: string, workspace: string, repository = '.'): Promise<void> {
  assertEquals(await names(project), ['default', 'feature']);

  for (const command of ['status', 'up', 'down']) {
    const answered = await ace(project, command, '-w', 'feature');

    assertEquals(answered.code, 0, `${command}: ${answered.stdout}`);
    assertEquals(envelope(answered.stdout).workspace, 'feature', command);
  }

  const doctor = await ace(project, 'doctor');

  assert(!doctor.stdout.includes('workspace_marker'), doctor.stdout);

  const removed = await ace(project, 'workspace', 'remove', 'feature', '--yes', '--delete-data');

  assertEquals(removed.code, 0, removed.stdout);
  assertEquals(await exists(workspace), false);

  const registered = await git(join(project, repository), 'worktree', 'list');

  assert(!registered.includes('feature'), registered);
}

Deno.test('a workspace of a renamed project still works, with no repair step', async () => {
  const { base, project, workspace } = await ownCheckout('git-renamed');
  const renamed = join(base, 'store');

  await Deno.rename(project, renamed);

  await worksOn(renamed, workspace);
});

Deno.test('so does one of a renamed project that declares its repository', async () => {
  const { base, project, workspace } = await declared('git-renamed-declared');
  const renamed = join(base, 'store');

  await Deno.rename(project, renamed);

  await worksOn(renamed, workspace, 'app');
});

Deno.test('so does one whose project moved together with its workspaces folder', async () => {
  const { base } = await ownCheckout('git-moved');
  const moved = `${base}-elsewhere`;

  await Deno.remove(moved, { recursive: true }).catch(() => {});
  await Deno.rename(base, moved);

  await worksOn(join(moved, 'shop'), join(moved, 'shop-workspaces', 'feature'));
});

Deno.test('creating a worktree workspace writes no marker', async () => {
  const own = await ownCheckout('git-no-marker');
  const repositories = await declared('git-no-marker-declared');

  assertEquals(await exists(markerOf(own.workspace)), false);
  assertEquals(await exists(markerOf(repositories.workspace)), false);
  assertEquals(await git(own.workspace, 'status', '--porcelain'), '');
});

Deno.test('a worktree workspace is recognised with no marker, from inside it too', async () => {
  for (const make of [ownCheckout, declared]) {
    const repository = make === declared ? 'app' : '.';
    const { project, workspace } = await make(`git-unmarked-${make.name}`);

    await Deno.remove(markerOf(workspace)).catch(() => {});

    for (const folder of [workspace, join(workspace, repository)]) {
      const inside = await ace(folder, 'status');

      assertEquals(inside.code, 0, inside.stdout);
      assertEquals(envelope(inside.stdout).workspace, 'feature', folder);
    }

    await worksOn(project, workspace, repository);
  }
});

Deno.test('a marker an earlier Ace wrote is left as it is', async () => {
  const { base, project, workspace } = await ownCheckout('git-old-marker');
  const written = await writeOldMarker(project, workspace);
  const renamed = join(base, 'store');

  await Deno.rename(project, renamed);

  assertEquals(await names(renamed), ['default', 'feature']);

  const up = await ace(renamed, 'up', '-w', 'feature');

  assertEquals(up.code, 0, up.stdout);

  const doctor = await ace(renamed, 'doctor');

  assert(!doctor.stdout.includes('workspace_marker'), doctor.stdout);
  assertEquals(await Deno.readTextFile(markerOf(workspace)), written);
});

Deno.test('a worktree made by hand outside the workspaces folder is no workspace', async () => {
  const { base, project } = await ownCheckout('git-by-hand');
  const elsewhere = join(base, 'elsewhere');

  await git(project, 'worktree', 'add', '-q', '-b', 'side', elsewhere);

  assertEquals(await names(project), ['default', 'feature']);

  const inside = await ace(elsewhere, 'status');

  assertEquals(envelope(inside.stdout).workspace, 'default', inside.stdout);
});

Deno.test('a copy of a workspace folder is not a second workspace', async () => {
  const { base, project, workspace } = await ownCheckout('git-copied');
  const copy = join(base, 'shop-workspaces', 'copied');

  await Deno.mkdir(copy);
  await Deno.copyFile(join(workspace, '.git'), join(copy, '.git'));

  assertEquals(await names(project), ['default', 'feature']);
});

Deno.test('inside a workspace Git lost track of, Ace refuses and does not run it', async () => {
  const { base, project, workspace } = await ownCheckout('git-broken-inside');

  await Deno.rename(project, join(base, 'store'));

  const inside = await ace(workspace, 'up');

  assertEquals(inside.code, 3, inside.stdout);
  assertStringIncludes(inside.stdout, 'workspace_link_broken');
});

Deno.test('up -w finishes a declared workspace whose creation stopped half way', async () => {
  const { project, workspace } = await declared('git-unfinished');

  await Deno.remove(join(workspace, 'compose.yaml'));
  await Deno.remove(join(workspace, '.ace'), { recursive: true });

  const up = await ace(project, 'up', '-w', 'feature');

  assertEquals(up.code, 0, up.stdout);
  assertEquals(await exists(join(workspace, 'compose.yaml')), true);
});

Deno.test(
  'removing is the first command after a rename, and repairs the links itself',
  async () => {
    const { base, project, workspace } = await ownCheckout('git-removed-first');
    const renamed = join(base, 'store');

    await Deno.rename(project, renamed);

    const removed = await ace(renamed, 'workspace', 'remove', 'feature', '--yes', '--delete-data');

    assertEquals(removed.code, 0, removed.stdout);
    assertEquals(await exists(workspace), false);
  },
);

Deno.test('inside a workspace whose checkout Git cannot name, Ace refuses too', async () => {
  const { base, project, workspace } = await ownCheckout('git-separate');

  // The repository's Git folder kept apart: nothing in it says where the checkout is.
  await git(project, 'init', '-q', '--separate-git-dir', join(base, 'repository.git'));
  await git(project, 'worktree', 'repair', workspace);

  assertEquals(await names(project), ['default', 'feature']);

  const inside = await ace(workspace, 'up');

  assertEquals(inside.code, 3, inside.stdout);
  assertStringIncludes(inside.stdout, 'workspace_link_broken');
});

Deno.test('creating a workspace says the branch, repairing its links says what', async () => {
  const { base, project, workspace } = await ownCheckout('git-says');

  const created = await runAce({
    args: ['workspace', 'create', 'other'],
    cwd: project,
    runner: withRealGit(fakeStack().runner),
  });

  assertStringIncludes(
    created.stderr,
    `Checked out branch ace/other in ${join(base, 'shop-workspaces', 'other')}`,
  );

  const renamed = join(base, 'store');

  await Deno.rename(project, renamed);

  const status = await runAce({
    args: ['status', '-w', 'feature'],
    cwd: renamed,
    runner: withRealGit(fakeStack().runner),
  });

  assertStringIncludes(
    status.stderr,
    `Repaired the links a move of the project broke: ${workspace}`,
  );
});
