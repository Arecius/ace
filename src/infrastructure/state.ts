import { isAbsolute, join } from '@std/path';
import { z } from 'zod';
import { fail, type OperationResult, succeed } from '@/core/operation.ts';
import { type Registry, RegistrySchema } from '@/workspaces/schemas.ts';

export function stateDirectory(): string {
  const override = Deno.env.get('ACE_STATE_DIR');

  if (override) {
    return isAbsolute(override) ? override : '';
  }

  const home = Deno.env.get('HOME') ?? '';

  return Deno.build.os === 'darwin'
    ? join(home, 'Library/Application Support/ace')
    : join(Deno.env.get('XDG_STATE_HOME') ?? join(home, '.local/state'), 'ace');
}

export async function atomicWrite(path: string, value: unknown): Promise<void> {
  await atomicWriteBytes(path, new TextEncoder().encode(`${JSON.stringify(value, null, 2)}\n`));
}

async function atomicWriteBytes(path: string, data: Uint8Array): Promise<void> {
  const temporary = `${path}.${crypto.randomUUID()}.tmp`;

  try {
    const file = await Deno.open(temporary, {
      createNew: true,
      write: true,
      mode: 0o600,
    });

    try {
      await writeAll(file, data);
      await file.sync();
    } finally {
      file.close();
    }

    await Deno.rename(temporary, path);
  } finally {
    await removeIfPresent(temporary);
  }
}

async function writeAll(file: Deno.FsFile, data: Uint8Array): Promise<void> {
  let offset = 0;

  while (offset < data.length) {
    offset += await file.write(data.subarray(offset));
  }
}

async function removeIfPresent(path: string, options?: Deno.RemoveOptions): Promise<void> {
  try {
    await Deno.remove(path, options);
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) {
      throw error;
    }
  }
}

async function readIfPresent(path: string): Promise<string | null> {
  try {
    return await Deno.readTextFile(path);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) {
      return null;
    }

    throw error;
  }
}

function waitForWake(delay: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();

      return;
    }

    let timer: ReturnType<typeof setTimeout>;

    const wake = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', wake);
      resolve();
    };

    timer = setTimeout(wake, delay);

    signal?.addEventListener('abort', wake, { once: true });
  });
}

function boundaryError(error: unknown): string {
  return error instanceof Deno.errors.PermissionDenied || error instanceof Deno.errors.NotCapable
    ? 'permission_required'
    : 'state_invalid';
}

export type LockConfig = {
  lockWaitMs?: number;
  lockBackoffMs?: number;
  heartbeatMs?: number;
  staleAfterMs?: number;
};

// Liveness of a recorded lock owner: only 'absent' is proof that allows reclamation.
export type ProcessProbe = (
  pid: number,
  processStart: string | null,
) => Promise<'alive' | 'absent' | 'unknown'>;

export type StateOptions = {
  lockConfig?: LockConfig;
  processProbe?: ProcessProbe;
};

const defaultLockConfig: Required<LockConfig> = {
  lockWaitMs: 30_000,
  lockBackoffMs: 150,
  heartbeatMs: 5_000,
  staleAfterMs: 30_000,
};

function resolveLockConfig(overrides: LockConfig = {}): Required<LockConfig> {
  const config = {
    lockWaitMs: overrides.lockWaitMs ?? defaultLockConfig.lockWaitMs,
    lockBackoffMs: overrides.lockBackoffMs ?? defaultLockConfig.lockBackoffMs,
    heartbeatMs: overrides.heartbeatMs ?? defaultLockConfig.heartbeatMs,
    staleAfterMs: overrides.staleAfterMs ?? defaultLockConfig.staleAfterMs,
  };

  const positive = Object.values(config).every((value) => Number.isFinite(value) && value > 0);

  if (!positive || config.heartbeatMs >= config.staleAfterMs) {
    throw new Error('lock_config_invalid');
  }

  return config;
}

