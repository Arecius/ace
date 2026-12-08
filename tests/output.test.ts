import { assertEquals } from '@std/assert';
import { fail, failWithDetails, succeed } from '@/core/operation.ts';
import { exitCode, outputTo, renderEnvelope } from '@/cli/output.ts';

Deno.test('renderEnvelope plain-text includes failure details (stderr and exitCode)', () => {
  const result = failWithDetails('docker_context_invalid', {
    stderr: 'context "foo" does not exist',
    exitCode: 1,
  });

  const envelope: Parameters<typeof renderEnvelope>[0] = {
    schemaVersion: 2,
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
    output.includes('Exited with code 1'),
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
    schemaVersion: 2,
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
    schemaVersion: 2,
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

Deno.test('renderEnvelope plain-text success prints the data as text, not JSON', () => {
  const result = succeed({ key: 'value' });

  const envelope: Parameters<typeof renderEnvelope>[0] = {
    schemaVersion: 2,
    invocationId: 'test-invocation',
    projectId: null,
    workspace: null,
    operation: 'host-inspect',
    result,
    report: {},
  };

  const output = renderEnvelope(envelope, false);

  assertEquals(output, 'key: value\n');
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
        schemaVersion: 2,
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
      schemaVersion: 2,
      invocationId: 'i',
      projectId: null,
      workspace: null,
      operation: 'x',
      result,
      report: {},
    },
    false,
  );

Deno.test('a value that holds a colon is printed whole', () => {
  assertEquals(
    render(fail({ id: 'ops_script_missing', script: 'scripts/ops/db:backup.sh' })),
    'ops_script_missing: scripts/ops/db:backup.sh does not exist in the checkout. Create it, or ' +
      'fix the path in ace.yaml.\n',
  );

  assertEquals(
    render(
      fail({ id: 'ops_script_not_executable', script: 'ops/db:backup.sh', reason: 'not_regular' }),
    ),
    'ops_script_not_executable: ops/db:backup.sh is not a regular file. Put the script there, or ' +
      'fix the path in ace.yaml.\n',
  );

  assertEquals(
    render(fail({ id: 'deploy_temp_not_executable', folder: '/mnt/a:b/tmp' })),
    'deploy_temp_not_executable: /mnt/a:b/tmp does not allow running programs, so the script ' +
      'could not start. Point TMPDIR at a folder that does.\n',
  );

  assertEquals(
    render(fail({ id: 'stack_task_running', task: 'db:migrate' })),
    'stack_task_running: Task db:migrate is still running. Stop it with Ctrl-C in the terminal ' +
      'running it, or use ace down --force.\n',
  );

  // A message that does not name the value shows it after the identifier, as before.
  assertEquals(
    render(fail({ id: 'definition_missing', file: 'api/compose.yaml' })),
    'definition_missing:api/compose.yaml: A Compose file of the definition is missing from the ' +
      'workspace.\n',
  );
});

Deno.test(
  'stack_already_running names the workspace and lists the services from its suffix',
  () => {
    const result = fail({
      id: 'stack_already_running',
      workspace: 'feature',
      services: 'web,store',
    });

    assertEquals(exitCode(result), 3);
    assertEquals(
      render(result),
      'stack_already_running: Workspace feature is already running (services: web, store), so ' +
        'nothing was started and no setup or startup task ran. Use ace status to see it, ' +
        'ace restart to restart it or ace open to open it.\n',
    );
  },
);

Deno.test('stack_start_conflict and confirmation_required are refusals with plain messages', () => {
  assertEquals(exitCode(fail('stack_start_conflict')), 3);
  assertEquals(exitCode(fail('confirmation_required')), 2);

  assertEquals(
    render(fail('confirmation_required')),
    'confirmation_required: ace workspace remove and ace workspace prune ask you to confirm, and there is no terminal to ask on. Pass -f to confirm (workspace remove also takes --yes).\n',
  );
});

Deno.test(
  'a no on a terminal ends as a decline (3), apart from the refusals for no terminal (2)',
  () => {
    for (const declined of [
      'confirmation_declined',
      'volume_seed_declined',
      'volume_move_declined',
    ]) {
      assertEquals(exitCode(fail(declined)), 3);
      assertEquals(render(fail(declined)).includes('no terminal'), false);
    }

    for (const refused of [
      'confirmation_required',
      'volume_seed_confirmation_required',
      'volume_move_confirmation_required',
    ]) {
      assertEquals(exitCode(fail(refused)), 2);
    }

    assertEquals(
      render(fail('confirmation_declined')),
      'confirmation_declined: You answered no, so nothing was removed.\n',
    );
  },
);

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
      // The tests kept beside the code name identifiers too; they do not return them.
      text += entry.name === 'tests' ? '' : await readTree(child);
    } else if (entry.name.endsWith('.ts') && entry.name !== 'output.ts') {
      text += await Deno.readTextFile(child);
    }
  }

  return text;
}

