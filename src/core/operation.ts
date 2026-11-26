import { currentTrace, logOperation, runWithTrace, type Trace } from '@/core/trace.ts';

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

// An error: its identifier and the named parameters that say what it is about.
export type RejectionError = {
  id: string;
  [parameter: string]: string | number | boolean | null;
};

export type Failure = {
  success: false;
  errors: RejectionError[];
  details?: FailureDetails;
  // What the rejection said it was about, when a bridge without a trace turned it into a result.
  fields?: Record<string, unknown>;
};

export type OperationResult<T> = Success<T> | Failure;

export function succeed<T>(data: T): Success<T> {
  return {
    success: true,
    data,
    errors: [],
  };
}

export const MaxStderrLength = 2000;

// An identifier alone as the object an error is.
export function rejectionError(error: string | RejectionError): RejectionError {
  return typeof error === 'string' ? { id: error } : error;
}

export function fail(...errors: (string | RejectionError)[]): Failure {
  return { success: false, errors: errors.map(rejectionError) };
}

export function failWithDetails(
  error: string | RejectionError,
  output: { stderr: string; exitCode: number | null },
  tool?: string,
): Failure {
  const truncated = output.stderr.length > MaxStderrLength;
  const stderr = output.stderr.slice(0, MaxStderrLength);

  return {
    success: false,
    errors: [rejectionError(error)],
    details: { stderr, exitCode: output.exitCode, truncated, ...(tool ? { tool } : {}) },
  };
}

const permissionRefusal = /permission denied|operation not permitted|access is denied/i;

// A tool's refusal keeps the tool's own message. A permission refusal is reported as such, never
// as the generic identifier the caller would use for any other refusal.
function toolFailure(
  tool: string,
  error: string | RejectionError,
  output: { stderr: string; exitCode: number | null },
): Failure {
  return failWithDetails(
    permissionRefusal.test(output.stderr) ? 'permission_denied' : error,
    output,
    tool,
  );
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

    super(errors.map(({ id }) => id).join(', '));
    this.name = 'Rejection';
    this.errors = errors;
    this.fields = fields;
    this.details = details;
  }
}

// An identifier alone may be given as its string; one that carries data, as an object with the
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
  const { errors, details } = toolFailure(tool, error, output);

  throw new Rejection(errors, { fields, details });
}

export type Executable<I, O> = {
  execute(input: I): Promise<O>;
};

type Definition<I, L, O> = {
  // The domain-scoped name, as in the logs: `Stacks.Stop`.
  name: string;
  // Given by hand for a caller not yet moved to the ambient trace; removed with the last one.
  trace?: Trace;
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
  trace: given,
  context = () => ({}),
  validate,
  process,
}: Definition<I, L, O>): Executable<I, O> {
  return {
    execute(input) {
      // While both forms exist: an operation given its trace by hand makes it the ambient one, so
      // the operations it calls log to the same trace.
      return given ? runWithTrace(given, () => run(given, input)) : run(currentTrace(), input);
    },
  };

  async function run(trace: Trace, input: I): Promise<O> {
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
          errors: error.errors,
        });
      } else {
        logOperation(trace, name, 'failed', {
          ...identifiers,
          errors: [{ id: 'internal_error' }],
        });
      }

      throw error;
    }
  }
}

// The result of a rejection, for a caller that still reads results.
export function failureOf({ errors, details }: Rejection): Failure {
  return {
    success: false,
    errors,
    ...(details ? { details } : {}),
  };
}

// Bridge, for a caller not yet moved: the outcome of an operation of the base above as the result
// an older caller reads. The rejection's fields land in the trace's report, where such a caller
// looks for them; a caller that has no trace passes null and gets them in the result's `fields`. Removed with the last operation that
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

      return failureOf(error);
    }

    // With no trace to hold them, the fields travel in the result, and `unwrap` puts them back.
    return Object.keys(error.fields).length
      ? { ...failureOf(error), fields: error.fields }
      : failureOf(error);
  }
}

// Bridge, the other way: the data of an operation that returns results, or its failure as a
// rejection, with the same errors.
// Removed with the last operation that returns results.
export function unwrap<T>(result: OperationResult<T>, fields: Record<string, unknown> = {}): T {
  if (result.success) {
    return result.data;
  }

  throw new Rejection(result.errors, {
    fields: { ...result.fields, ...fields },
    details: result.details,
  });
}
