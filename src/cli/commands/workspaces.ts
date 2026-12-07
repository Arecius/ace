import {
  createWorkspace,
  listWorkspaces,
  pruneWorkspaces,
  removeWorkspace,
  workspacePath,
} from '../workspaces.ts';
import type { Call, Outcome } from './call.ts';

// `ace workspace create|list|path|remove|prune`.
export async function workspaceCommand(call: Call): Promise<Outcome> {
  const { input, action, operands, cwd, trace, runner, signal, question } = call;
  const { refuse, complete } = call;
  const shared = { input, cwd, trace, runner, signal, question };

  call.performs(`Workspaces.${action[0].toUpperCase()}${action.slice(1)}`);

  if (action === 'create') {
    call.namesWorkspace(operands[0] ?? null);

    return complete(await createWorkspace({ ...shared, notice: call.notice }));
  }

  if (action === 'prune') {
    return complete(
      operands.length
        ? refuse(`Unexpected argument ${operands[0]}.`).result
        : await pruneWorkspaces(shared),
    );
  }

  if (action === 'remove') {
    call.namesWorkspace(operands[0] ?? null);

    return complete(await removeWorkspace(shared));
  }

  if (action === 'path') {
    call.namesWorkspace(operands[0] ?? null);

    return complete(await workspacePath(shared));
  }

  return complete(
    operands.length
      ? refuse(`Unexpected argument ${operands[0]}.`).result
      : await listWorkspaces(shared),
  );
}
