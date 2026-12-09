import { join } from '@std/path';
import { reject } from '@/core/operation.ts';
import type { Docker } from '@/docker/lib/client.ts';
import { InspectContainer } from '@/docker/operations/inspectContainer.ts';
import { ListContainerIdsByLabel } from '@/docker/operations/listContainerIdsByLabel.ts';
import { operationContainerLabels } from '@/runs/lib/labels.ts';
import { recordName } from '@/runs/lib/records.ts';
import { deadOwner } from '@/runs/queries/deadOwner.ts';
import { slotPoolDir } from '@/slots/queries/poolDir.ts';

export type LiveRun = { path: string; task: string };

// What one file of the owner folder says about a live run; `valid` false when the folder cannot
// be trusted.
type RecordRead = { valid: boolean; run: LiveRun | null };

const ignoredRecord: RecordRead = { valid: true, run: null };
const invalidRecord: RecordRead = { valid: false, run: null };

// Use the same conservative owner proof as recovery: only a refused owner socket is dead.
// Rejects with `run_owner_invalid` when a record cannot be trusted, and `docker_inspect_failed`
// when Docker cannot list the run containers.
export async function liveRuns(docker: Docker, project: string): Promise<LiveRun[]> {
  const runs = new Map<string, string>();
  const folder = slotPoolDir();
  await Deno.mkdir(folder, { recursive: true, mode: 0o700 });

  for await (const entry of Deno.readDir(folder)) {
    const read = await readRunRecord(folder, project, entry.name);

    if (!read.valid) {
      return reject('run_owner_invalid');
    }

    if (read.run) {
      runs.set(read.run.path, read.run.task);
    }
  }

  for (const { path, task } of await containerRuns(docker, project)) {
    runs.set(path, task);
  }

  return [...runs].map(([path, task]) => ({ path, task }));
}

async function readRunRecord(folder: string, project: string, name: string): Promise<RecordRead> {
  const matched = recordName.exec(name);

  if (!matched) {
    return ignoredRecord;
  }

  const scoped = matched[2];

  if (scoped && scoped !== encodeURIComponent(project)) {
    return ignoredRecord;
  }

  const path = join(folder, matched[1]);
  let record: { project?: unknown; task?: unknown } | null = null;

  try {
    record = JSON.parse(await Deno.readTextFile(join(folder, name)));
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) {
      return ignoredRecord;
    }

    // Legacy malformed records have no trustworthy workspace identity. Isolate them;
    // Docker labels below still discover their containers. Scoped records fail closed.
    if (!scoped && error instanceof SyntaxError) {
      return ignoredRecord;
    }

    return invalidRecord;
  }

  if (scoped && (record?.project !== project || typeof record.task !== 'string')) {
    return invalidRecord;
  }

  if (record?.project === project && typeof record.task === 'string' && !(await deadOwner(path))) {
    return { valid: true, run: { path, task: record.task } };
  }

  return ignoredRecord;
}

// The runs whose containers Docker still has, found by their labels.
async function containerRuns(docker: Docker, project: string): Promise<LiveRun[]> {
  const deadline = Date.now() + 20000;

  const ids = await ListContainerIdsByLabel.execute({
    docker,
    labels: operationContainerLabels(project),
    deadline,
  });

  const runs: LiveRun[] = [];

  for (const id of ids ?? []) {
    const looked = await InspectContainer.execute({ docker, id, deadline });
    const container = looked?.inspection;
    const labels = container?.Config?.Labels ?? {};
    const run = labels['dev.ace.operation'];
    const owner = labels['dev.ace.owner'];

    if (
      container?.Id &&
      labels['com.docker.compose.project'] === project &&
      run &&
      owner &&
      !(await deadOwner(owner))
    ) {
      runs.push({ path: owner, task: labels['dev.ace.task'] ?? run });
    }
  }

  return runs;
}
