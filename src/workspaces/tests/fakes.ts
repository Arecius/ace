import { join } from '@std/path';
import { Rejection } from '@/core/operation.ts';
import type { Docker, DockerInspection, Inspection } from '@/docker/docker.ts';
import type { ProcessRunner } from '@/infrastructure/process/request.ts';

export const testRoot = Deno.env.get('ACE_TEST_ROOT') ?? '/tmp/ace-tests';

type Folders = { root: string; primary: string; workspaces: string; feature: string };

const manifestLines = [
  'schemaVersion: 1',
  'project: { id: shop }',
  'compose: { files: [compose.yaml] }',
  'defaults: { services: [web] }',
];

export function markerOf(primaryRoot: string, workspace: string, project = 'shop'): string {
  return JSON.stringify({ schemaVersion: 1, project, workspace, primaryRoot });
}

// A project `shop` in a folder of its own under the test root, with one named workspace,
// `feature`, next to it. `manifest` adds lines to its ace.yaml; the folder goes when `run` ends.
// The project is no Git repository, so it asks for folder workspaces unless `manifest` declares
// repositories or workspaces.
export async function withProject(
  run: (folders: Folders) => Promise<void>,
  {
    manifest = [],
    prefix = 'workspaces-',
    composeFiles = false,
  }: {
    manifest?: string[];
    prefix?: string;
    composeFiles?: boolean;
  } = {},
): Promise<void> {
  await Deno.mkdir(testRoot, { recursive: true });

  const root = await Deno.realPath(await Deno.makeTempDir({ dir: testRoot, prefix }));
  const primary = join(root, 'shop');
  const workspaces = join(root, 'shop-workspaces');
  const feature = join(workspaces, 'feature');
  const declared = manifest.some((line) => /^(repositories|workspaces):/m.test(line));
  const folders = declared ? [] : ['workspaces: { mode: directory }'];
  const lines = [...manifestLines, ...folders, ...manifest];

  try {
    await Deno.mkdir(primary);
    await Deno.writeTextFile(join(primary, 'ace.yaml'), lines.join('\n'));
    await Deno.mkdir(join(feature, '.ace'), { recursive: true });
    await Deno.writeTextFile(join(feature, '.ace', 'workspace.json'), markerOf(primary, 'feature'));

    if (composeFiles) {
      const definition = 'services: { web: { image: nginx } }\n';
      await Deno.writeTextFile(join(primary, 'compose.yaml'), definition);
      await Deno.writeTextFile(join(feature, 'compose.yaml'), definition);
    }

    await run({ root, primary, workspaces, feature });
  } finally {
    await Deno.chmod(workspaces, 0o755).catch(() => {});
    await Deno.remove(root, { recursive: true });
  }
}

type Answer = { stdout?: string; stderr?: string; exitCode?: number };

// A Docker that removes nothing and an inspection over the objects `listed` gives for a kind and a
// label (`null`: Docker could not be asked). `calls` keeps both, in order: `list <kind> <label>`
// and the argv of each command.
export function fakeDocker({
  listed = () => [],
  answer = () => undefined,
}: {
  listed?: (kind: string, label: string) => Inspection[] | null;
  answer?: (argv: string[]) => Answer | undefined;
} = {}) {
  const calls: string[] = [];

  const docker = {
    command(argv: string[]) {
      calls.push(argv.join(' '));

      return Promise.resolve({
        stdout: '',
        stderr: '',
        exitCode: 0,
        truncated: false,
        ...answer(argv),
      });
    },
    inspect: () => Promise.resolve(null),
  } as unknown as Docker;

  const inspection = {
    listByLabel(kind: string, label: string) {
      calls.push(`list ${kind} ${label}`);

      const objects = listed(kind, label);

      return objects
        ? Promise.resolve(objects)
        : Promise.reject(new Rejection(['docker_unavailable']));
    },
  } as unknown as DockerInspection;

  return { docker, inspection, calls };
}

// A runner that starts nothing: every request ends well and prints `stdout`.
export function fakeRunner(stdout = '') {
  const requests: string[] = [];

  const runner: ProcessRunner = {
    run(request) {
      requests.push([request.executable, ...request.argv].join(' '));

      return Promise.resolve({
        exitCode: 0,
        signal: null,
        timedOut: false,
        cancelled: false,
        stdout,
        stderr: '',
        truncated: false,
      });
    },
  };

  return { runner, requests };
}

export function named(name: string, labels: Record<string, string> = {}): Inspection {
  return { Name: name, Labels: labels, Config: { Labels: labels } } as Inspection;
}
