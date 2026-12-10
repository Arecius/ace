import { assert, assertEquals, assertStringIncludes } from '@std/assert';
import { Open } from '@/runs/operations/open.ts';
import type { ProcessRunner } from '@/infrastructure/process/request.ts';
import { createProject, fixtureProjectName, runAce, testRoot } from './helpers/derivedProject.ts';
import { cleanTest } from './helpers/fixtureProcesses.ts';
import { composeTail, fakeStack } from './helpers/fakeDocker.ts';

for (const state of ['live', 'shards', 'dead', 'none', 'foreign', 'workspace', 'force', 'colon']) {
  for (const json of [false, true]) {
    cleanTest(`down ${state} task runs (${json ? 'json' : 'human'})`, async () => {
      const { project } = await createProject(`down-${state}-${json}`);
      const slots = await Deno.makeTempDir({ dir: testRoot, prefix: 'owners-' });
      const previous = Deno.env.get('ACE_SLOTS_DIR');
      Deno.env.set('ACE_SLOTS_DIR', slots);
      let closed = false;

      const owner = await Open.execute({
        registration: {
          project:
            state === 'dead' ? await fixtureProjectName(`down-${state}-${json}`) : 'app-unused',
          task: 'test',
          cancel: () => {
            closed = true;
            owner.close(false);
          },
        },
      });

      const stack = fakeStack();
      let seeded = false;

      const runner: ProcessRunner = {
        async run(request) {
          const result = await stack.runner.run(request);

          if (composeTail(request.argv)[0] === 'config' && state !== 'none' && !seeded) {
            seeded = true;
            const own = request.argv[request.argv.indexOf('--project-name') + 1];

            let target = own;

            if (state === 'foreign') {
              target = 'app-other-default';
            }

            if (state === 'workspace') {
              target = `${own}-other`;
            }

            for (let shard = 0; shard < (state === 'shards' ? 3 : 1); shard += 1) {
              const name = `app-run-${shard}`;
              stack.containers.set(name, {
                name,
                project: target,
                service: 'web',
                status: 'running',
                hostPorts: {},
                labels: {
                  'dev.ace.operation': `run-id-${shard}`,
                  'dev.ace.owner': owner.path,
                  'dev.ace.task': state === 'colon' ? 'test:unit' : 'test',
                },
              });
            }
          }

          return result;
        },
      };

      try {
        if (state === 'dead') {
          await owner.close(true);
          closed = true;
        }

        const result = await runAce({
          args: ['down', ...(state === 'force' ? ['--force'] : []), ...(json ? ['--json'] : [])],
          cwd: project,
          runner,
        });

        const refuses = state === 'live' || state === 'shards' || state === 'colon';
        assertEquals(result.code === 0, !refuses, result.stdout + result.stderr);

        const down = stack.requests.some(
          ({ argv }) => argv[0] === 'compose' && composeTail(argv)[0] === 'down',
        );

        assertEquals(down, !refuses);

        if (refuses) {
          if (json) {
            const envelope = JSON.parse(result.stdout);
            assertEquals(envelope.result.errors, [
              { id: 'stack_task_running', task: state === 'colon' ? 'test:unit' : 'test' },
            ]);
          } else {
            assertStringIncludes(result.stdout, 'stack_task_running');
            assertStringIncludes(result.stdout, state === 'colon' ? 'test:unit' : 'test');
            assertStringIncludes(result.stdout, 'Ctrl-C');
            assertStringIncludes(result.stdout, 'ace down --force');
            assertEquals(result.stdout.split('stack_task_running').length - 1, 1);
          }
        }

        if (state === 'dead') {
          assert(
            stack.requests.some(({ argv }) => argv[0] === 'rm' && argv.at(-1) === 'cid-app-run-0'),
          );

          assertEquals(stack.containers.size, 0);
          const again = await runAce({ args: ['down', '--json'], cwd: project, runner });
          assertEquals(again.code, 0, again.stdout);
        }

        if (state === 'force') {
          assertEquals(stack.containers.size, 0);
        }
      } finally {
        if (!closed) {
          await owner.close(false);
        }

        if (previous === undefined) {
          Deno.env.delete('ACE_SLOTS_DIR');
        } else {
          Deno.env.set('ACE_SLOTS_DIR', previous);
        }

        await Deno.remove(slots, { recursive: true });
      }
    });
  }
}
