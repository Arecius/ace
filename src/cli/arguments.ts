import { parseArgs } from '@std/cli/parse-args';
import { z } from 'zod';
import { fail, type OperationResult, succeed } from '@/core/operation.ts';

const ArgumentsSchema = z.object({
  _: z.array(z.string()),
  '--': z.array(z.string()).default([]),
  workspace: z.string().min(1).optional(),
  root: z.string().min(1).optional(),
  services: z.array(z.string()).default([]),
  branch: z.array(z.string()).default([]),
  profile: z.array(z.string()).default([]),
  tail: z
    .string()
    .regex(/^\d{1,9}$/)
    .optional(),
  offline: z.boolean(),
  print: z.boolean(),
  follow: z.boolean(),
  json: z.boolean(),
  quiet: z.boolean(),
  help: z.boolean(),
  // parseArgs stores boolean flags under their declared name AND the raw kebab-case form.
  'allow-destructive': z.boolean().optional(),
  'delete-data': z.boolean().optional(),
  'discard-source': z.boolean().optional(),
  'reallocate-ports': z.boolean().optional(),
  resume: z.boolean().optional(),
  rollback: z.boolean().optional(),
  yes: z.boolean().optional(),
});

export type Arguments = {
  command: string[];
  forwarded: string[];
  workspace?: string;
  root?: string;
  services: string[];
  branches: Record<string, string>;
  profiles: string[];
  tail?: number;
  offline: boolean;
  print: boolean;
  follow: boolean;
  json: boolean;
  quiet: boolean;
  help: boolean;
  // parseArgs stores this under the raw kebab-case key.
  'allow-destructive'?: boolean;
  'delete-data'?: boolean;
  'discard-source'?: boolean;
  'reallocate-ports'?: boolean;
  resume?: boolean;
  rollback?: boolean;
  yes?: boolean;
};

export function parseArguments(args: string[]): OperationResult<Arguments> {
  let unknownOption = false;

  const parsed = parseArgs(args, {
    string: ['workspace', 'root', 'services', 'branch', 'profile', 'tail'],
    collect: ['services', 'branch', 'profile'],
    boolean: [
      'json',
      'quiet',
      'help',
      'offline',
      'print',
      'follow',
      // Declare with kebab-case so parseArgs recognizes --allow-destructive.
      'allow-destructive',
      'delete-data',
      'discard-source',
      'reallocate-ports',
      'resume',
      'rollback',
      'yes',
    ],
    alias: { w: 'workspace', h: 'help' },
    '--': true,
    unknown: (argument) => {
      if (argument.startsWith('-')) {
        unknownOption = true;
      }

      return true;
    },
  });

  const result = ArgumentsSchema.safeParse(parsed);

  if (unknownOption || !result.success) {
    return fail('arguments_invalid');
  }

  const {
    _,
    '--': forwarded,
    workspace,
    root,
    services,
    branch,
    profile,
    tail,
    offline,
    print,
    follow,
    json,
    quiet,
    help,
    // parseArgs stores boolean flags under both their declared name and the raw form.
    // Read from the kebab-case key that parseArgs produces for --allow-destructive.
    'allow-destructive': allowDestructive,
    'delete-data': deleteData,
    'discard-source': discardSource,
    'reallocate-ports': reallocatePorts,
    resume,
    rollback,
    yes,
  } = result.data;

  const branches: Record<string, string> = {};

  for (const selection of branch) {
    const separator = selection.indexOf(':');
    const repository = selection.slice(0, separator);
    const name = selection.slice(separator + 1);

    if (separator < 1 || !name || Object.hasOwn(branches, repository)) {
      return fail('arguments_invalid');
    }

    branches[repository] = name;
  }

  return succeed({
    command: _,
    forwarded,
    workspace,
    root,
    services: services.flatMap((value) => value.split(',')).filter(Boolean),
    branches,
    profiles: profile,
    tail: tail === undefined ? undefined : Number(tail),
    offline,
    print,
    follow,
    json,
    quiet,
    help,
    // parseArgs stores boolean flags under both their declared name and the raw form.
    // Read from the kebab-case key that parseArgs produces for --allow-destructive.
    'allow-destructive': allowDestructive,
    'delete-data': deleteData,
    'discard-source': discardSource,
    'reallocate-ports': reallocatePorts,
    resume,
    rollback,
    yes,
  });
}