const LockOwnerSchema = z.strictObject({
  host: z.string().min(1),
  pid: z.number().int().positive(),
  processStart: z.string().min(1).nullable(),
  operationId: z.string().min(1),
  token: z.uuid(),
  acquiredAt: z.iso.datetime(),
  heartbeatAt: z.iso.datetime(),
});

type LockOwner = z.infer<typeof LockOwnerSchema>;

// Missing, legacy, or malformed owner records yield null: they are never proof of a dead owner.
async function readOwner(lockPath: string): Promise<LockOwner | null> {
  const text = await readIfPresent(join(lockPath, 'owner.json'));

  if (text === null) {
    return null;
  }

  try {
    const parsed = LockOwnerSchema.safeParse(JSON.parse(text));

    return parsed.success ? parsed.data : null;
  } catch (error) {
    if (error instanceof SyntaxError) {
      return null;
    }

    throw error;
  }
}

// undefined: the probe is unavailable (e.g. no run permission for ps); null: no such process.
async function processStartOf(pid: number): Promise<string | null | undefined> {
  try {
    const { code, stdout } = await new Deno.Command('ps', {
      args: ['-o', 'lstart=', '-p', String(pid)],
      env: { LC_ALL: 'C' },
      stdin: 'null',
      stdout: 'piped',
      stderr: 'null',
    }).output();

    const started = new TextDecoder().decode(stdout).trim();

    if (code === 0 && started) {
      return started;
    }

    return code === 1 && !started ? null : undefined;
  } catch (error) {
    if (
      error instanceof Deno.errors.NotCapable ||
      error instanceof Deno.errors.PermissionDenied ||
      error instanceof Deno.errors.NotFound
    ) {
      return undefined;
    }

    throw error;
  }
}

const probeProcess: ProcessProbe = async (pid, processStart) => {
  const started = await processStartOf(pid);

  if (started === undefined) {
    return 'unknown';
  }

  if (started === null) {
    return 'absent';
  }

  // A different start time under the same PID means the recorded process exited and the PID was reused.
  return processStart !== null && started !== processStart ? 'absent' : 'alive';
};

type FlowStorage = {
  getStore(): string[] | undefined;
  run<R>(store: string[], action: () => R): R;
};

// Held locks are tracked per async flow. The specifier stays non-literal because `@types/node`
// is not installed in the manual node_modules directory, so a static import fails `deno check`.
const asyncHooks = 'node:async_hooks';

const { AsyncLocalStorage } = (await import(asyncHooks)) as {
  AsyncLocalStorage: new () => FlowStorage;
};

// Lock order within one flow: workspace locks, then the registry, then journals.
function lockRank(key: string): number {
  if (key === 'registry') {
    return 1;
  }

  return key.startsWith('journal-') ? 2 : 0;
}

const operationIdPattern = /^[a-zA-Z0-9_-]{1,128}$/;
const stepPattern = /^[a-zA-Z0-9_.:-]{1,64}$/;

const JournalRecordSchema = z.strictObject({
  sequence: z.number().int().positive(),
  operationId: z.string().regex(operationIdPattern),
  step: z.string().regex(stepPattern),
  target: z.string().min(1),
  outcome: z.string().regex(stepPattern),
  errors: z.array(z.string().regex(/^[a-z0-9_]{1,64}$/)),
  timestamp: z.iso.datetime(),
});

export type JournalRecord = z.infer<typeof JournalRecordSchema>;

type JournalScan = {
  records: JournalRecord[];
  lines: string[];
  intact: boolean;
  terminated: boolean;
};

// Accepts a complete final record without its newline (a crash between the record and the newline).
function scanJournal(text: string, operationId: string): JournalScan {
  const terminated = text === '' || text.endsWith('\n');
  const candidates = text.split('\n');
  const complete = terminated ? candidates.slice(0, -1) : candidates;
  const records: JournalRecord[] = [];
  const lines: string[] = [];

  for (const line of complete) {
    const record = parseJournalLine(line);

    if (!record || record.operationId !== operationId || record.sequence !== records.length + 1) {
      return { records, lines, intact: false, terminated };
    }

    records.push(record);
    lines.push(line);
  }

  return { records, lines, intact: true, terminated };
}

