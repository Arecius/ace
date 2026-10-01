import { assert, assertEquals } from '@std/assert';
import { join } from '@std/path';
import { succeed } from '@/core/operation.ts';
import { createCompose } from '@/infrastructure/compose.ts';
import { createDocker, createDockerInspection } from '@/infrastructure/docker.ts';
import { createGit } from '@/infrastructure/git.ts';
import {
  createProcessRunner,
  type ProcessOutcome,
  type ProcessRequest,
  type ProcessRunner,
} from '@/infrastructure/process.ts';
import { createState, type ProcessProbe } from '@/infrastructure/state.ts';
import type { Trace } from '@/infrastructure/trace.ts';
import { loadProject } from '@/projects/load.ts';
import { createUp } from '@/stacks/operations/up.ts';
import type { Installation, Registry, Workspace } from '@/workspaces/schemas.ts';

const testRoot = '/private/tmp/ace-tests';
const pastInstant = '2026-01-01T00:00:00.000Z';

async function temporaryRoot(prefix: string): Promise<string> {
  await Deno.mkdir(testRoot, { recursive: true });

  return Deno.makeTempDir({ dir: testRoot, prefix: `p5-lock-${prefix}-` });
}

// ── stale-lock takeover ─────────────────────────────────────────────

function lockState(
  directory: string,
  verdict: 'alive' | 'absent',
  probed: number[],
  staleAfterMs = 200,
) {
  const processProbe: ProcessProbe = (pid) => {
    probed.push(pid);

    return Promise.resolve(verdict);
  };

  return createState(directory, {
    lockConfig: { lockWaitMs: 150, lockBackoffMs: 20, heartbeatMs: 40, staleAfterMs },
    processProbe,
  });
}

async function writeOwner(
  directory: string,
  overrides: Record<string, unknown> = {},
): Promise<string> {
  const path = join(directory, 'locks', 'registry');

  const text = `${JSON.stringify({
    host: Deno.hostname(),
    pid: 999_999,
    processStart: null,
    operationId: 'crashed',
    token: crypto.randomUUID(),
    acquiredAt: pastInstant,
    heartbeatAt: pastInstant,
    ...overrides,
  })}\n`;

  await Deno.mkdir(path, { recursive: true });
  await Deno.writeTextFile(join(path, 'owner.json'), text);

  return text;
}

async function ownerText(directory: string): Promise<string | null> {
  try {
    return await Deno.readTextFile(join(directory, 'locks', 'registry', 'owner.json'));
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) {
      return null;
    }

    throw error;
  }
}

