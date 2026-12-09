export function composeDownArgs(volumes?: boolean): string[] {
  return ['down', '--remove-orphans', ...(volumes ? ['--volumes'] : [])];
}
