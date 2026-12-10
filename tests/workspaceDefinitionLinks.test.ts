import { assert, assertEquals, assertStringIncludes } from '@std/assert';
import { join } from '@std/path';
import type { ProcessRequest } from '@/infrastructure/process/request.ts';
import { fakeStack } from './helpers/fakeDocker.ts';
import {
  composeText,
  createNestedRepositoryProject,
  createProject,
  envelope,
  runAce,
  withRealGit,
} from './helpers/derivedProject.ts';

const ace = (cwd: string, ...args: string[]) =>
  runAce({ args: [...args, '--json'], cwd, runner: withRealGit(fakeStack().runner) });

const isLink = async (path: string) => (await Deno.lstat(path)).isSymlink;

const exists = (path: string) =>
  Deno.lstat(path).then(
    () => true,
    () => false,
  );

// A project of each kind whose workspaces get the definition files from Ace: a folder one, and one
// with a declared repository below the project folder.
const kinds = {
  folder: createProject,
  declared: createNestedRepositoryProject,
};

type Kind = keyof typeof kinds;

// The project's ace.yaml starts naming a second Compose file.
async function nameLater(project: string): Promise<void> {
  const manifest = join(project, 'ace.yaml');
  const text = await Deno.readTextFile(manifest);

  await Deno.writeTextFile(join(project, 'extra.yaml'), 'services: {}\n');
  await Deno.writeTextFile(
    manifest,
    text.replace('files: [compose.yaml]', 'files: [compose.yaml, extra.yaml]'),
  );
}

async function withWorkspace(kind: Kind, name: string) {
  const { base, project } = await kinds[kind](`links-${name}-${kind}`);
  const workspace = join(base, 'shop-workspaces', 'feature');
  const created = await ace(project, 'workspace', 'create', 'feature');

  assertEquals(created.code, 0, created.stdout);

  return { base, project, workspace };
}

const remove = (project: string) =>
  ace(project, 'workspace', 'remove', 'feature', '--yes', '--delete-data');

async function definitions(folder: string): Promise<string[]> {
  return [
    await Deno.readTextFile(join(folder, 'ace.yaml')),
    await Deno.readTextFile(join(folder, 'compose.yaml')),
  ];
}

async function change(project: string): Promise<void> {
  for (const file of ['ace.yaml', 'compose.yaml']) {
    const text = await Deno.readTextFile(join(project, file));

    await Deno.writeTextFile(join(project, file), `${text}\n# changed later\n`);
  }
}

