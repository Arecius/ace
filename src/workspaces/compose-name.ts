import { resolve } from '@std/path';
import { fail, type OperationResult, succeed } from '@/core/operation.ts';

const maxSegmentLength = 20;

function validate({ project, workspace }: { project: string; workspace: string }): string[] {
  const errors: string[] = [];

  if (!project.trim()) {
    errors.push('project_name_invalid');
  }

  if (!workspace.trim()) {
    errors.push('workspace_name_invalid');
  }

  return errors;
}

function slug(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '-')
    .slice(0, maxSegmentLength);
}

// What every Compose project name of a project starts with.
export function composeNamePrefix(project: string): string {
  return `ace-${slug(project)}-`;
}

// Whether a Compose project name has the shape this module gives a workspace of `project`:
// the prefix, a workspace part and eight hex digits. Another project whose id starts with this
// one's can have names of the same shape; nothing but the name tells them apart here.
export function hasComposeNameShape(project: string, name: string): boolean {
  const rest = name.startsWith(composeNamePrefix(project))
    ? name.slice(composeNamePrefix(project).length)
    : '';

  return /^[a-z0-9_-]{1,20}-[0-9a-f]{8}$/.test(rest);
}

// `folder` must be the real path of the workspace root (callers canonicalise it); it is only
// lexically normalised here (absolute, `.`/`..` collapsed, no trailing slash) so spellings of the
// same path hash alike. A relative folder is resolved against the current directory.
export async function composeProjectName({
  project,
  workspace,
  folder,
}: {
  project: string;
  workspace: string;
  folder: string;
}): Promise<OperationResult<string>> {
  const errors = validate({ project, workspace });

  if (errors.length) {
    return fail(...errors);
  }

  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(resolve(folder)));

  const hash = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0'))
    .join('')
    .slice(0, 8);

  return succeed(`${composeNamePrefix(project)}${slug(workspace)}-${hash}`);
}
