import { dirname, join } from '@std/path';
import type { Inspection } from '@/infrastructure/docker.ts';
import type { Manifest } from '@/projects/schemas.ts';

// A stack's variant: a named variant from ace.yaml (null for none) and the --set variables.
export type StackVariant = { name: string | null; set: Record<string, string> };

// Ace puts these on every service container of a stack that runs a variant, so later commands
// render the stack with the same values; a stack without them runs no variant.
export const variantLabels = {
  stack: 'dev.ace.stack',
  name: 'dev.ace.variant',
  set: 'dev.ace.set',
};

export const noVariant: StackVariant = { name: null, set: {} };

export function variantActive(variant: StackVariant): boolean {
  return variant.name !== null || Object.keys(variant.set).length > 0;
}

export function sameVariant(a: StackVariant, b: StackVariant): boolean {
  const keys = (set: Record<string, string>) => Object.keys(set).sort();

  return (
    a.name === b.name &&
    JSON.stringify(keys(a.set)) === JSON.stringify(keys(b.set)) &&
    Object.keys(a.set).every((key) => a.set[key] === b.set[key])
  );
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

// The variant the stack's service containers carry, or null when it has none (it is down). Task
// containers (Compose one-offs) do not count.
export function runningVariant(containers: Inspection[]): StackVariant | null {
  const services = containers.filter(
    (container) => container.Config?.Labels?.['com.docker.compose.oneoff'] !== 'True',
  );

  if (!services.length) {
    return null;
  }

  const labelled = services.find((container) => container.Config?.Labels?.[variantLabels.stack]);
  const labels = labelled?.Config?.Labels;

  if (!labels) {
    return noVariant;
  }

  return { name: labels[variantLabels.name] || null, set: parseSet(labels[variantLabels.set]) };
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

// The Compose file that labels every service of a stack running a variant, in the workspace's own
// `.ace` folder; removed when the stack runs none, so a stack without a variant gets no file.
export function variantLabelsFile(workspaceRoot: string): string {
  return join(workspaceRoot, '.ace', 'variant.json');
}

export async function writeVariantLabels({
  workspaceRoot,
  composeProject,
  variant,
  services,
}: {
  workspaceRoot: string;
  composeProject: string;
  variant: StackVariant;
  services: string[];
}): Promise<string | null> {
  const file = variantLabelsFile(workspaceRoot);

  if (!variantActive(variant)) {
    await Deno.remove(file).catch((error) => {
      if (!(error instanceof Deno.errors.NotFound)) {
        throw error;
      }
    });

    return null;
  }

  const labels = {
    [variantLabels.stack]: composeProject,
    [variantLabels.name]: variant.name ?? '',
    [variantLabels.set]: JSON.stringify(variant.set),
  };

  const text = `${JSON.stringify(
    { services: Object.fromEntries(services.map((name) => [name, { labels }])) },
    null,
    2,
  )}\n`;

  await Deno.mkdir(dirname(file), { recursive: true });
  await Deno.writeTextFile(file, text);

  return file;
}
