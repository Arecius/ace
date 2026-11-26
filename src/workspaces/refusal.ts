import { MaxStderrLength, Rejection } from '@/core/operation.ts';

// A refusal that carries words of its own (what was found in the way), cut where a tool's are.
export function rejectWithWords(
  error: string,
  words: string,
  fields: Record<string, unknown> = {},
): never {
  throw new Rejection([error], {
    fields,
    details: {
      stderr: words.slice(0, MaxStderrLength),
      exitCode: null,
      truncated: words.length > MaxStderrLength,
    },
  });
}
