import { MaxStderrLength, Rejection } from '@/core/operation.ts';

// A rejection that keeps what a tool printed under exactly this identifier: unlike `rejectTool`,
// a permission refusal in the text does not change it.
export function rejectWithOutput(
  error: string,
  output: { stderr: string; exitCode: number | null },
  tool?: string,
): never {
  const truncated = output.stderr.length > MaxStderrLength;
  const stderr = output.stderr.slice(0, MaxStderrLength);

  throw new Rejection([error], {
    details: { stderr, exitCode: output.exitCode, truncated, ...(tool ? { tool } : {}) },
  });
}
