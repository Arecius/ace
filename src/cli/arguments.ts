import { parseArgs } from '@std/cli/parse-args';
import { z } from 'zod';
import { type Failure, fail, type Success, succeed } from '@/core/operation.ts';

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
  volumes: z.boolean().optional(),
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
  volumes?: boolean;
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

// A refusal names what was wrong, in a sentence, and the command words read so far.
export type ArgumentsRefusal = Failure & { problem: string; command: string[] };

// Each option whose value can be malformed, and what its value must be.
const valueProblems: Record<string, string> = {
  workspace: '--workspace needs a name.',
  root: '--root needs a folder.',
  tail: '--tail needs a whole number of lines.',
  shards: '--shards needs a count from 1 to 64.',
};

function refuse(problem: string, command: unknown): ArgumentsRefusal {
  const words = Array.isArray(command) ? command.map(String) : [];

  return { ...fail('arguments_invalid'), problem, command: words };
}

export function parseArguments(args: string[]): Success<Arguments> | ArgumentsRefusal {
  let unknownOption: string | null = null;

  const parsed = parseArgs(args, {
    // `_` keeps operands such as a `1.20` tag as text.
    string: ['_', 'workspace', 'root', 'services', 'branch', 'profile', 'tail', 'shards'],
    collect: ['services', 'branch', 'profile'],
    boolean: [
      'force',
      'volumes',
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
    alias: { w: 'workspace', h: 'help', v: 'volumes', f: 'force' },
    '--': true,
    unknown: (argument) => {
      if (argument.startsWith('-') && unknownOption === null) {
        [unknownOption] = argument.split('=');
      }

      return true;
    },
  });

  const result = ArgumentsSchema.safeParse(parsed);

  if (unknownOption !== null) {
    return refuse(`Unknown option ${unknownOption}.`, parsed._);
  }

  if (!result.success) {
    const [issue] = result.error.issues;
    const key = String(issue?.path[0] ?? '');

    return refuse(valueProblems[key] ?? `--${key} has a value it cannot take.`, parsed._);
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
    volumes,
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

    if (separator < 1 || !name) {
      return refuse(`--branch needs repo:branch, not ${selection}.`, _);
    }

    if (Object.hasOwn(branches, repository)) {
      return refuse(`--branch names ${repository} twice.`, _);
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
    volumes,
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
