import { isAbsolute, relative, resolve } from '@std/path';

// The paths ace.yaml writes, relative to the checkout; those that leave it are left out.
export function insideCheckout(directory: string, projectRoot: string, files: string[]): string[] {
  return files
    .map((file) => relative(directory, resolve(projectRoot, file)))
    .filter((file) => !isAbsolute(file) && !file.startsWith('..'));
}
