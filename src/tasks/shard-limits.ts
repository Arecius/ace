import { stringify } from '@std/yaml';

type ShardLimits = {
  service: string;
  cpus: number;
  // null leaves the service's memory as its Compose definition sets it.
  memoryBytes: number | null;
};

// `docker compose run` takes no --cpus or --memory, so a shard's limits go in one more Compose
// file for that run only. It sets both the service keys and `deploy.resources.limits` to the same
// values: Compose refuses the two forms with different values, and a definition may use either.
export function shardLimitOverride({ service, cpus, memoryBytes }: ShardLimits): string {
  const memory = memoryBytes === null ? {} : { memory: String(memoryBytes) };

  return stringify({
    services: {
      [service]: {
        cpus,
        ...(memoryBytes === null ? {} : { mem_limit: memoryBytes }),
        deploy: { resources: { limits: { cpus: String(cpus), ...memory } } },
      },
    },
  });
}

export type ShardLimitFile = {
  path: string;
  // Global Compose options to append to the invocation prefix, after the project's own files.
  composeArguments: string[];
  // Deletes the file; a file already gone is not an error.
  remove: () => Promise<void>;
};

// Writes the override for one shard in `directory`, a folder the caller owns, and removes it when
// asked. Compose reads the file when the run starts, so it is removed once the run has ended.
export async function writeShardLimits({
  directory,
  ...limits
}: ShardLimits & { directory: string }): Promise<ShardLimitFile> {
  const path = await Deno.makeTempFile({
    dir: directory,
    prefix: 'shard-limits-',
    suffix: '.yaml',
  });

  try {
    await Deno.writeTextFile(path, shardLimitOverride(limits));
  } catch (error) {
    await Deno.remove(path).catch(() => {});
    throw error;
  }

  return {
    path,
    composeArguments: ['-f', path],
    remove: () =>
      Deno.remove(path).catch((error) => {
        if (!(error instanceof Deno.errors.NotFound)) {
          throw error;
        }
      }),
  };
}
