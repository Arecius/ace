import { parseArgs } from '@std/cli/parse-args';
import { z } from 'zod';
import { fail, type Failure, succeed, type Success } from '@/core/operation.ts';

const ArgumentsSchema = z.object({
  _: z.array(z.string()),
  '--': z.array(z.string()).default([]),
  workspace: z.string().min(1).optional(),
  root: z.string().min(1).optional(),
  services: z.array(z.string()).default([]),
  branch: z.array(z.string()).default([]),
  profile: z.array(z.string()).default([]),
  variant: z
    .string()
    .regex(/^[a-z][a-z0-9-]{0,39}$/)
    .optional(),
  set: z.array(z.string()).default([]),
  from: z.string().min(1).optional(),
  map: z.array(z.string()).default([]),
  move: z.boolean().optional(),
  'seed-strategy': z.enum(['reflink', 'overlay', 'copy']).optional(),
  tail: z
    .string()
    .regex(/^\d{1,9}$/)
    .optional(),
  // A count from 1 to 64, the range of parallel.shards.
  shards: z
    .string()
    .regex(/^(?:[1-9]|[1-5]\d|6[0-4])$/)
    .optional(),
  format: z.string().optional(),
  version: z.boolean().optional(),
  // Accepted for Docker habits: `ace up` always runs detached.
  detach: z.boolean().optional(),
  force: z.boolean().optional(),
  volumes: z.boolean().optional(),
  rmi: z.literal('local').optional(),
  legacy: z.boolean().optional(),
  'dry-run': z.boolean().optional(),
  all: z.boolean().optional(),
  print: z.boolean(),
  follow: z.boolean(),
  raw: z.boolean(),
  json: z.boolean(),
  quiet: z.boolean(),
  help: z.boolean(),
  // parseArgs stores boolean flags under their declared name AND the raw kebab-case form.
  'delete-data': z.boolean().optional(),
  'discard-source': z.boolean().optional(),
  'no-wait': z.boolean().optional(),
  build: z.boolean().optional(),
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
  // The stack variant named with --variant, and the Compose variables given with --set.
  variant?: string;
  sets: Record<string, string>;
  // `volume import`: the Compose project to copy from, source key -> target key, and --move.
  from?: string;
  volumeMap: Record<string, string>;
  move?: boolean;
  // How `ace up` copies a seeded volume, instead of the cheapest one that works.
  seedStrategy?: 'reflink' | 'overlay' | 'copy';
  tail?: number;
  shards?: number;
  version?: boolean;
  detach?: boolean;
  force?: boolean;
  volumes?: boolean;
  rmi?: 'local';
  legacy?: boolean;
  'dry-run'?: boolean;
  all?: boolean;
  print: boolean;
  follow: boolean;
  raw: boolean;
  json: boolean;
  quiet: boolean;
  help: boolean;
  'delete-data'?: boolean;
  'discard-source'?: boolean;
  'no-wait'?: boolean;
  build?: boolean;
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
  variant: '--variant needs a variant name from ace.yaml.',
  from: '--from needs the Compose project name of the old stack.',
  rmi: '--rmi requires local (all is not supported).',
  'seed-strategy': '--seed-strategy needs reflink, overlay or copy.',
};

function refuse(problem: string, command: unknown): ArgumentsRefusal {
  const words = Array.isArray(command) ? command.map(String) : [];

  return { ...fail('arguments_invalid'), problem, command: words };
}

// The options that take a value, so the word after them is not an operand.
const valueOptions = [
  '_',
  'workspace',
  'root',
  'services',
  'branch',
  'profile',
  'variant',
  'set',
  'from',
  'map',
  'seed-strategy',
  'tail',
  'shards',
  'rmi',
];

// `ace exec web ls -la`, as `docker compose exec`: the command starts at the first word after the
// service that is not an option, and runs to the end, options included; Ace's own options may sit
// between the two. Everything after `ace compose` is Compose's. An explicit `--` decides alone.
// Inserting `--` at the start of the command keeps the parser off it.
function separateExecCommand(args: string[]): string[] {
  const valued = new Set([...valueOptions.map((name) => `--${name}`), '-w', '--format']);
  const operands: number[] = [];

  for (let index = 0; index < args.length && operands.length < 3; index += 1) {
    const word = args[index];

    if (word === '--') {
      return args;
    }

    if (valued.has(word)) {
      index += 1;
    } else if (!word.startsWith('-')) {
      operands.push(index);
    }

    if (operands.length === 1 && args[operands[0]] === 'compose') {
      const after = operands[0] + 1;

      return args[after] === '--' ? args : [...args.slice(0, after), '--', ...args.slice(after)];
    }
  }

  const [command, , start] = operands;

  if (args[command] !== 'exec' || start === undefined) {
    return args;
  }

  return [...args.slice(0, start), '--', ...args.slice(start)];
}

// Docker's names for the same commands.
function canonicalCommand(words: string[]): string[] {
  const [command, action, ...rest] = words;

  if (command === 'ps') {
    return ['status', ...words.slice(1)];
  }

  const workspaceAliases: Record<string, string> = { ls: 'list', rm: 'remove' };

  if (command === 'workspace' && action !== undefined && workspaceAliases[action]) {
    return [command, workspaceAliases[action], ...rest];
  }

  return words;
}

export function parseArguments(given: string[]): Success<Arguments> | ArgumentsRefusal {
  let unknownOption: string | null = null;
  const args = separateExecCommand(given);

  const parsed = parseArgs(args, {
    // `_` keeps operands such as a `1.20` tag as text.
    string: [...valueOptions, 'format'],
    collect: ['services', 'branch', 'profile', 'set', 'map'],
    boolean: [
      'version',
      'detach',
      'force',
      'volumes',
      'legacy',
      'dry-run',
      'all',
      'json',
      'quiet',
      'help',
      'print',
      'follow',
      'raw',
      'delete-data',
      'discard-source',
      'no-wait',
      'build',
      'yes',
      'move',
    ],
    alias: { w: 'workspace', h: 'help', v: 'volumes', f: 'force', d: 'detach', a: 'all' },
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
    variant,
    set,
    from,
    map,
    move,
    'seed-strategy': seedStrategy,
    tail,
    shards,
    format,
    version,
    detach,
    force,
    volumes,
    rmi,
    legacy,
    'dry-run': dryRun,
    all,
    print,
    follow,
    raw,
    json,
    quiet,
    help,
    'delete-data': deleteData,
    'discard-source': discardSource,
    'no-wait': noWait,
    build,
    yes,
  } = result.data;

  if (format !== undefined && format !== 'json') {
    return refuse('--format only takes json.', _);
  }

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

  const sets: Record<string, string> = {};

  for (const pair of set) {
    const separator = pair.indexOf('=');
    const name = pair.slice(0, separator);

    if (separator < 1 || !/^[A-Z_][A-Z0-9_]*$/.test(name)) {
      return refuse(`--set needs NAME=value with a capitalized name, not ${pair}.`, _);
    }

    if (name.startsWith('ACE_')) {
      return refuse(`--set cannot set ${name}: ACE_* names are reserved for Ace.`, _);
    }

    if (Object.hasOwn(sets, name)) {
      return refuse(`--set names ${name} twice.`, _);
    }

    sets[name] = pair.slice(separator + 1);
  }

  const volumeMap: Record<string, string> = {};

  for (const pair of map) {
    const [source, target, ...rest] = pair.split('=');

    if (!source || !target || rest.length) {
      return refuse(`--map needs old=new volume keys, not ${pair}.`, _);
    }

    volumeMap[source] = target;
  }

  return succeed({
    command: canonicalCommand(_),
    forwarded,
    workspace,
    root,
    services: services.flatMap((value) => value.split(',')).filter(Boolean),
    branches,
    profiles: profile,
    variant,
    sets,
    from,
    volumeMap,
    move,
    seedStrategy,
    tail: tail === undefined ? undefined : Number(tail),
    shards: shards === undefined ? undefined : Number(shards),
    version,
    detach,
    force,
    volumes,
    rmi,
    legacy,
    'dry-run': dryRun,
    all,
    print,
    follow,
    raw,
    json: json || format === 'json',
    quiet,
    help,
    'delete-data': deleteData,
    'discard-source': discardSource,
    'no-wait': noWait,
    build,
    yes,
  });
}
