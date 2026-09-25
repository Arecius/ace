import { assertEquals } from '@std/assert';
import { fail, failWithDetails, succeed } from '@/core/operation.ts';
import { renderEnvelope } from '@/cli/output.ts';

Deno.test('renderEnvelope plain-text includes failure details (stderr and exitCode)', () => {
  const result = failWithDetails('docker_context_invalid', {
    stderr: 'context "foo" does not exist',
    exitCode: 1,
  });

  const envelope: Parameters<typeof renderEnvelope>[0] = {
    schemaVersion: 1,
    invocationId: 'test-invocation',
    projectId: null,
    installationId: null,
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
    installationId: null,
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
    installationId: null,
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
    installationId: null,
    workspace: null,
    operation: 'host-inspect',
    result,
    report: {},
  };

  const output = renderEnvelope(envelope, false);

  assertEquals(output.includes('"key"'), true);
  assertEquals(output.includes('"value"'), true);
});
