import { join } from '@std/path';
import { parse } from '@std/yaml';
import { onSystemError } from '@/core/systemError.ts';
import { type Manifest, ManifestSchema } from '@/projects/schemas.ts';

// The manifest of a folder, read only to place it; null when there is none that can be read.
export async function manifestIn(folder: string): Promise<Manifest | null> {
  try {
    const text = await Deno.readTextFile(join(folder, 'ace.yaml'));
    const parsed = ManifestSchema.safeParse(parse(text));

    return parsed.success ? parsed.data : null;
  } catch (error) {
    return error instanceof SyntaxError ? null : onSystemError(null)(error);
  }
}
