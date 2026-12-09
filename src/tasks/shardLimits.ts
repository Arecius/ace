import { shardLimitOverride, type ShardLimits } from '@/tasks/lib/shardLimitOverride.ts';

export type ShardLimitFile = {
  path: string;
  // Global Compose options to append to the invocation prefix, after the project's own files.
  composeArguments: string[];
  // Deletes the file; a file already gone is not an error.
  remove: () => Promise<void>;
};

// Writes the override for one task or shard in `directory`, a folder the caller owns. Compose
// reads the file when the run starts, so it is removed once the run has ended.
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
