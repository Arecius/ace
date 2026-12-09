export function removeImageArgs(references: string[], force?: boolean): string[] {
  return ['image', 'rm', ...(force ? ['--force'] : []), ...references];
}
