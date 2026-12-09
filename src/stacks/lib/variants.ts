import { join } from '@std/path';
import type { Inspection } from '@/infrastructure/docker.ts';
import type { Manifest } from '@/projects/schemas.ts';

// A stack's variant: a named variant from ace.yaml (null for none) and the --set variables.
export type StackVariant = { name: string | null; set: Record<string, string> };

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

// The variant a saved file's text says, or null when there is no file (`text` null), it is for
// another stack, or it cannot be read as one.
export function savedVariant(text: string | null, composeProject: string): StackVariant | null {
  if (text === null) {
    return null;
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
