import { logOperation, type Trace } from '@/core/trace.ts';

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

// An error inside the code: its identifier and the named parameters that say what it is about.
export type RejectionError = {
  id: string;
  [parameter: string]: string | number | boolean | null;
};

// The one place that writes an error as `id:value:value`, the form the command line's results
// and the logs still carry: the identifier, then its parameters in the order they were given.
export function legacyIdentifier(error: RejectionError): string {
  const values = Object.entries(error)
    .filter(([parameter]) => parameter !== 'id')
    .map(([, value]) => String(value));

  return [error.id, ...values].join(':');
}

// An identifier alone as the object an error is inside the code.
export function rejectionError(error: string | RejectionError): RejectionError {
  return typeof error === 'string' ? { id: error } : error;
}

// A business failure: the one exception an operation raises for a refusal. It carries error
// identifiers, the fields that go with them (what was refused, never text glued to the identifier)
// and, when a tool refused, what the tool said. Anything else that is thrown is a defect.
export class Rejection extends Error {
  readonly errors: RejectionError[];

  readonly fields: Record<string, unknown>;

  readonly details?: FailureDetails;

  constructor(
    given: (string | RejectionError)[],
    { fields = {}, details }: { fields?: Record<string, unknown>; details?: FailureDetails } = {},
  ) {
    const errors = given.map(rejectionError);

    super(errors.map(legacyIdentifier).join(', '));
    this.name = 'Rejection';
    this.errors = errors;
    this.fields = fields;
    this.details = details;
  }
}

// An identifier alone is written as its string; one that carries data, as an object with the
// identifier and its named parameters.
export function reject(...errors: (string | RejectionError)[]): never {
  throw new Rejection(errors);
}

// A rejection with the fields that say what was refused.
export function rejectWith(error: string | RejectionError, fields: Record<string, unknown>): never {
  throw new Rejection([error], { fields });
}

// A tool's refusal as a rejection, under the rules of `toolFailure`.
export function rejectTool(
  tool: string,
  error: string | RejectionError,
  output: { stderr: string; exitCode: number | null },
  fields: Record<string, unknown> = {},
): never {
  const { errors, details } = toolFailure(tool, rejectionError(error).id, output);
  const [refusal] = errors;

  throw new Rejection([refusal === 'permission_denied' ? refusal : error], { fields, details });
}

export type Executable<I, O> = {
  execute(input: I): Promise<O>;
};

type Definition<I, L, O> = {
  // The domain-scoped name, as in the logs: `Stacks.Stop`.
  name: string;
  trace: Trace;
  // The identifiers of this call for the log lines.
  context?: (input: I) => Record<string, unknown>;
  // Every refusal lives here; what it loads reaches `process` as its second argument.
  validate?: (input: I) => L | Promise<L>;
  process: (input: I, loaded: Awaited<L>) => O | Promise<O>;
};

// The base of every operation: runs the validation, then the process, and writes the start and
// the end of the call (`completed`, `rejected` with its identifiers, or `failed`) to the trace.
// The operation returns its data; a refusal is a `Rejection` it raises.
export function operation<I, O, L = void>({
  name,
  trace,
  context = () => ({}),
  validate,
  process,
}: Definition<I, L, O>): Executable<I, O> {
  return {
    async execute(input) {
      const identifiers = context(input);

      logOperation(trace, name, 'started', identifiers);

      try {
        const loaded = (validate ? await validate(input) : undefined) as Awaited<L>;
        const data = await process(input, loaded);

        logOperation(trace, name, 'completed', identifiers);

        return data;
      } catch (error) {
        if (error instanceof Rejection) {
          logOperation(trace, name, 'rejected', {
            ...identifiers,
            errors: error.errors.map(legacyIdentifier),
          });
        } else {
          logOperation(trace, name, 'failed', { ...identifiers, errors: ['internal_error'] });
        }

        throw error;
      }
    },
  };
}

// The result of a rejection, for a caller that still reads results.
export function failureOf({ errors, details }: Rejection): Failure {
  return {
    success: false,
    errors: errors.map(legacyIdentifier),
    ...(details ? { details } : {}),
  };
}

// Bridge, for a caller not yet moved: the outcome of an operation of the base above as the result
// an older caller reads. The rejection's fields land in the trace's report, where such a caller
// looks for them; a caller that has no trace passes null. Removed with the last operation that
// returns results.
export async function attempt<T>(
  trace: Trace | null,
  run: () => Promise<T>,
): Promise<OperationResult<T>> {
  try {
    return succeed(await run());
  } catch (error) {
    if (!(error instanceof Rejection)) {
      throw error;
    }

    if (trace) {
      Object.assign(trace.report, error.fields);
    }

    return failureOf(error);
  }
}

// Bridge, the other way: the data of an operation that returns results, or its failure as a
// rejection. Each string of the result becomes an identifier whole, so it renders as it was.
// Removed with the last operation that returns results.
export function unwrap<T>(result: OperationResult<T>, fields: Record<string, unknown> = {}): T {
  if (result.success) {
    return result.data;
  }

  throw new Rejection(result.errors, { fields, details: result.details });
}
