import { join } from '@std/path';
import { runCli } from '@/cli/run.ts';
import { canonical } from '@/infrastructure/paths.ts';
import { composeProjectName } from '@/projects/lib/composeName.ts';
import type { ProcessRequest, ProcessRunner } from '@/infrastructure/process/request.ts';
import { createProcessRunner } from '@/infrastructure/process/runner.ts';
import type { Probe } from '@/stacks/operations/resolvePorts.ts';
import { watchFolder } from './fixtureProcesses.ts';
import { testRoot } from './testRoot.ts';
import { resultOf } from './result.ts';

export { testRoot };

export const defaultPort = 38080;

const digest = 'nginx@sha256:a8b39bd9cf0f83869a2162827a0caf6137ddf759d50a171451b335cecc87d236';

export function manifestText(extra: string[] = []): string {
  return [
    'schemaVersion: 1',
    'project: { id: shop }',
    'compose: { files: [compose.yaml] }',
    'defaults: { services: [web, store], endpoint: web }',
    'resources: { volumes: { records: { scope: workspace, persistent: true, purpose: development } } }',
    `ports: { web: { service: web, target: 80, variable: ACE_PORT_WEB, preferred: ${defaultPort} } }`,
    'endpoints: { web: { service: web, port: web } }',
    ...extra,
  ].join('\n');
}

export const composeText = `services:
  web:
    image: ${digest}
    ports:
      - "127.0.0.1:\${ACE_PORT_WEB}:80"
    environment:
      PUBLIC_URL: \${ACE_URL_WEB}
  store:
    image: ${digest}
    volumes:
      - records:/data
volumes:
  records: {}
`;

// The Compose project name of a workspace of the project createProject(name) makes. The name
// hashes the workspace folder, which lives under the test root, so it differs per machine.
export async function fixtureProjectName(name: string, workspace = 'default'): Promise<string> {
  const base = join(testRoot, `derived-${name}`);

  const folder =
    workspace === 'default' ? join(base, 'shop') : join(base, 'shop-workspaces', workspace);

  const result = await resultOf(() => composeProjectName({ project: 'shop', workspace, folder }));

  if (!result.success) {
    throw new Error(result.errors.map(({ id }) => id).join(', '));
  }

  return result.data;
}

// A project at a fixed path under the test root, starting empty. It is no Git repository, so its
// ace.yaml asks for folder workspaces unless `extra` declares repositories or workspaces.
export async function createProject(
  name: string,
  extra: string[] = [],
): Promise<{ base: string; project: string }> {
  const base = join(testRoot, `derived-${name}`);
  await Deno.mkdir(testRoot, { recursive: true });
  await Deno.remove(base, { recursive: true }).catch(() => {});
  await Deno.mkdir(join(base, 'shop'), { recursive: true });

  const canonicalBase = await canonical(base);
  const project = join(canonicalBase, 'shop');

  watchFolder(canonicalBase);
  const declared = extra.some((line) => /^(repositories|workspaces):/m.test(line));
  const folders = declared ? [] : ['workspaces: { mode: directory }'];

  await Deno.writeTextFile(join(project, 'ace.yaml'), manifestText([...folders, ...extra]));
  await Deno.writeTextFile(join(project, 'compose.yaml'), composeText);

  return { base: canonicalBase, project };
}

// Every path under a folder, to show a command wrote nothing.
export async function listTree(root: string): Promise<string[]> {
  const paths: string[] = [];

  async function walk(folder: string): Promise<void> {
    for await (const entry of Deno.readDir(folder)) {
      const path = join(folder, entry.name);
      paths.push(path);

      if (entry.isDirectory) {
        await walk(path);
      }
    }
  }

  await walk(root);

  return paths.sort();
}

// Docker goes to the fake; Git runs for real so worktrees are real.
export function withRealGit(fake: ProcessRunner): ProcessRunner {
  const real = createProcessRunner();

  return {
    run: (request: ProcessRequest) =>
      request.executable === 'git' ? real.run(request) : fake.run(request),
  };
}

export async function runAce({
  args,
  cwd,
  runner,
  busy = [],
  signal = new AbortController().signal,
  now,
  cleanupTimeoutMs,
  inputIsTerminal = false,
  outputIsTerminal = false,
}: {
  args: string[];
  cwd: string;
  runner: ProcessRunner;
  busy?: number[];
  signal?: AbortSignal;
  now?: () => Date;
  cleanupTimeoutMs?: number;
  // Whether Ace's own input is a terminal; tests do not depend on how they were started.
  inputIsTerminal?: boolean;
  outputIsTerminal?: boolean;
}): Promise<{ code: number; stdout: string; stderr: string; stateDirectory: string }> {
  let stdout = '';
  let stderr = '';
  const stateDirectory = join(testRoot, 'derived-state-must-stay-absent');
  const probe: Probe = (port) => Promise.resolve(!busy.includes(port));

  const code = await runCli({
    args,
    cwd,
    environment: {},
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
    runner,
    signal,
    probe,
    now,
    cleanupTimeoutMs,
    // A test run may sit on a terminal; only tests/opsTerminal.test.ts means to use one.
    holdsTerminal: () => Promise.resolve(false),
    inputIsTerminal: () => inputIsTerminal,
    outputIsTerminal: () => outputIsTerminal,
  });

  return { code, stdout, stderr, stateDirectory };
}