Deno.test('a live same-host owner is never reclaimed, even with a stale heartbeat', async () => {
  const root = await temporaryRoot('live');
  const probed: number[] = [];

  try {
    const text = await writeOwner(root);
    const result = await lockState(root, 'alive', probed).update('waiter', () => succeed(null));

    assertEquals(result, { success: false, errors: ['operation_busy'] });
    assert(probed.includes(999_999));
    assertEquals(await ownerText(root), text);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('a dead same-host owner with a stale heartbeat is reclaimed', async () => {
  const root = await temporaryRoot('dead');
  const probed: number[] = [];

  try {
    await writeOwner(root);
    const result = await lockState(root, 'absent', probed).update('reclaimer', () => succeed(7));

    assertEquals(result, { success: true, data: 7, errors: [] });
    assert(probed.includes(999_999));
    assertEquals(await ownerText(root), null);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('a dead owner with a fresh heartbeat is not reclaimed until it goes stale', async () => {
  const root = await temporaryRoot('fresh');
  const probed: number[] = [];
  const staleAfterMs = 400;

  try {
    const beat = new Date().toISOString();
    const text = await writeOwner(root, { acquiredAt: beat, heartbeatAt: beat });
    const state = lockState(root, 'absent', probed, staleAfterMs);

    const early = await state.update('early', () => succeed(null));

    assertEquals(early, { success: false, errors: ['operation_busy'] });
    assertEquals(await ownerText(root), text);

    await new Promise((resolve) => {
      setTimeout(resolve, staleAfterMs - (Date.now() - Date.parse(beat)));
    });

    const late = await state.update('late', () => succeed('taken'));

    assertEquals(late, { success: true, data: 'taken', errors: [] });
    assert(probed.includes(999_999));
    assertEquals(await ownerText(root), null);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('a stale lock from another host is reported, never reclaimed or probed', async () => {
  const root = await temporaryRoot('foreign');
  const probed: number[] = [];

  try {
    const text = await writeOwner(root, { host: 'other-host.invalid' });
    const result = await lockState(root, 'absent', probed).update('waiter', () => succeed(null));

    assertEquals(result, {
      success: false,
      errors: ['operation_busy', 'lock_foreign_host:other-host.invalid'],
    });

    assertEquals(probed, []);
    assertEquals(await ownerText(root), text);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

// ── Stacks.Up operation pointer ─────────────────────────────────────

const manifestYaml = `schemaVersion: 1
project:
  id: pointer-fixture
compose:
  files: [compose.yaml]
defaults:
  services: [web]
`;

const composeYaml = `services:
  web:
    image: nginx@sha256:a8b39bd9cf0f83869a2162827a0caf6137ddf759d50a171451b335cecc87d236
`;

function outcome(overrides: Partial<ProcessOutcome> = {}): ProcessOutcome {
  return {
    exitCode: 0,
    signal: null,
    timedOut: false,
    cancelled: false,
    stdout: '',
    stderr: '',
    truncated: false,
    ...overrides,
  };
}

async function upFixture(name: string) {
  const root = await temporaryRoot(name);
  const projectRoot = join(root, 'project');
  const stateDirectory = join(root, 'state');
  await Deno.mkdir(projectRoot, { recursive: true });
  await Deno.mkdir(stateDirectory, { recursive: true });
  await Deno.writeTextFile(join(projectRoot, 'ace.yaml'), manifestYaml);
  await Deno.writeTextFile(join(projectRoot, 'compose.yaml'), composeYaml);

  const loaded = await loadProject(join(projectRoot, 'ace.yaml'));
  assert(loaded.success, JSON.stringify(loaded));
  const project = loaded.data;

  const installation: Installation = {
    id: crypto.randomUUID(),
    projectId: 'pointer-fixture',
    primaryManifest: project.manifestPath,
    primaryRoot: project.root,
    registeredAt: new Date().toISOString(),
  };

  const workspace: Workspace = {
    id: crypto.randomUUID(),
    installationId: installation.id,
    name: 'default',
    root: projectRoot,
    composeProject: 'ace-pointer-fixture-default-abcd1234',
    selectedServices: ['web'],
    profiles: [],
    repositories: {},
    definitionHash: project.hash,
    state: 'ready',
    resources: [],
    activeOperationId: null,
    lastOperationId: 'earlier-operation',
  };

  const registry: Registry = {
    schemaVersion: 1,
    revision: 1,
    installations: { [installation.id]: installation },
    workspaces: { [workspace.id]: workspace },
    reservations: [],
  };

  await Deno.writeTextFile(join(stateDirectory, 'registry.json'), JSON.stringify(registry));

  return { root, stateDirectory, project, installation, workspace };
}

type UpFixture = Awaited<ReturnType<typeof upFixture>>;

async function recordedWorkspace(fx: UpFixture): Promise<Workspace> {
  const registry = JSON.parse(await Deno.readTextFile(join(fx.stateDirectory, 'registry.json')));

  return registry.workspaces[fx.workspace.id];
}

// The Compose subcommand after the shared -f/--project-* prefix.
function composeVerb(argv: string[]): string {
  let index = 1;

  while (index < argv.length && argv[index].startsWith('-')) {
    index += 2;
  }

  return argv[index];
}

function upHarness(fx: UpFixture, startExitCode: number) {
  const pointers: Array<Pick<Workspace, 'activeOperationId' | 'lastOperationId'>> = [];

  const ownership = {
    'dev.ace.managed': 'true',
    'dev.ace.installation': fx.installation.id,
    'dev.ace.workspace': fx.workspace.id,
    'dev.ace.project': 'pointer-fixture',
    'com.docker.compose.service': 'web',
  };

  const respond = async ({ argv }: ProcessRequest): Promise<ProcessOutcome> => {
    if (argv[0] === 'compose') {
      const verb = composeVerb(argv);

      if (verb === 'config') {
        return outcome({
          stdout: JSON.stringify({
            services: {
              web: {
                image:
                  'nginx@sha256:a8b39bd9cf0f83869a2162827a0caf6137ddf759d50a171451b335cecc87d236',
              },
            },
          }),
        });
      }

      if (verb === 'up') {
        const { activeOperationId, lastOperationId } = await recordedWorkspace(fx);
        pointers.push({ activeOperationId, lastOperationId });

        return outcome({ exitCode: startExitCode });
      }

      return outcome();
    }

    if (argv[0] === 'ps') {
      return outcome({ stdout: 'cid-web\n' });
    }

    if (argv[1] === 'inspect' && argv[2] === 'cid-web') {
      return outcome({
        stdout: JSON.stringify([
          {
            Id: 'cid-web',
            Config: { Labels: ownership },
            State: { Status: 'running', ExitCode: 0 },
          },
        ]),
      });
    }

    return outcome({
      exitCode: 1,
      stderr: `Error response from daemon: No such object: ${argv[2]}`,
    });
  };

  const runner: ProcessRunner = {
    run: async (request) => succeed(await respond(request)),
  };

  const trace: Trace = {
    invocationId: crypto.randomUUID(),
    projectId: 'pointer-fixture',
    workspaceId: fx.workspace.id,
    report: {},
    emit: () => {},
    output: () => {},
  };

  const { signal } = new AbortController();
  const state = createState(fx.stateDirectory);
  const compose = createCompose({ runner, signal, stateDirectory: fx.stateDirectory, trace });
  const docker = createDocker({ runner, signal });
  const inspection = createDockerInspection({ docker, signal });

  return {
    pointers,
    trace,
    state,
    Up: createUp({ state, compose, docker, inspection, trace, signal }),
  };
}

Deno.test(
  'Stacks.Up points the workspace at its journal while starting, then clears it',
  async () => {
    const fx = await upFixture('up-ok');

    try {
      const { Up, pointers, trace, state } = upHarness(fx, 0);

      const result = await Up.execute({
        project: fx.project,
        workspace: fx.workspace,
        services: [],
      });

      assert(result.success, JSON.stringify(result));
      assertEquals(pointers, [
        { activeOperationId: trace.invocationId, lastOperationId: 'earlier-operation' },
      ]);

      const after = await recordedWorkspace(fx);

      assertEquals(
        [after.activeOperationId, after.lastOperationId, after.state],
        [null, trace.invocationId, 'ready'],
      );

      const journal = await state.replay(trace.invocationId);
      assert(journal.success && journal.data.some((record) => record.step === 'start'));
    } finally {
      await Deno.remove(fx.root, { recursive: true });
    }
  },
);

Deno.test('Stacks.Up clears its pointer when the start step fails', async () => {
  const fx = await upFixture('up-fail');

  try {
    const { Up, pointers, trace, state } = upHarness(fx, 1);
    const result = await Up.execute({ project: fx.project, workspace: fx.workspace, services: [] });

    assertEquals(result.success ? [] : result.errors, ['compose_failed']);
    assertEquals(pointers, [
      { activeOperationId: trace.invocationId, lastOperationId: 'earlier-operation' },
    ]);

    const after = await recordedWorkspace(fx);

    assertEquals(
      [after.activeOperationId, after.lastOperationId, after.state],
      [null, trace.invocationId, 'ready'],
    );

    const journal = await state.replay(trace.invocationId);

    assert(
      journal.success &&
        journal.data.some((record) => record.step === 'start' && record.outcome === 'failed'),
    );
  } finally {
    await Deno.remove(fx.root, { recursive: true });
  }
});

// ── Git.removeWorktree ──────────────────────────────────────────────

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { code, stdout, stderr } = await new Deno.Command('git', {
    args: ['-c', 'user.name=Ace Test', '-c', 'user.email=ace@test.invalid', ...args],
    cwd,
    stdout: 'piped',
    stderr: 'piped',
  }).output();

  const decoded = new TextDecoder().decode(stdout);
  assertEquals(code, 0, new TextDecoder().decode(stderr));

  return decoded;
}

async function exists(path: string): Promise<boolean> {
  try {
    await Deno.lstat(path);

    return true;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) {
      return false;
    }

    throw error;
  }
}

Deno.test(
  'Git.removeWorktree removes a clean worktree and refuses a dirty one without force',
  async () => {
    const root = await temporaryRoot('worktree');
    const primary = join(root, 'primary');
    const clean = join(root, 'clean');
    const dirty = join(root, 'dirty');

    try {
      await Deno.mkdir(primary);
      await git(primary, 'init', '--quiet', '--initial-branch=main');
      await Deno.writeTextFile(join(primary, 'README.md'), 'fixture\n');
      await git(primary, 'add', 'README.md');
      await git(primary, 'commit', '--quiet', '-m', 'initial');
      await git(primary, 'worktree', 'add', '--quiet', '-b', 'clean', clean);
      await git(primary, 'worktree', 'add', '--quiet', '-b', 'dirty', dirty);
      await Deno.writeTextFile(join(dirty, 'scratch.txt'), 'untracked\n');

      const Git = createGit({
        runner: createProcessRunner(),
        signal: new AbortController().signal,
      });

      assertEquals(await Git.removeWorktree(primary, clean), {
        success: true,
        data: undefined,
        errors: [],
      });

      assertEquals(await exists(clean), false);

      assertEquals(await Git.removeWorktree(primary, dirty), {
        success: false,
        errors: ['git_failed'],
      });

      assertEquals(await Deno.readTextFile(join(dirty, 'scratch.txt')), 'untracked\n');

      assertEquals(await Git.removeWorktree(primary, 'relative/path'), {
        success: false,
        errors: ['repository_path_invalid'],
      });

      assertEquals(await Git.removeWorktree(primary, dirty, { force: true }), {
        success: true,
        data: undefined,
        errors: [],
      });

      assertEquals(await exists(dirty), false);

      const listed = await git(primary, 'worktree', 'list', '--porcelain');
      assertEquals(listed.includes(clean) || listed.includes(dirty), false);
      // Branches are preserved; only the checkouts go.
      assert((await git(primary, 'branch', '--list', 'clean', 'dirty')).includes('dirty'));
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  },
);
