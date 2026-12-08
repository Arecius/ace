import { assertEquals, assertRejects } from '@std/assert';
import { join } from '@std/path';
import { Rejection } from '@/core/operation.ts';
import { runWithTrace, type Trace } from '@/core/trace.ts';
import { Install } from '@/skills/operations/install.ts';
import { skillFiles } from '../../../tests/helpers/skillFiles.ts';

const testRoot = Deno.env.get('ACE_TEST_ROOT') ?? '/tmp/ace-tests';
const source = new URL('../../../skills/ace', import.meta.url).pathname;
const shipped = await skillFiles(source);
const skill = shipped['SKILL.md'];

function installing() {
  const events: string[] = [];

  const trace: Trace = {
    invocationId: 'invocation-1',
    projectId: null,
    workspaceId: null,
    report: {},
    emit: ({ operation, event }) => {
      events.push(`${operation} ${event}`);
    },
  };

  return { events, trace };
}

// A home folder of its own under the test root; it goes when `run` ends.
async function withHome(run: (home: string) => Promise<void>): Promise<void> {
  await Deno.mkdir(testRoot, { recursive: true });

  const home = await Deno.realPath(await Deno.makeTempDir({ dir: testRoot, prefix: 'skills-' }));

  try {
    await run(home);
  } finally {
    await Deno.remove(home, { recursive: true });
  }
}

Deno.test('Skills.Install writes the skill for both agents, then leaves it as it is', () =>
  withHome(async (home) => {
    const { events, trace } = installing();
    const claude = join(home, '.claude', 'skills', 'ace');
    const codex = join(home, 'codex-home', 'skills', 'ace');
    const input = { home, codexHome: join(home, 'codex-home') };

    assertEquals(await runWithTrace(trace, () => Install.execute(input)), {
      destinations: [
        { agent: 'claude', path: claude, status: 'installed' },
        { agent: 'codex', path: codex, status: 'installed' },
      ],
    });

    assertEquals(await skillFiles(claude), shipped);
    assertEquals(await skillFiles(codex), shipped);
    assertEquals(events, ['Skills.Install started', 'Skills.Install completed']);
    assertEquals(trace.report, {});

    // A copy Ace wrote before and that differs is updated; the other one is left alone.
    await Deno.writeTextFile(join(codex, 'SKILL.md'), '---\nname: ace\n---\nold\n');

    assertEquals(await runWithTrace(trace, () => Install.execute(input)), {
      destinations: [
        { agent: 'claude', path: claude, status: 'unchanged' },
        { agent: 'codex', path: codex, status: 'updated' },
      ],
    });

    assertEquals(await Deno.readTextFile(join(codex, 'SKILL.md')), skill);
  }),
);

Deno.test('Skills.Install rejects a missing home and a root that is not absolute', async () => {
  const { events, trace } = installing();

  const homeless = await assertRejects(
    () => runWithTrace(trace, () => Install.execute({ home: undefined, codexHome: undefined })),
    Rejection,
  );

  assertEquals(homeless.errors, [{ id: 'skill_install_home_required' }]);
  assertEquals(homeless.fields, {});
  assertEquals(events, ['Skills.Install started', 'Skills.Install rejected']);

  const relativeHome = await assertRejects(
    () =>
      runWithTrace(trace, () => Install.execute({ home: 'relative/home', codexHome: undefined })),
    Rejection,
  );

  assertEquals(relativeHome.errors, [{ id: 'skill_install_root_invalid' }]);

  const relativeCodex = await assertRejects(
    () =>
      runWithTrace(trace, () =>
        Install.execute({ home: join(testRoot, 'never-made'), codexHome: 'relative/codex' }),
      ),
    Rejection,
  );

  assertEquals(relativeCodex.errors, [{ id: 'skill_install_root_invalid' }]);
});

Deno.test(
  'Skills.Install rejects what it may not replace, and still installs for the other agent',
  () =>
    withHome(async (home) => {
      const { events, trace } = installing();
      const claude = join(home, '.claude', 'skills', 'ace');
      const codex = join(home, '.codex', 'skills', 'ace');

      // Someone else's skill where Claude Code's would go.
      await Deno.mkdir(claude, { recursive: true });
      await Deno.writeTextFile(join(claude, 'SKILL.md'), '---\nname: other\n---\n');

      const conflict = await assertRejects(
        () => runWithTrace(trace, () => Install.execute({ home, codexHome: undefined })),
        Rejection,
      );

      assertEquals(conflict.errors, [
        { id: 'skill_install_conflict', agent: `claude`, path: claude },
      ]);

      assertEquals(conflict.fields, {});
      assertEquals(events, ['Skills.Install started', 'Skills.Install rejected']);
      assertEquals(await Deno.readTextFile(join(claude, 'SKILL.md')), '---\nname: other\n---\n');
      assertEquals(await Deno.readTextFile(join(codex, 'SKILL.md')), skill);

      // A file where Codex's skills folder should be; both refusals come back together.
      await Deno.remove(join(home, '.codex'), { recursive: true });
      await Deno.mkdir(join(home, '.codex'));
      await Deno.writeTextFile(join(home, '.codex', 'skills'), 'not a folder');

      const both = await assertRejects(
        () => runWithTrace(trace, () => Install.execute({ home, codexHome: undefined })),
        Rejection,
      );

      assertEquals(both.errors, [
        { id: 'skill_install_conflict', agent: `claude`, path: claude },
        { id: 'skill_install_root_unusable', agent: `codex`, root: join(home, '.codex', 'skills') },
      ]);
    }),
);
