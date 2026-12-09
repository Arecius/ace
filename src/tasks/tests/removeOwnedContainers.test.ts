import { assertEquals } from '@std/assert';
import { runWithTrace } from '@/core/trace.ts';
import type { Inspection } from '@/docker/lib/client.ts';
import { fakeDocker, tracing } from '@/stacks/tests/fakes.ts';
import type { RunNotes } from '@/tasks/runState.ts';
import { RemoveOwnedContainers } from '@/tasks/operations/removeOwnedContainers.ts';
import { SweepContainers } from '@/tasks/operations/sweepContainers.ts';

const composeProject = 'shop-feature';

const labelled = (id: string, project: string, operation: string) =>
  ({
    Id: id,
    Config: {
      Labels: { 'com.docker.compose.project': project, 'dev.ace.operation': operation },
    },
  }) as unknown as Inspection;

// Docker lists `a1` and `b2` under the label; `b2` belongs to another project.
function listing({ unlisted = false, refusesRemoval = false } = {}) {
  const containers: Record<string, Inspection> = {
    a1: labelled('a1', composeProject, 'run-1'),
    b2: labelled('b2', 'other-project', 'run-1'),
  };

  return fakeDocker({
    answer: (argv) => {
      if (argv[0] === 'ps') {
        return unlisted ? { exitCode: 1 } : { stdout: 'a1\nb2\n' };
      }

      return refusesRemoval && argv[0] === 'rm' ? { exitCode: 1, stderr: 'refused' } : undefined;
    },
    inspect: (_kind, id) => containers[id] ?? null,
  });
}

Deno.test(
  'Tasks.RemoveOwnedContainers removes only the containers of its label and project',
  async () => {
    const { docker, calls } = listing();
    const { trace, events } = tracing();
    const notes: RunNotes = {};

    const complete = await runWithTrace(trace, () =>
      RemoveOwnedContainers.execute({
        docker,
        composeProject,
        operationLabel: 'run-1',
        deadline: Date.now() + 5000,
        notes,
      }),
    );

    assertEquals(complete, true);
    assertEquals(notes, { removedContainers: ['a1'] });

    assertEquals(calls, [
      ['ps', '--all', '--quiet', '--filter', 'label=dev.ace.operation=run-1'],
      ['rm', '--force', 'a1'],
    ]);

    assertEquals(events, [
      'Tasks.RemoveOwnedContainers started',
      'Docker.ListContainerIdsByLabel started',
      'Docker.ListContainerIdsByLabel completed',
      'Docker.InspectContainer started',
      'Docker.InspectContainer completed',
      'Docker.RemoveContainers started',
      'Docker.RemoveContainers completed',
      'Docker.InspectContainer started',
      'Docker.InspectContainer completed',
      'Tasks.RemoveOwnedContainers completed',
    ]);
  },
);

Deno.test(
  'Tasks.RemoveOwnedContainers is not complete when Docker cannot list or remove',
  async () => {
    for (const options of [{ unlisted: true }, { refusesRemoval: true }]) {
      const { docker } = listing(options);
      const notes: RunNotes = {};

      const complete = await runWithTrace(tracing().trace, () =>
        RemoveOwnedContainers.execute({
          docker,
          composeProject,
          operationLabel: 'run-1',
          deadline: Date.now() + 5000,
          notes,
        }),
      );

      assertEquals(complete, false);
      assertEquals(notes, options.unlisted ? {} : { removedContainers: [] });
    }
  },
);

Deno.test(
  'Tasks.SweepContainers removes each label and reports the ones left as pending',
  async () => {
    const { docker, calls } = fakeDocker({
      answer: (argv) =>
        argv.some((part) => ['run-1-2', 'run-1-3'].includes(part.split('=').at(-1) ?? ''))
          ? { exitCode: 1 }
          : undefined,
    });

    const { trace, events } = tracing();
    const notes: RunNotes = { cleanupPending: ['shop-feature-web-run-1-3-4'] };
    const deadlines = new Map<string, number>();

    const incomplete = await runWithTrace(trace, () =>
      SweepContainers.execute({
        docker,
        composeProject,
        labels: ['run-1-1', 'run-1-2', 'run-1-3'],
        cleanup: { deadlines, timeoutMs: 5000 },
        notes,
      }),
    );

    assertEquals([...incomplete], ['run-1-2', 'run-1-3']);
    assertEquals([...deadlines.keys()], ['run-1-1', 'run-1-2', 'run-1-3']);

    // An entry that already names a label is not added again.
    assertEquals(notes, {
      cleanupPending: ['shop-feature-web-run-1-3-4', 'run-1-2'],
      removedContainers: [],
    });

    assertEquals(calls.length, 3);

    assertEquals(events, [
      'Tasks.SweepContainers started',
      'Tasks.RemoveOwnedContainers started',
      'Docker.ListContainerIdsByLabel started',
      'Docker.ListContainerIdsByLabel completed',
      'Tasks.RemoveOwnedContainers completed',
      'Tasks.RemoveOwnedContainers started',
      'Docker.ListContainerIdsByLabel started',
      'Docker.ListContainerIdsByLabel completed',
      'Tasks.RemoveOwnedContainers completed',
      'Tasks.RemoveOwnedContainers started',
      'Docker.ListContainerIdsByLabel started',
      'Docker.ListContainerIdsByLabel completed',
      'Tasks.RemoveOwnedContainers completed',
      'Tasks.SweepContainers completed',
    ]);
  },
);
