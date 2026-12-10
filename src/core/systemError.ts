const denoErrors = Object.values(Deno.errors) as (abstract new (...args: never[]) => Error)[];

// A refusal of the operating system or of Deno (a missing file, a full disk, a refused socket), as
// opposed to a defect in Ace. Deno gives those it has no class for a plain Error with a `code`.
export function isSystemError(error: unknown): error is Error {
  if (!(error instanceof Error)) {
    return false;
  }

  return (
    typeof (error as { code?: unknown }).code === 'string' ||
    denoErrors.some((kind) => error instanceof kind)
  );
}

// For a `catch` that answers a system error with `fallback`: anything else is thrown again.
export function onSystemError<T>(fallback: T): (error: unknown) => T {
  return (error) => {
    if (!isSystemError(error)) {
      throw error;
    }

    return fallback;
  };
}

// The standard permission identifier, or the caller's identifier for another system refusal.
export function systemErrorId(error: unknown, fallback: string): string {
  if (error instanceof Deno.errors.PermissionDenied) {
    return 'permission_required';
  }

  return onSystemError(fallback)(error);
}
