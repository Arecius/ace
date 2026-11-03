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
  // A count from 1 to 64, the range of parallel.shards.
  shards: z
    .string()
    .regex(/^(?:[1-9]|[1-5]\d|6[0-4])$/)
    .optional(),
  force: z.boolean().optional(),
  print: z.boolean(),
  follow: z.boolean(),
  raw: z.boolean(),
  json: z.boolean(),
  quiet: z.boolean(),
  help: z.boolean(),
  // parseArgs stores boolean flags under their declared name AND the raw kebab-case form.
  'delete-data': z.boolean().optional(),
  'discard-source': z.boolean().optional(),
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
  shards?: number;
  force?: boolean;
  print: boolean;
  follow: boolean;
  raw: boolean;
  json: boolean;
  quiet: boolean;
  help: boolean;
  'delete-data'?: boolean;
  'discard-source'?: boolean;
  yes?: boolean;
};

export function parseArguments(args: string[]): OperationResult<Arguments> {
  let unknownOption = false;

  const parsed = parseArgs(args, {
    // `_` keeps operands such as a `1.20` tag as text.
    string: ['_', 'workspace', 'root', 'services', 'branch', 'profile', 'tail', 'shards'],
    collect: ['services', 'branch', 'profile'],
    boolean: [
      'force',
      'json',
      'quiet',
      'help',
      'print',
      'follow',
      'raw',
      'delete-data',
      'discard-source',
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
    shards,
    force,
    print,
    follow,
    raw,
    json,
    quiet,
    help,
    'delete-data': deleteData,
    'discard-source': discardSource,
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
    shards: shards === undefined ? undefined : Number(shards),
    force,
    print,
    follow,
    raw,
    json,
    quiet,
    help,
    'delete-data': deleteData,
    'discard-source': discardSource,
    yes,
  });
}
