import { dirname, join } from '@std/path';
import type { Inspection } from '@/infrastructure/docker.ts';
import type { Manifest } from '@/projects/schemas.ts';
import { missingAsNull } from '@/stacks/lib/missingAsNull.ts';

// A stack's variant: a named variant from ace.yaml (null for none) and the --set variables.
export type StackVariant = { name: string | null; set: Record<string, string> };

// What `writeVariant` needs to say which stack runs which variant.
type VariantSave = { workspaceRoot: string; composeProject: string; variant: StackVariant };

export const noVariant: StackVariant = { name: null, set: {} };

export function variantActive(variant: StackVariant): boolean {
  return variant.name !== null || Object.keys(variant.set).length > 0;
}

export function sameVariant(a: StackVariant, b: StackVariant): boolean {
  return (
    a.name === b.name &&
    JSON.stringify(sortedKeys(a.set)) === JSON.stringify(sortedKeys(b.set)) &&
    Object.keys(a.set).every((key) => a.set[key] === b.set[key])
  );
}

function sortedKeys(set: Record<string, string>): string[] {
  return Object.keys(set).sort();
}

function parseSet(text: string | undefined): Record<string, string> {
  try {
    const parsed = JSON.parse(text ?? '{}');

    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? Object.fromEntries(Object.entries(parsed).map(([key, value]) => [key, String(value)]))
      : {};
  } catch {
    return {};
  }
}

// The variant a running stack was brought up with: the one Ace saved for it, or none. Null when the
// stack has no service container (it is down); task containers (Compose one-offs) do not count.
export function runningVariant(
  containers: Inspection[],
  saved: StackVariant | null,
): StackVariant | null {
  if (!containers.some(isServiceContainer)) {
    return null;
  }

  return saved ?? noVariant;
}

function isServiceContainer(container: Inspection): boolean {
  return container.Config?.Labels?.['com.docker.compose.oneoff'] !== 'True';
}

// The variables of the named variant, placeholders unfilled; --set values are kept apart because
// they are taken literally.
export function variantVariables(
  manifest: Manifest,
  variant: StackVariant,
): Record<string, string> {
  return variant.name === null ? {} : (manifest.variants[variant.name]?.variables ?? {});
}

// How a variant reads in messages: `online`, `online, CRU_X=1`, or `none`. Without values, --set
// shows only names (`online, CRU_X`), for error ids, which split on `:`.
export function describeVariant(variant: StackVariant, { values = true } = {}): string {
  const parts = [
    ...(variant.name === null ? [] : [variant.name]),
    ...Object.entries(variant.set).map(([key, value]) => (values ? `${key}=${value}` : key)),
  ];

  return parts.length ? parts.join(', ') : 'none';
}

// Where Ace keeps the variant a workspace's stack runs, in the workspace's own `.ace` folder. It is
// kept beside the stack, not on its containers: a label that changes with the variant would make
// Compose recreate every service, even those whose configuration the variant leaves alone.
export function variantFile(workspaceRoot: string): string {
  return join(workspaceRoot, '.ace', 'variant.json');
}

// The variant saved for the stack, or null when none is (or the file is for another stack).
export async function readVariant(
  workspaceRoot: string,
  composeProject: string,
): Promise<StackVariant | null> {
  let text: string;

  try {
    text = await Deno.readTextFile(variantFile(workspaceRoot));
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) {
      return null;
    }

    throw error;
  }

  try {
    const parsed = JSON.parse(text);

    if (parsed?.stack !== composeProject) {
      return null;
    }

    return {
      name: typeof parsed.variant === 'string' ? parsed.variant : null,
      set: parseSet(JSON.stringify(parsed.set ?? {})),
    };
  } catch {
    return null;
  }
}

// Saves the variant the stack is rendered with; a stack without one leaves no file. A file that
// already says the same is not written again, so its time keeps saying when the variant changed.
export async function writeVariant(save: VariantSave): Promise<void> {
  const { workspaceRoot, composeProject, variant } = save;
  const file = variantFile(workspaceRoot);

  if (!variantActive(variant)) {
    await Deno.remove(file).catch(missingAsNull);

    return;
  }

  const text = `${JSON.stringify(
    { stack: composeProject, variant: variant.name, set: variant.set },
    null,
    2,
  )}\n`;

  const saved = await Deno.readTextFile(file).catch(missingAsNull);

  if (saved === text) {
    return;
  }

  await Deno.mkdir(dirname(file), { recursive: true });
  await Deno.writeTextFile(file, text);
}
