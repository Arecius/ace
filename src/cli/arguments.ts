import { parseArgs } from '@std/cli/parse-args';
import { z } from 'zod';
import { fail, type OperationResult, succeed } from '@/core/operation.ts';

const ArgumentsSchema = z.object({
  _: z.array(z.string()),
  '--': z.array(z.string()).default([]),
  project: z.string().min(1).optional(),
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
});

export type Arguments = {
  command: string[];
  forwarded: string[];
  project?: string;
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
};

export function parseArguments(args: string[]): OperationResult<Arguments> {
  let unknownOption = false;

  const parsed = parseArgs(args, {
    string: ['project', 'workspace', 'root', 'services', 'branch', 'profile', 'tail'],
    collect: ['services', 'branch', 'profile'],
    boolean: ['json', 'quiet', 'help', 'offline', 'print', 'follow'],
    alias: { p: 'project', w: 'workspace', h: 'help' },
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
    project,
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
    project,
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
  });
}
