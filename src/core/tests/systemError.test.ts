import { assertEquals, assertStrictEquals, assertThrows } from '@std/assert';
import { systemErrorId } from '@/core/systemError.ts';

Deno.test(
  'systemErrorId keeps the common permission identifier and the caller-supplied system fallback',
  () => {
    const fallback = 'workspace_marker_invalid';

    assertEquals(
      systemErrorId(new Deno.errors.PermissionDenied(), fallback),
      'permission_required',
    );

    assertEquals(
      systemErrorId(new Deno.errors.NotADirectory(), fallback),
      'workspace_marker_invalid',
    );

    const defect = new Error('unexpected defect');

    assertStrictEquals(
      assertThrows(() => systemErrorId(defect, fallback)),
      defect,
    );
  },
);
