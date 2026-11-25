import { join } from '@std/path';
import { fail } from '@/core/operation.ts';
import { operation, type Trace } from '@/infrastructure/trace.ts';
import { listNamedWorkspaces, workspacesRoot } from '@/projects/marker.ts';
import { createResolve, type ResolveOutput } from '@/projects/operations/resolve.ts';

export type SelectInput = {
  directory: string;
  // `default` or a named workspace of the same project; absent means the one the directory is in.
  workspace?: string;
};

function validate({ directory }: SelectInput): string[] {
  return directory ? [] : ['directory_required'];
}

// The workspace a directory belongs to, or the named one of the same project; no Docker involved.
export function createSelect({ trace }: { trace: Trace }) {
  const Resolve = createResolve({ trace });

  return operation<SelectInput, ResolveOutput>('Workspaces.Select', trace, async (input) => {
    const errors = validate(input);

    if (errors.length) {
      return fail(...errors);
    }

    const resolved = await Resolve.execute({ directory: input.directory });

    if (!resolved.success) {
      return resolved;
    }

    const selected = input.workspace;

    if (!selected || selected === resolved.data.workspaceName) {
      return resolved;
    }

    const { manifest, projectRoot } = resolved.data;
    let folder = projectRoot;

    if (selected !== 'default') {
      const named = await listNamedWorkspaces({ manifest, projectRoot });

      if (!named.success) {
        return named;
      }

      if (!named.data.includes(selected)) {
        return fail('workspace_not_found');
      }

      folder = join(workspacesRoot(manifest, projectRoot), selected);
    }

    return Resolve.execute({ directory: folder });
  });
}