function succeeded(operation: string, data: unknown, report: Record<string, unknown> = {}) {
  return renderEnvelope(
    {
      schemaVersion: 2,
      invocationId: 'test-invocation',
      projectId: 'shop',
      workspace: 'feature',
      operation,
      result: succeed(data),
      report,
    },
    false,
  );
}

Deno.test('plain-text up names the stack, each service state and what setup did', () => {
  const output = succeeded(
    'Workspaces.Up',
    {
      created: true,
      workspaceName: 'feature',
      projectId: 'shop',
      services: [
        { service: 'web', containerId: 'abc', state: 'unverified' },
        { service: 'db', containerId: 'def', state: 'healthy' },
      ],
    },
    { setup: { cloned: ['app'], environmentFiles: [] }, startupTasks: ['migrate'] },
  );

  assertEquals(
    output,
    [
      'Created workspace feature.',
      'shop · feature is up',
      '  web  running (no health check)',
      '  db   healthy',
      'Cloned: app',
      'Startup tasks: migrate',
      '',
    ].join('\n'),
  );
});

Deno.test('plain-text status shows an exit code and an absent service in words', () => {
  const output = succeeded('Stacks.Status', {
    services: [
      { service: 'worker', containerId: 'abc', state: 'exited', exitCode: 2 },
      { service: 'web', containerId: null, state: 'absent', exitCode: null },
    ],
  });

  assertEquals(output, 'shop · feature\n  worker  exited (code 2)\n  web     not created\n');
});

Deno.test('plain-text output adds nothing after logs, a task or exec', () => {
  for (const operation of ['Stacks.Logs', 'Tasks.Run', 'Tasks.Exec', 'Stacks.Start']) {
    assertEquals(succeeded(operation, { truncated: false, exitCode: 0 }), '', operation);
  }
});

Deno.test('plain-text output of an operation without a view is key: value lines, not JSON', () => {
  assertEquals(
    succeeded('Unknown.Operation', { name: 'x', items: [{ id: 1 }, 'two'] }),
    'name: x\nitems:\n  - id: 1\n  - two\n',
  );
});

Deno.test('outputTo writes the text as it is', () => {
  const written: string[] = [];

  const write = outputTo({
    writeSync: (bytes: Uint8Array) => {
      written.push(new TextDecoder().decode(bytes));

      return bytes.length;
    },
  });

  write('one\n');
  write('two\n');

  assertEquals(written, ['one\n', 'two\n']);
});

for (const failure of [new Deno.errors.BrokenPipe('gone'), new Error('Input/output error')]) {
  Deno.test(`outputTo discards all output after a ${failure.name}`, () => {
    let attempts = 0;

    const write = outputTo({
      writeSync: () => {
        attempts += 1;

        throw failure;
      },
    });

    write('one\n');
    write('two\n');

    assertEquals(attempts, 1);
  });
}

Deno.test(
  'error details remain visible under distinct errors while a shard wrapper adds no copy',
  () => {
    const result = failWithDetails('task_failed', { stderr: 'app failed', exitCode: 7 });

    const output = render({
      ...result,
      errors: [{ id: 'task_shard_failed' }, { id: 'task_failed' }, { id: 'cleanup_incomplete' }],
    });

    assertEquals(output.split('app failed').length - 1, 2);
    assertEquals(output.includes('cleanup_incomplete'), true);
  },
);

Deno.test('plain-text status shows each endpoint with its domain and each tunnel', () => {
  const entry = { host: 'shop.localhost', wildcard: false, proxy: true };

  const output = succeeded('Stacks.Status', {
    services: [{ service: 'web', containerId: 'abc', state: 'running', exitCode: 0 }],
    endpoints: [
      { ...entry, key: 'web', url: 'https://shop.localhost/', domain: 'shop.localhost' },
      { ...entry, key: 'mail', url: 'https://mail.shop.localhost/', domain: null },
      {
        key: 'admin',
        url: 'http://127.0.0.1:8081/',
        host: '127.0.0.1',
        proxy: false,
        domain: null,
      },
    ],
    shares: [{ endpoint: 'web', provider: 'cloudflare', url: 'https://a.example/', auth: null }],
  });

  assertEquals(
    output,
    [
      'shop · feature',
      '  web  running',
      'Endpoints',
      '  web    https://shop.localhost/       shop.localhost',
      '  mail   https://mail.shop.localhost/  not routed by the shared proxy; ace proxy up',
      '  admin  http://127.0.0.1:8081/',
      'Shared on the internet',
      '  web  https://a.example/  cloudflare',
      '',
    ].join('\n'),
  );
});
