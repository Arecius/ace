import { operation } from '@/core/operation.ts';
import { composeDownArgs } from '@/docker/lib/composeDownArgs.ts';

type FetchComposeDownCommandInput = { project: string };

/** Obtains the command a user can run to take down a leftover project.
 * @returns The command as text.
 */
export const FetchComposeDownCommand = operation({
  name: 'Docker.FetchComposeDownCommand',
  process({ project }: FetchComposeDownCommandInput) {
    return ['docker', 'compose', '--project-name', project, ...composeDownArgs()].join(' ');
  },
});
