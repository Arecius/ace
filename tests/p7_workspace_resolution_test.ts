import { assert, assertEquals } from '@std/assert';
import { join } from '@std/path';

import { succeed, type OperationResult } from '@/core/operation.ts';
import { runCli } from '@/cli/run.ts';
import type { ProcessOutcome, ProcessRequest, ProcessRunner } from '@/infrastructure/process.ts';

const testRoot = '/private/tmp/ace-tests';

// ── Fixture: project A (workspaces w1 and w2) and project B (workspace w3), all registered ──

type Fixture = {
  root: string;
  stateDirectory: string;
  projectA: { root: string; installationId: string };
  projectB: { root: string; installationId: string };
  checkouts: { w1: string; w2: string; w3: string };
};

type RegistryFile = {
  installations: Record<string, { id: string; projectId: string }>;
  workspaces: Record<string, unknown>;
  [key: string]: unknown;
};

async function writeProject(root: string, id: string): Promise<string> {
  await Deno.mkdir(root, { recursive: true });
  await Deno.writeTextFile(
    join(root, 'ace.yaml'),
    [
      'schemaVersion: 1',
      `project: { id: ${id} }`,
      'compose: { files: [compose.yaml] }',
      'defaults: { services: [web] }',
    ].join('\n'),
  );

  await Deno.writeTextFile(
    join(root, 'compose.yaml'),
    ['services:', '  web:', '    image: nginx', ''].join('\n'),
  );

  return join(root, 'ace.yaml');
}

async function fixture(name: string): Promise<Fixture> {
  await Deno.mkdir(testRoot, { recursive: true });
  const root = await Deno.makeTempDir({ dir: testRoot, prefix: `p7-${name}-` });
  const stateDirectory = join(root, 'state');
  const projectARoot = join(root, 'project-a');
  const projectBRoot = join(root, 'project-b');

  await Deno.mkdir(stateDirectory, { recursive: true });

  for (const [projectRoot, id] of [
    [projectARoot, 'project-a'],
    [projectBRoot, 'project-b'],
  ]) {
    const manifest = await writeProject(projectRoot, id);

    const code = await runCli({
      args: ['project', 'register', manifest, '--json'],
      cwd: projectRoot,
      environment: {},
      stateDirectory,
      stdout: () => {},
      stderr: () => {},
    });

    assertEquals(code, 0, `registering ${id}`);
  }

  const registry = await readRegistry(stateDirectory);
  const installations = Object.values(registry.installations);
  const installationA = installations.find((entry) => entry.projectId === 'project-a');
  const installationB = installations.find((entry) => entry.projectId === 'project-b');

  assert(installationA && installationB, 'both projects must be registered');

  const checkouts = {
    w1: join(root, 'workspaces', 'w1'),
    w2: join(root, 'workspaces', 'w2'),
    w3: join(root, 'workspaces', 'w3'),
  };

  const seeds: [keyof typeof checkouts, string, string, string][] = [
    ['w1', installationA.id, projectARoot, '0001'],
    ['w2', installationA.id, projectARoot, '0002'],
    ['w3', installationB.id, projectBRoot, '0003'],
  ];

  const workspaces: Record<string, unknown> = {};

  for (const [workspaceName, installationId, projectRoot, suffix] of seeds) {
    const checkout = checkouts[workspaceName];
    const id = `00000000-0000-4000-8000-00000000${suffix}`;

    // A named workspace resolves its definition from its own checkout.
    await Deno.mkdir(checkout, { recursive: true });
    await Deno.copyFile(join(projectRoot, 'ace.yaml'), join(checkout, 'ace.yaml'));
    await Deno.copyFile(join(projectRoot, 'compose.yaml'), join(checkout, 'compose.yaml'));

    workspaces[id] = {
      id,
      installationId,
      name: workspaceName,
      root: checkout,
      composeProject: `ace-${workspaceName}`,
      selectedServices: ['web'],
      profiles: [],
      repositories: {},
      definitionHash: 'sha256:fixture',
      state: 'ready',
      resources: [],
      activeOperationId: null,
      lastOperationId: null,
    };
  }

  await Deno.writeTextFile(
    join(stateDirectory, 'registry.json'),
    JSON.stringify({ ...registry, workspaces }),
  );

  return {
    root,
    stateDirectory,
    projectA: { root: projectARoot, installationId: installationA.id },
    projectB: { root: projectBRoot, installationId: installationB.id },
    checkouts,
  };
}