export function envelope(stdout: string): {
  operation: string;
  projectId: string | null;
  installationId: string | null;
  workspace: string | null;
  result: {
    success: boolean;
    data?: unknown;
    errors: { id: string; [parameter: string]: unknown }[];
  };
} {
  return JSON.parse(stdout);
}

export async function git(cwd: string, ...args: string[]): Promise<string> {
  const result = await new Deno.Command('git', {
    // Git's background upkeep after a commit leaves a lock file behind for a moment, which a
    // test that lists the tree right after would see.
    args: [
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@t',
      '-c',
      'maintenance.auto=false',
      '-c',
      'gc.auto=0',
      ...args,
    ],
    cwd,
    stdout: 'piped',
    stderr: 'piped',
  }).output();

  if (!result.success) {
    throw new Error(new TextDecoder().decode(result.stderr));
  }

  return new TextDecoder().decode(result.stdout).trim();
}

// A project whose one repository is the project folder itself, with a first commit on `main`.
export async function createRepositoryProject(
  name: string,
): Promise<{ base: string; project: string }> {
  const created = await createProject(name, [
    'repositories: { app: { path: ., baseRef: main } }',
    'services: { web: { repositories: [app] }, store: { repositories: [app] } }',
  ]);

  await git(created.project, 'init', '-q', '-b', 'main');
  await git(created.project, 'add', '.');
  await git(created.project, 'commit', '-q', '-m', 'init');

  return created;
}

async function shell(cwd: string, command: string): Promise<void> {
  const result = await new Deno.Command('/bin/sh', {
    args: ['-c', command],
    cwd,
    stdout: 'piped',
    stderr: 'piped',
  }).output();

  if (!result.success) {
    throw new Error(new TextDecoder().decode(result.stderr));
  }
}

// A second checkout of the same project next to the first (`shop-copy` beside `shop`).
export async function cloneProject(base: string, project: string): Promise<string> {
  await shell(base, `git clone -q ${project} shop-copy`);

  return join(base, 'shop-copy');
}

// The multiple-repositories fixture: backend, frontend and definition, each its own Git
// repository on `main`; the project is the definition repository.
export async function createMultiRepositoryProject(
  name: string,
): Promise<{ base: string; project: string }> {
  const base = join(testRoot, `derived-${name}`);
  await Deno.mkdir(testRoot, { recursive: true });
  await Deno.remove(base, { recursive: true }).catch(() => {});
  await Deno.mkdir(base, { recursive: true });

  const fixture = join(
    import.meta.dirname as string,
    '..',
    '..',
    'fixtures',
    'multiple-repositories',
  );

  const canonicalBase = await canonical(base);

  await shell(canonicalBase, `cp -R ${fixture}/. .`);

  for (const repository of ['backend', 'frontend', 'definition']) {
    const folder = join(canonicalBase, repository);

    await git(folder, 'init', '-q', '-b', 'main');
    await git(folder, 'add', '.');
    await git(folder, 'commit', '-q', '-m', 'init');
  }

  return { base: canonicalBase, project: join(canonicalBase, 'definition') };
}

// A project whose one repository lives at `app/`, beside the manifest and Compose file.
export async function createNestedRepositoryProject(
  name: string,
  extra: string[] = [],
): Promise<{ base: string; project: string }> {
  const created = await createProject(name, [
    'repositories: { app: { path: app, baseRef: main } }',
    'services: { web: { repositories: [app] }, store: { repositories: [app] } }',
    ...extra,
  ]);

  await Deno.mkdir(join(created.project, 'app'));
  await Deno.writeTextFile(join(created.project, 'app', 'index.txt'), 'app');
  await git(join(created.project, 'app'), 'init', '-q', '-b', 'main');
  await git(join(created.project, 'app'), 'add', '.');
  await git(join(created.project, 'app'), 'commit', '-q', '-m', 'init');

  return created;
}

// `Deno.symlink` asks for write access to the link target; `ln` does not.
export async function symlink(target: string, path: string): Promise<void> {
  const result = await new Deno.Command('/bin/ln', {
    args: ['-s', target, path],
    stdout: 'piped',
    stderr: 'piped',
  }).output();

  if (!result.success) {
    throw new Error(new TextDecoder().decode(result.stderr));
  }
}
