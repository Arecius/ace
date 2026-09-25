import { z } from 'zod';
import { fail, type OperationResult, succeed } from '@/core/operation.ts';
import {
  hostEnvironment,
  processSucceeded,
  type ProcessRunner,
  type ProcessOutcome,
} from './process.ts';

const InspectionSchema = z.array(
  z
    .object({
      Id: z.string().optional(),
      Name: z.string().optional(),
      Labels: z.record(z.string(), z.string()).nullable().optional(),
      Config: z
        .object({
          Labels: z.record(z.string(), z.string()).nullable().optional(),
        })
        .passthrough()
        .optional(),
      State: z
        .object({
          Status: z.string(),
          ExitCode: z.number(),
          Health: z.object({ Status: z.string() }).passthrough().optional(),
        })
        .passthrough()
        .optional(),
    })
    .passthrough(),
);

export type Inspection = z.infer<typeof InspectionSchema>[number];

export function createDocker({ runner, signal }: { runner: ProcessRunner; signal: AbortSignal }) {
  const environment = hostEnvironment();

  async function command(argv: string[]): Promise<OperationResult<ProcessOutcome>> {
    const result = await runner.run({
      executable: 'docker',
      argv,
      cwd: Deno.cwd(),
      env: environment,
      stdin: 'closed',
      output: 'capture',
      timeoutMs: 30000,
      signal,
    });

    if (!result.success) {
      return result;
    }

    if (result.data.cancelled) {
      return fail('operation_cancelled');
    }

    if (result.data.timedOut) {
      return fail('operation_timeout');
    }

    return result.data.truncated ? fail('docker_output_invalid') : result;
  }

  async function inspect(
    kind: 'container' | 'volume' | 'network' | 'image',
    id: string,
  ): Promise<OperationResult<Inspection | null>> {
    const result = await command([kind, 'inspect', id]);

    if (!result.success) {
      return result;
    }

    if (!processSucceeded(result.data)) {
      const missing = /no such (object|container|volume|network|image)/i.test(result.data.stderr);

      if (missing) {
        return succeed(null);
      }

      return fail('docker_inspect_failed');
    }

    try {
      const parsed = InspectionSchema.safeParse(JSON.parse(result.data.stdout));

      return parsed.success && parsed.data.length === 1
        ? succeed(parsed.data[0])
        : fail('docker_output_invalid');
    } catch {
      return fail('docker_output_invalid');
    }
  }

  async function daemon(): Promise<OperationResult<string>> {
    const result = await command(['info', '--format', '{{.ID}}']);

    if (!result.success) {
      return result;
    }

    if (!processSucceeded(result.data) || !result.data.stdout.trim()) {
      return fail('compose_unavailable');
    }

    return succeed(result.data.stdout.trim());
  }

  return { command, inspect, daemon };
}

export type Docker = ReturnType<typeof createDocker>;
