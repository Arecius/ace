/** Formats a name and its settings in order, with null when neither is present. */
export function formatNamedSettings(
  name: string | null,
  settings: Record<string, string>,
  includeValues = true,
): string | null {
  const parts = [
    ...(name === null ? [] : [name]),
    ...Object.entries(settings).map(([key, value]) => (includeValues ? `${key}=${value}` : key)),
  ];

  return parts.length ? parts.join(', ') : null;
}
