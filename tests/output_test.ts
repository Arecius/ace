import { assertEquals } from '@std/assert';
import { fail, failWithDetails, succeed } from '@/core/operation.ts';
import { exitCode, renderEnvelope } from '@/cli/output.ts';

Deno.test('renderEnvelope plain-text includes failure details (stderr and exitCode)', () => {
  const result = failWithDetails('docker_context_invalid', {
    stderr: 'context "foo" does not exist',
    exitCode: 1,
  });

  const envelope: Parameters<typeof renderEnvelope>[0] = {
    schemaVersion: 1,
    invocationId: 'test-invocation',
    projectId: null,
    workspace: null,
    operation: 'host-inspect',
    result,
    report: {},
  };

  const output = renderEnvelope(envelope, false);

  // The plain-text error line must contain the error key and message
  assertEquals(output.includes('docker_context_invalid'), true);

  // The failure details (stderr and exit code) must appear in the output
  assertEquals(
    output.includes('context "foo" does not exist'),
    true,
    'stderr text must appear in plain-text error output',
  );

  assertEquals(
    output.includes('exitCode: 1'),
    true,
    'exit code must appear in plain-text error output',
  );
});

Deno.test('renderEnvelope JSON mode is unchanged for failures with details', () => {
  const result = failWithDetails('docker_context_invalid', {
    stderr: 'context "foo" does not exist',
    exitCode: 1,
  });

  const envelope: Parameters<typeof renderEnvelope>[0] = {
    schemaVersion: 1,
    invocationId: 'test-invocation',
    projectId: null,
    workspace: null,
    operation: 'host-inspect',
    result,
    report: {},
  };

  const output = renderEnvelope(envelope, true);
  const parsed = JSON.parse(output);

  // JSON output must preserve the details field exactly as-is
  assertEquals(parsed.result.details?.stderr, 'context "foo" does not exist');
  assertEquals(parsed.result.details?.exitCode, 1);
  assertEquals(parsed.result.details?.truncated, false);
});

Deno.test('renderEnvelope plain-text for failure without details omits detail section', () => {
  const result = fail('docker_output_invalid');

  const envelope: Parameters<typeof renderEnvelope>[0] = {
    schemaVersion: 1,
    invocationId: 'test-invocation',
    projectId: null,
    workspace: null,
    operation: 'host-inspect',
    result,
    report: {},
  };

  const output = renderEnvelope(envelope, false);

  // Should contain the error key and message but no detail section
  assertEquals(output.includes('docker_output_invalid'), true);
  assertEquals(
    output.toLowerCase().includes('stderr'),
    false,
    'plain-text without details must not contain stderr',
  );
});

Deno.test('renderEnvelope plain-text success path is unchanged', () => {
  const result = succeed({ key: 'value' });

  const envelope: Parameters<typeof renderEnvelope>[0] = {
    schemaVersion: 1,
    invocationId: 'test-invocation',
    projectId: null,
    workspace: null,
    operation: 'host-inspect',
    result,
    report: {},
  };

  const output = renderEnvelope(envelope, false);

  assertEquals(output.includes('"key"'), true);
  assertEquals(output.includes('"value"'), true);
});

Deno.test("identifiers of the derive-don't-remember units have a message and an exit code", () => {
  const expected: Record<string, number> = {
    directory_required: 2,
    workspace_marker_invalid: 2,
    workspace_project_mismatch: 3,
    workspace_resolution_failed: 3,
    project_required: 2,
    project_name_invalid: 2,
    workspace_name_invalid: 2,
    stack_project_invalid: 2,
    ports_required: 2,
    port_conflict: 3,
    port_invalid: 2,
    endpoint_invalid: 2,
    endpoint_unavailable: 3,
  };

  for (const [identifier, code] of Object.entries(expected)) {
    assertEquals(exitCode(fail(identifier)), code, identifier);

    const text = renderEnvelope(
      {
        schemaVersion: 1,
        invocationId: 'i',
        projectId: null,
        workspace: null,
        operation: 'x',
        result: fail(identifier),
        report: {},
      },
      false,
    );

    assertEquals(text.includes('Check the project definition and selected operation.'), false);
  }
});

const render = (result: ReturnType<typeof fail>) =>
  renderEnvelope(
    {
      schemaVersion: 1,
      invocationId: 'i',
      projectId: null,
      workspace: null,
      operation: 'x',
      result,
      report: {},
    },
    false,
  );

Deno.test(
  'stack_already_running names the workspace and lists the services from its suffix',
  () => {
    const result = fail('stack_already_running:feature:web,store');

    assertEquals(exitCode(result), 3);
    assertEquals(
      render(result),
      'stack_already_running: Workspace feature is already running (services: web, store), so ' +
        'nothing was started and no setup or startup task ran. Use ace stack status to see it, ' +
        'ace restart to restart it or ace open to open it.\n',
    );
  },
);

Deno.test('stack_start_conflict and confirmation_required are refusals with plain messages', () => {
  assertEquals(exitCode(fail('stack_start_conflict')), 3);
  assertEquals(exitCode(fail('confirmation_required')), 2);

  assertEquals(
    render(fail('confirmation_required')),
    'confirmation_required: ace workspace remove asks you to confirm and there is no terminal to ask on. Pass --yes to confirm it.\n',
  );
});

Deno.test('every identifier with a message is returned by some code in src', async () => {
  const text = await Deno.readTextFile(new URL('../src/cli/output.ts', import.meta.url));

  const block = text.slice(
    text.indexOf('const messages'),
    text.indexOf('export function exitCode'),
  );

  const identifiers = [...block.matchAll(/^ {2}([a-z_]+):/gm)].map((match) => match[1]);

  let source = '';

  for await (const entry of Deno.readDir(new URL('../src', import.meta.url))) {
    source += entry.isDirectory
      ? await readTree(new URL(`../src/${entry.name}/`, import.meta.url))
      : '';
  }

  const missing = identifiers.filter((identifier) => !source.includes(identifier));

  assertEquals(missing, []);
});

async function readTree(directory: URL): Promise<string> {
  let text = '';

  for await (const entry of Deno.readDir(directory)) {
    const child = new URL(entry.name + (entry.isDirectory ? '/' : ''), directory);

    if (entry.isDirectory) {
      text += await readTree(child);
    } else if (entry.name.endsWith('.ts') && entry.name !== 'output.ts') {
      text += await Deno.readTextFile(child);
    }
  }

  return text;
}