for (const kind of Object.keys(kinds) as Kind[]) {
  Deno.test(`a ${kind} workspace links the definition files and follows them`, async () => {
    const { project, workspace } = await withWorkspace(kind, 'follows');

    for (const file of ['ace.yaml', 'compose.yaml']) {
      assertEquals(await isLink(join(workspace, file)), true, file);
      assertEquals(await Deno.readLink(join(workspace, file)), `../../shop/${file}`);
    }

    await change(project);

    assertEquals(await definitions(workspace), await definitions(project));

    const removed = await remove(project);

    assertEquals(removed.code, 0, removed.stdout);
    assertEquals(await exists(workspace), false);
  });

  Deno.test(`removing a ${kind} workspace deletes the links, not the files`, async () => {
    const { project, workspace } = await withWorkspace(kind, 'deletes');
    const before = await definitions(project);

    assertEquals(await isLink(join(workspace, 'compose.yaml')), true);
    assertEquals((await remove(project)).code, 0);
    assertEquals(await definitions(project), before);
  });

  Deno.test(`Compose reads a ${kind} workspace's files from the workspace`, async () => {
    const { project, workspace } = await withWorkspace(kind, 'compose');
    const stack = fakeStack();
    const composed: ProcessRequest[] = [];
    const real = withRealGit(stack.runner);

    const up = await runAce({
      args: ['up', '-w', 'feature', '--json'],
      cwd: project,
      runner: {
        run: (request) => {
          if (request.argv.includes('--project-directory')) {
            composed.push(request);
          }

          return real.run(request);
        },
      },
    });

    assertEquals(up.code, 0, up.stdout);

    const { argv, cwd } = composed[0];
    const after = (flag: string) => argv[argv.indexOf(flag) + 1];

    assertEquals(after('-f'), join(workspace, 'compose.yaml'));
    assertEquals(after('--project-directory'), workspace);
    assertEquals(cwd, workspace);
  });

  Deno.test(`where links are refused a ${kind} workspace gets copies and says so`, async () => {
    const { base, project } = await kinds[kind](`links-refused-${kind}`);
    const workspace = join(base, 'shop-workspaces', 'feature');
    const { symlink } = Deno;

    for (const Refusal of [Deno.errors.PermissionDenied, Deno.errors.NotSupported]) {
      Deno.symlink = () => Promise.reject(new Refusal('no links here'));

      try {
        // Without --json, which shows no notice.
        const created = await runAce({
          args: ['workspace', 'create', 'feature'],
          cwd: project,
          runner: withRealGit(fakeStack().runner),
        });

        assertEquals(created.code, 0, created.stderr);
        assertEquals(created.stderr.match(/copies of the project's/g)?.length, 1, created.stderr);
      } finally {
        Deno.symlink = symlink;
      }

      assertEquals(await isLink(join(workspace, 'compose.yaml')), false);
      assertEquals(await Deno.readTextFile(join(workspace, 'compose.yaml')), composeText);

      // As before: a copy that no longer matches the project's file counts as the user's work.
      await change(project);

      const refused = await remove(project);

      assertStringIncludes(refused.stdout, 'workspace_dirty');

      for (const file of ['ace.yaml', 'compose.yaml']) {
        await Deno.copyFile(join(project, file), join(workspace, file));
      }

      assertEquals((await remove(project)).code, 0);
      await Deno.writeTextFile(join(project, 'compose.yaml'), composeText);
    }
  });

  Deno.test(`a file put in place of a link in a ${kind} workspace is the user's`, async () => {
    const { project, workspace } = await withWorkspace(kind, 'replaced');
    const own = join(workspace, 'compose.yaml');
    const mine = `${composeText}\n# mine\n`;

    await Deno.remove(own);
    await Deno.writeTextFile(own, mine);

    assertEquals((await ace(project, 'up', '-w', 'feature')).code, 0);
    assertEquals(await isLink(own), false);
    assertEquals(await Deno.readTextFile(own), mine);
    assertEquals((await ace(project, 'down', '-w', 'feature')).code, 0);

    assertStringIncludes((await remove(project)).stdout, 'workspace_dirty');

    await Deno.writeTextFile(own, composeText);

    assertEquals((await remove(project)).code, 0);
  });

  Deno.test(`a link of the user's own in a ${kind} workspace is theirs too`, async () => {
    const { base, project, workspace } = await withWorkspace(kind, 'own-link');
    const own = join(workspace, 'compose.yaml');
    const elsewhere = join(base, 'other-compose.yaml');

    await Deno.writeTextFile(elsewhere, composeText);
    await Deno.remove(own);
    await Deno.symlink(elsewhere, own);

    // As before this change: a definition file that leads out of the workspace is refused.
    assertStringIncludes((await remove(project)).stdout, 'definition_path_invalid');
    assertEquals(await isLink(own), true);
    assertEquals(await Deno.readTextFile(elsewhere), composeText);
  });
}

Deno.test('copies an earlier Ace made stay copies', async () => {
  const { project, workspace } = await withWorkspace('declared', 'old');

  for (const file of ['ace.yaml', 'compose.yaml']) {
    await Deno.remove(join(workspace, file));
    await Deno.copyFile(join(project, file), join(workspace, file));
  }

  assertEquals((await ace(project, 'up', '-w', 'feature')).code, 0);
  assertEquals(await isLink(join(workspace, 'ace.yaml')), false);
  assertEquals(await isLink(join(workspace, 'compose.yaml')), false);
  assertEquals((await remove(project)).code, 0);
});

Deno.test('Compose environment files are copied, not linked', async () => {
  const { base, project } = await createProject('links-envfile');
  const manifest = await Deno.readTextFile(join(project, 'ace.yaml'));

  await Deno.writeTextFile(
    join(project, 'ace.yaml'),
    manifest.replace(
      'files: [compose.yaml]',
      'files: [compose.yaml], environmentFiles: [stack.env]',
    ),
  );

  await Deno.writeTextFile(join(project, 'stack.env'), 'A=1\n');

  assertEquals((await ace(project, 'workspace', 'create', 'feature')).code, 0);

  const copy = join(base, 'shop-workspaces', 'feature', 'stack.env');

  assertEquals(await isLink(copy), false);
  assertEquals(await Deno.readTextFile(copy), 'A=1\n');
});

Deno.test('links keep working when the project and its workspaces move together', async () => {
  const { base } = await withWorkspace('declared', 'moved');
  const moved = `${base}-elsewhere`;

  await Deno.remove(moved, { recursive: true }).catch(() => {});
  await Deno.rename(base, moved);

  const up = await ace(join(moved, 'shop'), 'up', '-w', 'feature');

  assertEquals(up.code, 0, up.stdout);

  const inside = await ace(join(moved, 'shop-workspaces', 'feature'), 'status');

  assertEquals(envelope(inside.stdout).workspace, 'feature', inside.stdout);
});

Deno.test('after the project folder is renamed, -w points the links at it again', async () => {
  const { base, project, workspace } = await withWorkspace('declared', 'renamed');
  const renamed = join(base, 'store');

  await Deno.rename(project, renamed);

  const up = await ace(renamed, 'up', '-w', 'feature');

  assertEquals(up.code, 0, up.stdout);
  assertEquals(await Deno.readLink(join(workspace, 'compose.yaml')), '../../store/compose.yaml');
  assert((await remove(renamed)).code === 0);
});

Deno.test('a renamed project removes its workspace without starting it first', async () => {
  const { base, project, workspace } = await withWorkspace('declared', 'renamed-remove');
  const renamed = join(base, 'store');

  await Deno.rename(project, renamed);

  const removed = await remove(renamed);

  assertEquals(removed.code, 0, removed.stdout);
  assertEquals(await exists(workspace), false);
});

Deno.test('a Compose file the project no longer names does not keep the workspace', async () => {
  const { project } = await withWorkspace('declared', 'dropped');
  const manifest = await Deno.readTextFile(join(project, 'ace.yaml'));

  await Deno.rename(join(project, 'compose.yaml'), join(project, 'stack.yaml'));
  await Deno.writeTextFile(
    join(project, 'ace.yaml'),
    manifest.replace('files: [compose.yaml]', 'files: [stack.yaml]'),
  );

  const removed = await remove(project);

  assertEquals(removed.code, 0, removed.stdout);
});

for (const kind of Object.keys(kinds) as Kind[]) {
  for (const command of ['up', 'down']) {
    Deno.test(`${command} links the Compose file named after a ${kind} workspace`, async () => {
      const { project, workspace } = await withWorkspace(kind, `later-${command}`);

      await nameLater(project);

      const ran = await ace(project, command, '-w', 'feature');

      assertEquals(ran.code, 0, ran.stdout);
      assertEquals(await Deno.readLink(join(workspace, 'extra.yaml')), '../../shop/extra.yaml');
      assertEquals((await remove(project)).code, 0);
      assertEquals(await Deno.readTextFile(join(project, 'extra.yaml')), 'services: {}\n');
    });
  }

  Deno.test(`a file of the user's where a later one goes stays in a ${kind} one`, async () => {
    const { project, workspace } = await withWorkspace(kind, 'later-mine');
    const own = join(workspace, 'extra.yaml');

    await Deno.writeTextFile(own, '# mine\n');
    await nameLater(project);

    for (const command of ['up', 'down']) {
      assertEquals((await ace(project, command, '-w', 'feature')).code, 0, command);
      assertEquals(await isLink(own), false, command);
      assertEquals(await Deno.readTextFile(own), '# mine\n', command);
    }
  });

  Deno.test(`where links are refused up copies the later file into a ${kind} one`, async () => {
    const { project, workspace } = await withWorkspace(kind, 'later-refused');
    const { symlink } = Deno;

    await nameLater(project);
    Deno.symlink = () => Promise.reject(new Deno.errors.NotSupported('no links here'));

    try {
      const up = await runAce({
        args: ['up', '-w', 'feature'],
        cwd: project,
        runner: withRealGit(fakeStack().runner),
      });

      assertEquals(up.code, 0, up.stderr);
      assertEquals(up.stderr.match(/copies of the project's/g)?.length, 1, up.stderr);
    } finally {
      Deno.symlink = symlink;
    }

    assertEquals(await isLink(join(workspace, 'extra.yaml')), false);
    assertEquals(await Deno.readTextFile(join(workspace, 'extra.yaml')), 'services: {}\n');
  });
}