async function readRegistry(stateDirectory: string): Promise<RegistryFile> {
  return JSON.parse(await Deno.readTextFile(join(stateDirectory, 'registry.json')));
}

// ── Fake Docker: every inspect finds a container, so Up stops at the ownership check and the
// error names the compose project it was about to start. ──

function outcome(stdout = ''): OperationResult<ProcessOutcome> {
  return succeed({
    exitCode: 0,
    signal: null,
    timedOut: false,
    cancelled: false,
    stdout,
    stderr: '',
    truncated: false,
  });
}

async function ace(
  fx: Fixture,
  args: string[],
  cwd: string,
): Promise<{ code: number; envelope: Record<string, unknown>; requests: ProcessRequest[] }> {
  const requests: ProcessRequest[] = [];
  let stdout = '';

  const runner: ProcessRunner = {
    run(request: ProcessRequest): Promise<OperationResult<ProcessOutcome>> {
      requests.push(request);

      if (request.argv.includes('config') && request.argv.includes('--format')) {
        return Promise.resolve(
          outcome(JSON.stringify({ services: { web: { image: 'nginx' } }, volumes: {} })),
        );
      }

      if (request.argv.includes('inspect')) {
        return Promise.resolve(outcome(JSON.stringify([{ Id: 'c1', Name: 'c1' }])));
      }

      return Promise.resolve(outcome());
    },
  };

  const code = await runCli({
    args,
    cwd,
    environment: {},
    stateDirectory: fx.stateDirectory,
    stdout: (text) => {
      stdout += text;
    },
    stderr: () => {},
    runner,
  });

  return { code, envelope: JSON.parse(stdout.split('\n').filter(Boolean)[0]), requests };
}

const conflict = (composeProject: string) => ({
  success: false,
  errors: [`foreign_resource_conflict:container:${composeProject}-web-1`],
});

// ── Tests ──

Deno.test(
  'p7: neutral cwd fails project_required with zero calls and no state change',
  async () => {
    const fx = await fixture('neutral');

    try {
      const before = await Deno.readTextFile(join(fx.stateDirectory, 'registry.json'));

      for (const args of [
        ['up', '--json'],
        ['up', '-w', 'w1', '--json'],
        ['stack', 'up', '--json'],
      ]) {
        const { code, envelope, requests } = await ace(fx, args, fx.root);

        assertEquals(code, 2, args.join(' '));
        assertEquals(
          envelope.result,
          { success: false, errors: ['project_required'] },
          args.join(' '),
        );

        assertEquals(requests.length, 0, args.join(' '));
      }

      assertEquals(await Deno.readTextFile(join(fx.stateDirectory, 'registry.json')), before);
    } finally {
      await Deno.remove(fx.root, { recursive: true });
    }
  },
);

Deno.test('p7: cwd inside a workspace selects exactly that workspace, not the first', async () => {
  const fx = await fixture('exact-workspace');

  try {
    const fromW2 = await ace(fx, ['up', '--json'], fx.checkouts.w2);

    assertEquals(fromW2.code, 3);
    assertEquals(fromW2.envelope.operation, 'CLI.Up');
    assertEquals(fromW2.envelope.result, conflict('ace-w2'));

    const nested = join(fx.checkouts.w1, 'src', 'deep');

    await Deno.mkdir(nested, { recursive: true });

    const fromW1 = await ace(fx, ['up', '--json'], nested);

    assertEquals(fromW1.code, 3);
    assertEquals(fromW1.envelope.result, conflict('ace-w1'));
  } finally {
    await Deno.remove(fx.root, { recursive: true });
  }
});

