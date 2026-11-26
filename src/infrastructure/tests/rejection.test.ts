import { assertEquals, assertThrows } from '@std/assert';
import { MaxStderrLength, Rejection } from '@/core/operation.ts';
import { rejectWithOutput } from '@/infrastructure/rejection.ts';

Deno.test('rejectWithOutput keeps its identifier whatever the tool printed', () => {
  const refused = assertThrows(
    () =>
      rejectWithOutput(
        'docker_output_invalid',
        { stderr: 'permission denied while reading', exitCode: 1 },
        'docker',
      ),
    Rejection,
  );

  assertEquals(refused.errors, [{ id: 'docker_output_invalid' }]);
  assertEquals(refused.fields, {});
  assertEquals(refused.details, {
    stderr: 'permission denied while reading',
    exitCode: 1,
    truncated: false,
    tool: 'docker',
  });
});

Deno.test('rejectWithOutput names no tool unless told, and cuts a long message', () => {
  const mounts = assertThrows(
    () => rejectWithOutput('permission_denied', { stderr: '/work/a\n/work/b', exitCode: null }),
    Rejection,
  );

  assertEquals(mounts.errors, [{ id: 'permission_denied' }]);
  assertEquals(mounts.details, { stderr: '/work/a\n/work/b', exitCode: null, truncated: false });

  const long = assertThrows(
    () =>
      rejectWithOutput(
        'docker_output_invalid',
        { stderr: 'x'.repeat(MaxStderrLength + 1), exitCode: 0 },
        'docker',
      ),
    Rejection,
  );

  assertEquals(long.details, {
    stderr: 'x'.repeat(MaxStderrLength),
    exitCode: 0,
    truncated: true,
    tool: 'docker',
  });
});
