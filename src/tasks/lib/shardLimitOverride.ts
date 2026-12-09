import { stringify } from '@std/yaml';

export type ShardLimits = {
  service: string;
  cpus: number;
  // null leaves the service's memory as its Compose definition sets it.
  memoryBytes: number | null;
};

// `docker compose run` takes no --cpus or --memory, so a task's limits go in one more Compose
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

// The override file for one task or shard, written in a folder the caller owns. Compose reads the
// file when the run starts, so it is removed once the run has ended.
export function shardLimitFile(limits: ShardLimits): {
  prefix: string;
  suffix: string;
  text: string;
} {
  return { prefix: 'shard-limits-', suffix: '.yaml', text: shardLimitOverride(limits) };
}

// The global Compose options that add the override, after the project's own files.
export function shardLimitArguments(path: string): string[] {
  return ['-f', path];
}
