import { assertEquals } from '@std/assert';
import { ListHelpWarnings } from '@/deploys/operations/listHelpWarnings.ts';
import { withProject } from './fakes.ts';

Deno.test('Deploys.ListHelpWarnings returns missing help and summaries in declaration order', () =>
  withProject(
    {
      staging: { argv: ['deploy-it'] },
      production: {
        script: 'deploy.sh',
        status: 'missing.sh',
        ops: { a: { argv: ['check'] }, b: { script: 'help.sh' } },
      },
    },
    {
      'deploy.sh': { text: '#!/bin/sh\nexit 0\n' },
      'help.sh': { text: '#!/bin/sh\n# ace: Shows the logs.\nexit 0\n' },
    },
    async ({ context }) => {
      assertEquals(await ListHelpWarnings.execute({ context }), [
        { environment: 'production', task: null, script: 'deploy.sh', problem: 'no_help' },
        { environment: 'production', task: null, script: 'missing.sh', problem: 'unreadable' },
        { environment: 'production', task: 'a', script: null, problem: 'no_summary' },
      ]);
    },
  ),
);
