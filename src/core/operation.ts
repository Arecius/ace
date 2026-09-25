export type Success<T> = {
  success: true;
  data: T;
  errors: [];
};

export type FailureDetails = { stderr: string; exitCode: number | null; truncated: boolean };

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
): Failure {
  const truncated = output.stderr.length > MaxStderrLength;
  const stderr = output.stderr.slice(0, MaxStderrLength);

  return {
    success: false,
    errors: [error],
    details: { stderr, exitCode: output.exitCode, truncated },
  };
}