Deno.test('p7: cwd selects the project whose workspace it is inside', async () => {
  const fx = await fixture('project-from-workspace');

  try {
    const fromB = await ace(fx, ['stack', 'status', '--json'], fx.checkouts.w3);

    assertEquals(fromB.code, 0, JSON.stringify(fromB.envelope));
    assertEquals(fromB.envelope.operation, 'Stacks.Status');
    assertEquals(fromB.envelope.projectId, 'project-b');
    assertEquals(fromB.envelope.installationId, fx.projectB.installationId);
    assertEquals(fromB.envelope.workspace, 'w3');

    const fromA = await ace(fx, ['stack', 'status', '--json'], fx.checkouts.w1);

    assertEquals(fromA.code, 0, JSON.stringify(fromA.envelope));
    assertEquals(fromA.envelope.projectId, 'project-a');
    assertEquals(fromA.envelope.installationId, fx.projectA.installationId);
    assertEquals(fromA.envelope.workspace, 'w1');
  } finally {
    await Deno.remove(fx.root, { recursive: true });
  }
});

Deno.test('p7: -w picks a workspace inside the cwd project only', async () => {
  const fx = await fixture('named-within-project');

  try {
    // From w2's checkout, -w w1 selects project A's w1.
    const sibling = await ace(fx, ['up', '-w', 'w1', '--json'], fx.checkouts.w2);

    assertEquals(sibling.code, 3);
    assertEquals(sibling.envelope.result, conflict('ace-w1'));

    // w3 belongs to project B: from project A it does not exist, so `up -w w3` goes to the
    // create path, which stops at host inspection and never touches B's workspace.
    const before = await readRegistry(fx.stateDirectory);
    const other = await ace(fx, ['up', '-w', 'w3', '--json'], fx.projectA.root);

    assertEquals(other.code, 4);
    assertEquals(other.envelope.result, { success: false, errors: ['docker_output_invalid'] });
    assertEquals(await readRegistry(fx.stateDirectory), before);
  } finally {
    await Deno.remove(fx.root, { recursive: true });
  }
});

Deno.test(
  'p7: a stale workspace marker selects nothing and does not fall back to a project',
  async () => {
    const fx = await fixture('stale-marker');

    try {
      // fx.root has no ace.yaml; its marker names a workspace that is not registered.
      await Deno.mkdir(join(fx.root, '.ace'), { recursive: true });
      await Deno.writeTextFile(
        join(fx.root, '.ace', 'workspace.json'),
        JSON.stringify({
          schemaVersion: 1,
          installationId: fx.projectA.installationId,
          workspaceId: crypto.randomUUID(),
        }),
      );

      const { code, envelope, requests } = await ace(fx, ['stack', 'up', '--json'], fx.root);

      assertEquals(code, 2);
      assertEquals(envelope.result, { success: false, errors: ['project_required'] });
      assertEquals(requests.length, 0);
    } finally {
      await Deno.remove(fx.root, { recursive: true });
    }
  },
);

Deno.test('p7: ace up from a project root without -w never picks a named workspace', async () => {
  const fx = await fixture('root-without-workspace');

  try {
    const before = await readRegistry(fx.stateDirectory);

    const { code, envelope, requests } = await ace(fx, ['up', '--json'], fx.projectA.root);

    // Plain up turns to provisioning the special default workspace: this fake Docker cannot
    // describe a host, so it stops at the first host inspection. w1 and w2 are never started.
    assertEquals(code, 4);
    assertEquals(envelope.result, { success: false, errors: ['docker_output_invalid'] });
    assertEquals(
      requests.map((request) => request.argv.join(' ')),
      ['context inspect'],
    );

    assertEquals((await readRegistry(fx.stateDirectory)).workspaces, before.workspaces);
  } finally {
    await Deno.remove(fx.root, { recursive: true });
  }
});
