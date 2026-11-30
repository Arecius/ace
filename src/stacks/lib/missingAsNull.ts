// A file that is not there is no failure; any other refusal is. For `.catch` on a file call.
export function missingAsNull(error: unknown): null {
  if (!(error instanceof Deno.errors.NotFound)) {
    throw error;
  }

  return null;
}
