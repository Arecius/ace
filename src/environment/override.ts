import { join } from '@std/path';
import { fail, type OperationResult, succeed } from '@/core/operation.ts';
import type { State } from '@/infrastructure/state.ts';

type OverrideInput = {
  state: State;
  operationId: string;
  service: string;
  environment: Record<string, string>;
  signal?: AbortSignal;
};

type Override = {
  path: string;
  cleanup: () => Promise<OperationResult<null>>;
};

const step = 'environment_override';
const serviceName = /^[a-zA-Z0-9._-]+$/;
const variableName = /^[A-Za-z_][A-Za-z0-9_]*$/;

// Writes a task-only Compose override (JSON, which Compose reads as YAML) holding secret-bearing
// values. The path is journaled before the file exists so recovery can find a crashed artifact.
export async function writeOverride({
  state,
  operationId,
  service,
  environment,
  signal,
}: OverrideInput): Promise<OperationResult<Override>> {
  if (
    !serviceName.test(service) ||
    !Object.keys(environment).every((key) => variableName.test(key))
  ) {
    return fail('environment_invalid');
  }

  const directory = join(state.directory, 'overrides');
  const path = join(directory, `${operationId}.${crypto.randomUUID()}.json`);
  const planned = await record(state, operationId, path, 'planned', [], signal);

  if (!planned.success) {
    return planned;
  }

  const cleanup = createCleanup(state, operationId, path);

  // `$$` is Compose's escape for a literal `$`, so no value is ever interpolated.
  const escaped = Object.fromEntries(
    Object.entries(environment).map(([key, value]) => [key, value.replaceAll('$', '$$$$')]),
  );

  const content = `${JSON.stringify({ services: { [service]: { environment: escaped } } }, null, 2)}\n`;

  try {
    await Deno.mkdir(directory, { recursive: true, mode: 0o700 });
    await Deno.writeTextFile(path, content, { createNew: true, mode: 0o600 });
  } catch {
    const cleaned = await cleanup();

    return fail('override_write_failed', ...(cleaned.success ? [] : cleaned.errors));
  }

  const written = await record(state, operationId, path, 'written', [], signal);

  if (!written.success) {
    const cleaned = await cleanup();

    return fail(...written.errors, ...(cleaned.success ? [] : cleaned.errors));
  }

  return succeed({ path, cleanup });
}

// Runs `run` with the override present and removes it on every terminal path: success, failed
// result, thrown error, timeout and cancellation. A cleanup failure after a thrown error is
// journaled; the original error still propagates.
export async function withOverride<T>(
  input: OverrideInput,
  run: (path: string) => Promise<OperationResult<T>>,
): Promise<OperationResult<T>> {
  const written = await writeOverride(input);

  if (!written.success) {
    return written;
  }

  let result: OperationResult<T>;

  try {
    result = await run(written.data.path);
  } catch (error) {
    await written.data.cleanup();

    throw error;
  }

  const cleaned = await written.data.cleanup();

  if (cleaned.success) {
    return result;
  }

  return result.success ? cleaned : fail(...result.errors, ...cleaned.errors);
}

// Idempotent: once the file is gone, later calls succeed without touching disk or journal. The
// journal writes take no signal so cleanup still records itself after a cancellation.
function createCleanup(
  state: State,
  operationId: string,
  path: string,
): () => Promise<OperationResult<null>> {
  let removed = false;

  return async () => {
    if (removed) {
      return succeed(null);
    }

    try {
      await Deno.remove(path);
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) {
        await record(state, operationId, path, 'failed', ['override_cleanup_failed']);

        return fail('override_cleanup_failed');
      }
    }

    removed = true;

    return record(state, operationId, path, 'removed', []);
  };
}

async function record(
  state: State,
  operationId: string,
  path: string,
  outcome: string,
  errors: string[],
  signal?: AbortSignal,
): Promise<OperationResult<null>> {
  try {
    await state.journal(operationId, step, path, outcome, errors, signal);

    return succeed(null);
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') {
      return fail('operation_cancelled');
    }

    const message = error instanceof Error ? error.message : '';

    return fail(/^[a-z0-9_]{1,64}$/.test(message) ? message : 'state_invalid');
  }
}
