import { dirname, isAbsolute, join, relative, resolve, SEPARATOR } from '@std/path';

export function contains(root: string, path: string): boolean {
  const difference = relative(root, path);

  return (
    difference === '' ||
    (!isAbsolute(difference) && difference !== '..' && !difference.startsWith(`..${SEPARATOR}`))
  );
}

export async function canonical(path: string): Promise<string> {
  const absolute = resolve(path);

  try {
    return await Deno.realPath(absolute);
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) {
      throw error;
    }

    const parent = dirname(absolute);

    if (parent === absolute) {
      throw error;
    }

    return resolve(await canonical(parent), relative(parent, absolute));
  }
}

export async function containedPath(root: string, path: string): Promise<string | null> {
  const actual = await canonical(resolve(root, path));

  return !path.includes('\0') && contains(await canonical(root), actual) ? actual : null;
}

// Where Ace keeps a project's deploy record: `${XDG_STATE_HOME:-~/.local/state}/ace/<project-id>`.
// A relative XDG_STATE_HOME is ignored, as the XDG specification asks. Null without either.
export function stateDirectory(projectId: string): string | null {
  const state = Deno.env.get('XDG_STATE_HOME');
  const home = Deno.env.get('HOME');

  if (state && isAbsolute(state)) {
    return join(state, 'ace', projectId);
  }

  return home ? join(home, '.local', 'state', 'ace', projectId) : null;
}
