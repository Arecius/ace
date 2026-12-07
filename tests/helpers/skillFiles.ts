import { join } from '@std/path';

// Every file of a skill folder by its path inside it, links not followed below the folder itself.
export async function skillFiles(directory: string, inside = ''): Promise<Record<string, string>> {
  const files: Record<string, string> = {};

  for await (const entry of Deno.readDir(join(directory, inside))) {
    const path = join(inside, entry.name);

    if (entry.isDirectory) {
      Object.assign(files, await skillFiles(directory, path));
    } else {
      files[path] = await Deno.readTextFile(join(directory, path));
    }
  }

  return files;
}