function parseJournalLine(line: string): JournalRecord | null {
  try {
    const parsed = JournalRecordSchema.safeParse(JSON.parse(line));

    return parsed.success ? parsed.data : null;
  } catch (error) {
    if (error instanceof SyntaxError) {
      return null;
    }

    throw error;
  }
}

export function createState(directory: string, options: StateOptions = {}) {
  const config = resolveLockConfig(options.lockConfig);
  const probe = options.processProbe ?? probeProcess;
  const heldLocks = new AsyncLocalStorage();
  let selfStart: Promise<string | null> | undefined;

  function ownStartToken(): Promise<string | null> {
    selfStart ??= processStartOf(Deno.pid).then((started) => started ?? null);

    return selfStart;
  }

  async function read(): Promise<OperationResult<Registry>> {
    try {
      const parsed = RegistrySchema.safeParse(
        JSON.parse(await Deno.readTextFile(join(directory, 'registry.json'))),
      );

      if (!parsed.success) {
        return fail('state_invalid');
      }

      const registry = parsed.data;

      if (!validRegistry(registry)) {
        return fail('state_invalid');
      }

      return succeed(registry);
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) {
        return succeed({
          schemaVersion: 1,
          revision: 0,
          installations: {},
          workspaces: {},
          reservations: [],
        });
      }

      return fail(boundaryError(error));
    }
  }

  function heartbeatStale(owner: LockOwner): boolean {
    return Date.now() - Date.parse(owner.heartbeatAt) >= config.staleAfterMs;
  }

  // Only a same-host owner can be proven dead: it needs an expired heartbeat AND a local probe
  // showing its process is gone. A local probe says nothing about another host's PID, so a
  // foreign owner is never reclaimed; a stale one is reported for `ace recover` instead.
  async function reclaimable(owner: LockOwner): Promise<boolean> {
    if (owner.host !== Deno.hostname() || !heartbeatStale(owner)) {
      return false;
    }

    return (await probe(owner.pid, owner.processStart)) === 'absent';
  }

  // Check whether an ownerless/malformed/legacy lock directory is old enough to reclaim
  // based on filesystem modification time.
  async function isOwnerlessStale(lockPath: string): Promise<boolean> {
    try {
      const stat = await Deno.stat(lockPath);

      return !!(stat.mtime && Date.now() - stat.mtime.getTime() >= config.staleAfterMs);
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) {
        return false;
      }

      throw error;
    }
  }

  // Atomic write of owner.json: stage a complete validated owner in a unique sibling
  // directory and atomically rename that sibling into the final lock path, eliminating
  // the mkdir-to-owner.json crash window.  On contention or error, clean up staging.
  async function atomicWriteOwner(lockPath: string, owner: LockOwner): Promise<void> {
    const staging = `${lockPath}~staging-${crypto.randomUUID()}`;

    try {
      await Deno.mkdir(staging, { mode: 0o700 });

      try {
        await atomicWrite(join(staging, 'owner.json'), owner);
        await Deno.rename(staging, lockPath);
      } catch (error) {
        // If the rename fails because another process already claimed it, clean up staging.
        await removeIfPresent(staging);

        throw error;
      }
    } catch (error) {
      await removeIfPresent(staging);

      throw error;
    }
  }

  // Atomic write of owner.json within an existing lock directory: updates only the file,
  // re-checking the token first.  Used by heartbeat refresh where the lock directory already
  // exists and is non-empty (atomicWriteOwner's staging+rename would fail).
  async function atomicRefreshOwner(path: string, owner: LockOwner): Promise<void> {
    const current = await readOwner(path);

    if (current?.token !== owner.token) {
      return;
    }

    await atomicWrite(join(path, 'owner.json'), {
      ...owner,
      heartbeatAt: new Date().toISOString(),
    });
  }

  // Waiters that judged the same owner stale serialize on a guard directory and re-check the
  // token, so a reclaimer never removes a lock that a newer owner acquired in the meantime.
  // Also handles ownerless/malformed/legacy directories: reclaims only after staleAfterMs
  // based on filesystem age, with an immediate re-read/re-stat before removal so fresh valid
  // metadata wins.
  async function reclaim(path: string, stale: LockOwner | null): Promise<void> {
    const guard = `${path}~reclaim`;

    try {
      await Deno.mkdir(guard, { mode: 0o700 });
    } catch (error) {
      if (!(error instanceof Deno.errors.AlreadyExists)) {
        throw error;
      }

      await clearAbandonedGuard(guard);

      return;
    }

    try {
      const current = await readOwner(path);

      // For a recorded owner: only reclaim if the token matches (same lock) and it's stale.
      if (stale !== null && current?.token === stale.token) {
        await removeIfPresent(path, { recursive: true });

        return;
      }

      // For ownerless/malformed/legacy: check filesystem age before removing.
      if (stale === null) {
        try {
          const stat = await Deno.stat(path);

          if (stat.mtime && Date.now() - stat.mtime.getTime() >= config.staleAfterMs) {
            // Re-read/re-stat before removal so fresh valid metadata wins.
            const reRead = await readOwner(path);

            if (reRead === null) {
              await removeIfPresent(path, { recursive: true });
            }
          }
        } catch (error) {
          if (!(error instanceof Deno.errors.NotFound)) {
            throw error;
          }
        }
      }
    } finally {
      await removeIfPresent(guard);
    }
  }

  // The guard is held for a few filesystem calls; one older than the lease belongs to a crashed reclaimer.
  async function clearAbandonedGuard(guard: string): Promise<void> {
    try {
      const { mtime } = await Deno.stat(guard);

      if (mtime && Date.now() - mtime.getTime() >= config.staleAfterMs) {
        await removeIfPresent(guard);
      }
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) {
        throw error;
      }
    }
  }

  function startHeartbeat(path: string, owner: LockOwner): () => Promise<void> {
    let pending = Promise.resolve();
    let stopped = false;

    // Best effort: a missed beat only lets the lease lapse, and reclamation still needs a dead PID.
    const beat = async () => {
      if (stopped) {
        return;
      }

      try {
        await atomicRefreshOwner(path, owner);
      } catch {
        stopped = true;
      }
    };

    const timer = setInterval(() => {
      pending = pending.then(beat);
    }, config.heartbeatMs);

    return async () => {
      stopped = true;
      clearInterval(timer);
      await pending;
    };
  }

  async function release(path: string, token: string): Promise<void> {
    const current = await readOwner(path);

    if (current?.token !== token) {
      return;
    }

    await removeIfPresent(join(path, 'owner.json'));
    await Deno.remove(path);
  }

  async function lock<T>(
    key: string,
    operationId: string,
    action: () => Promise<OperationResult<T>>,
    signal?: AbortSignal,
  ): Promise<OperationResult<T>> {
    if (!directory || !/^[a-zA-Z0-9_.-]+$/.test(key)) {
      return fail('state_invalid');
    }

    const held = heldLocks.getStore() ?? [];

    if (held.some((heldKey) => lockRank(heldKey) >= lockRank(key))) {
      throw new Error('lock_order_violation');
    }

    const path = join(directory, 'locks', key);

    try {
      await Deno.mkdir(join(directory, 'locks'), {
        recursive: true,
        mode: 0o700,
      });

      const deadline = performance.now() + config.lockWaitMs;
      let queued = false;

      while (!(await tryCreate(path))) {
        queued = true;

        if (signal?.aborted) {
          return fail('operation_cancelled');
        }

        const owner = await readOwner(path);
        // stale is LockOwner when the owner exists and is reclaimable, false otherwise.
        const stale = owner !== null && (await reclaimable(owner)) ? owner : false;

        // Ownerless/malformed/legacy: check filesystem age for reclamation.
        const ownerlessStale = owner === null && (await isOwnerlessStale(path));

        if (!stale && !ownerlessStale && performance.now() >= deadline) {
          const foreign = owner && owner.host !== Deno.hostname() && heartbeatStale(owner);

          return foreign
            ? fail('operation_busy', `lock_foreign_host:${owner.host}`)
            : fail('operation_busy');
        }

        if (stale || ownerlessStale) {
          await reclaim(path, stale === false ? null : (stale as LockOwner));
        } else {
          await waitForWake(config.lockBackoffMs, signal);
        }
      }

      const acquiredAt = new Date().toISOString();

      const owner: LockOwner = {
        host: Deno.hostname(),
        pid: Deno.pid,
        processStart: await ownStartToken(),
        operationId,
        token: crypto.randomUUID(),
        acquiredAt,
        heartbeatAt: acquiredAt,
      };

      let stopHeartbeat = () => Promise.resolve();

      try {
        // Cancellation applies only to callers that queued behind another owner;
        // an uncontended caller keeps running so failure state can still persist.
        if (queued && signal?.aborted) {
          return fail('operation_cancelled');
        }

        await atomicWriteOwner(path, owner);

        if (queued && signal?.aborted) {
          return fail('operation_cancelled');
        }

        stopHeartbeat = startHeartbeat(path, owner);

        return await heldLocks.run([...held, key], action);
      } finally {
        await stopHeartbeat();
        await releaseAcquired(path, owner.token);
      }
    } catch (error) {
      if (error instanceof Error && error.message === 'lock_order_violation') {
        throw error;
      }

      return fail(boundaryError(error));
    }
  }

  // Before owner.json exists the directory is ours by construction; afterwards only our token releases it.
  async function releaseAcquired(path: string, token: string): Promise<void> {
    if ((await readIfPresent(join(path, 'owner.json'))) === null) {
      await removeIfPresent(path);

      return;
    }

    await release(path, token);
  }

  async function update<T>(
    operationId: string,
    mutate: (registry: Registry) => Promise<OperationResult<T>> | OperationResult<T>,
    signal?: AbortSignal,
  ): Promise<OperationResult<T>> {
    return lock(
      'registry',
      operationId,
      async () => {
        const loaded = await read();

        if (!loaded.success) {
          return loaded;
        }

        const before = structuredClone(loaded.data);
        const result = await mutate(loaded.data);

        if (!result.success) {
          return result;
        }

        loaded.data.revision += 1;

        if (!RegistrySchema.safeParse(loaded.data).success || !validRegistry(loaded.data)) {
          return fail('state_invalid');
        }

        await atomicWrite(join(directory, 'registry.backup.json'), before);
        await atomicWrite(join(directory, 'registry.json'), loaded.data);

        return result;
      },
      signal,
    );
  }

  function journalPath(operationId: string): string {
    return join(directory, 'journals', `${operationId}.jsonl`);
  }

  async function journal(
    operationId: string,
    step: string,
    target: string,
    outcome: string,
    errors?: string[],
    signal?: AbortSignal,
  ): Promise<void> {
    const entry = {
      sequence: 1,
      operationId,
      step,
      target,
      outcome,
      errors: errors ?? [],
      timestamp: new Date().toISOString(),
    };

    if (!JournalRecordSchema.safeParse(entry).success) {
      throw new Error('state_invalid');
    }

    const appended = await lock(
      `journal-${operationId}`,
      operationId,
      async () => {
        await Deno.mkdir(join(directory, 'journals'), { recursive: true, mode: 0o700 });

        const path = journalPath(operationId);
        const scan = scanJournal((await readIfPresent(path)) ?? '', operationId);

        if (!scan.intact) {
          return fail('state_invalid');
        }

        const boundary = scan.terminated ? '' : '\n';

        const record = JSON.stringify({
          ...entry,
          sequence: scan.records.length + 1,
          timestamp: new Date().toISOString(),
        });

        const file = await Deno.open(path, { create: true, append: true, mode: 0o600 });

        try {
          await writeAll(file, new TextEncoder().encode(`${boundary}${record}\n`));
          await file.sync();
        } finally {
          file.close();
        }

        return succeed(null);
      },
      signal,
    );

    if (!appended.success) {
      if (appended.errors.includes('operation_cancelled')) {
        throw new DOMException('operation_cancelled', 'AbortError');
      }

      throw new Error(appended.errors.join(','));
    }
  }

  async function replay(operationId: string): Promise<OperationResult<JournalRecord[]>> {
    if (!operationIdPattern.test(operationId)) {
      return fail('state_invalid');
    }

    try {
      const scan = scanJournal((await readIfPresent(journalPath(operationId))) ?? '', operationId);

      return scan.intact ? succeed(scan.records) : fail('state_invalid');
    } catch (error) {
      return fail(boundaryError(error));
    }
  }

  // Rewrites the journal to its longest valid prefix through a same-directory atomic rename.
  async function recoverJournal(
    operationId: string,
    signal?: AbortSignal,
  ): Promise<OperationResult<{ retained: number; rewritten: boolean }>> {
    if (!operationIdPattern.test(operationId)) {
      return fail('state_invalid');
    }

    return lock<{ retained: number; rewritten: boolean }>(
      `journal-${operationId}`,
      operationId,
      async () => {
        const path = journalPath(operationId);
        const text = await readIfPresent(path);

        if (text === null) {
          return succeed({ retained: 0, rewritten: false });
        }

        const scan = scanJournal(text, operationId);

        if (scan.intact && scan.terminated) {
          return succeed({ retained: scan.records.length, rewritten: false });
        }

        const prefix = scan.lines.map((line) => `${line}\n`).join('');
        await atomicWriteBytes(path, new TextEncoder().encode(prefix));

        return succeed({ retained: scan.records.length, rewritten: true });
      },
      signal,
    );
  }

  return {
    directory,
    read,
    lock,
    update,
    journal,
    replay,
    recoverJournal,
  };
}

