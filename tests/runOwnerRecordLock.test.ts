import { assertEquals } from '@std/assert';
import { join } from '@std/path';
import { createDocker } from '@/docker/docker.ts';
import { lockHeld } from '@/infrastructure/localSockets.ts';
import type { ProcessRunner } from '@/infrastructure/process/request.ts';
import { Open } from '@/runs/operations/open.ts';
import { Recover } from '@/runs/operations/recover.ts';
import { testRoot } from './helpers/derivedProject.ts';
import { outcome } from './helpers/fakeDocker.ts';
import { cleanTest } from './helpers/fixtureProcesses.ts';

const project = 'owner-record';

async function withSlots(work: (slots: string) => Promise<void>): Promise<void> {
  const slots = await Deno.makeTempDir({ dir: testRoot, prefix: 'p-' });
  const previous = Deno.env.get('ACE_SLOTS_DIR');
  Deno.env.set('ACE_SLOTS_DIR', slots);

  try {
    await work(slots);
  } finally {
    if (previous === undefined) {
      Deno.env.delete('ACE_SLOTS_DIR');
    } else {
      Deno.env.set('ACE_SLOTS_DIR', previous);
    }

    await Deno.remove(slots, { recursive: true });
  }
}

// An owner socket that refuses every connection: what an ended owner leaves, and also what a live
// one shows while it is stopped or too busy to accept and its queue is full.
function refusingSocket(slots: string): string {
  const path = join(slots, 'r-0000abcd.sock');
  Deno.listen({ transport: 'unix', path }).close();

  return path;
}

async function writeRecord(owner: string): Promise<string> {
  const file = `${owner}.${encodeURIComponent(project)}.json`;
  await Deno.writeTextFile(file, JSON.stringify({ project, task: 'test' }));

  return file;
}

// Docker with one container of a run of this owner; `removed` lists what recovery removed.
function dockerWithRun(owner: string) {
  const removed: string[] = [];

  const inspection = JSON.stringify([
    {
      Id: 'run-id',
      Name: '/run',
      Config: {
        Labels: {
          'com.docker.compose.project': project,
          'dev.ace.operation': 'run-1',
          'dev.ace.owner': owner,
        },
      },
    },
  ]);

  const runner: ProcessRunner = {
    run(request) {
      if (request.argv[0] === 'ps') {
        return Promise.resolve(outcome({ stdout: 'run-id\n' }));
      }

      if (request.argv.includes('inspect')) {
        return Promise.resolve(outcome({ stdout: inspection }));
      }

      if (request.argv[0] === 'rm') {
        removed.push(request.argv[2]);

        return Promise.resolve(outcome());
      }

      throw new Error(`Unexpected request ${request.argv.join(' ')}`);
    },
  };

  return { removed, docker: createDocker({ runner, signal: new AbortController().signal }) };
}

async function present(path: string): Promise<boolean> {
  return (await Deno.lstat(path).catch(() => null)) !== null;
}

cleanTest('an owner that refuses while it holds its record keeps its containers', () =>
  withSlots(async (slots) => {
    const owner = refusingSocket(slots);
    const record = await writeRecord(owner);
    const holder = await Deno.open(record, { read: true });
    await holder.lock(true);
    const { removed, docker } = dockerWithRun(owner);

    try {
      await Recover.execute({ docker, project, earlier: [] });

      assertEquals(removed, []);
      assertEquals([await present(owner), await present(record)], [true, true]);
    } finally {
      holder.close();
    }

    await Recover.execute({ docker, project, earlier: [] });

    assertEquals(removed, ['run-id']);
    assertEquals([await present(owner), await present(record)], [false, false]);
  }),
);

cleanTest('an owner that refuses and has no record has its containers removed', () =>
  withSlots(async (slots) => {
    const owner = refusingSocket(slots);
    const { removed, docker } = dockerWithRun(owner);

    await Recover.execute({ docker, project, earlier: [] });

    assertEquals(removed, ['run-id']);
    assertEquals(await present(owner), false);
  }),
);

cleanTest('a run holds its record until it ends, also when it leaves things to recover', () =>
  withSlots(async () => {
    const owner = await Open.execute({ registration: { project, task: 'test', cancel: () => {} } });
    const record = `${owner.path}.${encodeURIComponent(project)}.json`;

    assertEquals(JSON.parse(await Deno.readTextFile(record)), { project, task: 'test' });
    assertEquals(await lockHeld(record), true);

    await owner.close(true);

    assertEquals(await lockHeld(record), false);
    assertEquals(await present(record), true);

    const { removed, docker } = dockerWithRun(owner.path);
    await Recover.execute({ docker, project, earlier: [] });

    assertEquals(removed, ['run-id']);
    assertEquals([await present(owner.path), await present(record)], [false, false]);
  }),
);

cleanTest('a file that is not there is held by nobody', () =>
  withSlots(async (slots) => {
    assertEquals(await lockHeld(join(slots, 'missing.json')), false);
  }),
);
