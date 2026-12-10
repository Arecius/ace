import { FetchFolder } from '@/slots/operations/fetchFolder.ts';

// The folder of the machine's slot pool: the one given, else the pool's own, looked for only now
// because finding it may write a probe file.
export function slotsFolder(given?: () => string): Promise<string> {
  return given ? Promise.resolve(given()) : FetchFolder.execute({});
}
