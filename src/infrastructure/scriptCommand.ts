// A script path as written, made explicitly relative when it has no directory part so the file
// runs instead of a program of that name on PATH.
export function scriptCommand(script: string): string {
  return script.includes('/') ? script : `./${script}`;
}
