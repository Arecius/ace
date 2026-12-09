export function removeVolumeArgs(name: string): string[] {
  return ['volume', 'rm', name];
}
