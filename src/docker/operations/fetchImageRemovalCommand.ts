import { operation } from '@/core/operation.ts';
import { removeImageArgs } from '@/docker/lib/removeImageArgs.ts';

type FetchImageRemovalCommandInput = { references: string[] };

/** Renders an image removal command for manual review.
 * @returns The command with every image reference quoted as shell data.
 */
export const FetchImageRemovalCommand = operation({
  name: 'Docker.FetchImageRemovalCommand',
  context: ({ references }: FetchImageRemovalCommandInput) => ({ references }),
  process,
});

function process({ references }: FetchImageRemovalCommandInput) {
  return ['docker', ...removeImageArgs(references.map(quote))].join(' ');
}

function quote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}