async function tryCreate(path: string): Promise<boolean> {
  try {
    await Deno.mkdir(path, { mode: 0o700 });

    return true;
  } catch (error) {
    if (error instanceof Deno.errors.AlreadyExists) {
      return false;
    }

    throw error;
  }
}

export type State = ReturnType<typeof createState>;

function validRegistry(registry: Registry): boolean {
  const installations = Object.entries(registry.installations);
  const workspaces = Object.entries(registry.workspaces);
  const names = new Set<string>();
  const namespaces = new Set<string>();
  const tuples = new Set<string>();
  const keys = new Set<string>();

  if (
    installations.some(
      ([id, installation]) =>
        id !== installation.id ||
        !isAbsolute(installation.primaryRoot) ||
        !isAbsolute(installation.primaryManifest),
    )
  ) {
    return false;
  }

  for (const [id, workspace] of workspaces) {
    const name = `${workspace.installationId}:${workspace.name}`;

    if (
      id !== workspace.id ||
      !registry.installations[workspace.installationId] ||
      !isAbsolute(workspace.root) ||
      names.has(name) ||
      namespaces.has(workspace.composeProject)
    ) {
      return false;
    }

    names.add(name);
    namespaces.add(workspace.composeProject);
  }

  for (const reservation of registry.reservations) {
    const tuple = `${reservation.host}:${reservation.port}:${reservation.protocol}`;
    const key = `${reservation.workspaceId}:${reservation.key}`;

    if (!registry.workspaces[reservation.workspaceId] || tuples.has(tuple) || keys.has(key)) {
      return false;
    }

    tuples.add(tuple);
    keys.add(key);
  }

  return true;
}
