// Converts any identifier into a valid DNS label (lowercase alphanumeric and hyphens, <= 63 chars).
export function dnsLabel(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 63)
    .replace(/-+$/g, '');
}
