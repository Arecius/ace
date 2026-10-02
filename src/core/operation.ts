export type Success<T> = {
  success: true;
  data: T;
  errors: [];
};

export type FailureDetails = {
  stderr: string;
  exitCode: number | null;
  truncated: boolean;
  // The tool that refused (`git`, `docker`, `docker compose`), when it is known.
  tool?: string;
};

export type Failure = {
  success: false;
  errors: string[];
  details?: FailureDetails;
};

export type OperationResult<T> = Success<T> | Failure;

export type Operation<I = void, O = void> = {
  execute(input: I): Promise<OperationResult<O>>;
};

export function succeed<T>(data: T): Success<T> {
  return {
    success: true,
    data,
    errors: [],
  };
}

export const MaxStderrLength = 2000;

export function fail(...errors: string[]): Failure {
  return { success: false, errors };
}

export function failWithDetails(
  error: string,
  output: { stderr: string; exitCode: number | null },
  tool?: string,
): Failure {
  const truncated = output.stderr.length > MaxStderrLength;
  const stderr = output.stderr.slice(0, MaxStderrLength);

  return {
    success: false,
    errors: [error],
    details: { stderr, exitCode: output.exitCode, truncated, ...(tool ? { tool } : {}) },
  };
}

const permissionRefusal = /permission denied|operation not permitted|access is denied/i;

// A tool's refusal keeps the tool's own message. A permission refusal is reported as such, never
// as the generic identifier the caller would use for any other refusal.
export function toolFailure(
  tool: string,
  error: string,
  output: { stderr: string; exitCode: number | null },
): Failure {
  return failWithDetails(
    permissionRefusal.test(output.stderr) ? 'permission_denied' : error,
    output,
    tool,
  );
}

// The same failure under another identifier, keeping the tool's message.
export function renameFailure(failure: Failure, error: string): Failure {
  return { ...failure, errors: [error] };
}
