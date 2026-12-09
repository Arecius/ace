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
  seed: z.array(z.string()).default([]),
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
  provider: z.enum(['cloudflare', 'ngrok']).optional(),
  hostname: z.string().min(1).optional(),
  auth: z.boolean().optional(),
  stop: z.boolean().optional(),
  'rewrite-host': z.boolean().optional(),
  // Which container of a service that runs several, counted from 1.
  index: z
    .string()
    .regex(/^[1-9]\d{0,3}$/)
    .optional(),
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
  // `init`: the volumes to seed, from --seed; `none` is the empty list. Absent without the flag.
  seed?: 'all' | string[];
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
  // `ace share`: the tunnel provider, the hostname on its account, --stop and --rewrite-host.
  provider?: 'cloudflare' | 'ngrok';
  hostname?: string;
  auth?: boolean;
  stop?: boolean;
  'rewrite-host'?: boolean;
  // `ace debug`: which container of a service that runs several.
  index?: number;
};

// A refusal names what was wrong, in a sentence, and the command words read so far.
export type ArgumentsRefusal = Failure & { problem: string; command: string[] };

// Each option that takes a value, and what its value must be.
const valueProblems: Record<string, string> = {
  workspace: '--workspace needs a name.',
  root: '--root needs a folder.',
  tail: '--tail needs a whole number of lines.',
  shards: '--shards needs a count from 1 to 64.',
  variant: '--variant needs a variant name from ace.yaml.',
  from: '--from needs the Compose project name of the old stack.',
  rmi: '--rmi requires local (all is not supported).',
  'seed-strategy': '--seed-strategy needs reflink, overlay or copy.',
  provider: '--provider needs cloudflare or ngrok.',
  hostname: '--hostname needs a hostname of your provider account, such as demo.example.com.',
  index: '--index needs the number of a container of the service, counted from 1.',
  services: '--services needs service names separated by commas.',
  branch: '--branch needs repo:branch.',
  profile: '--profile needs a profile name.',
  set: '--set needs NAME=value with a capitalized name.',
  map: '--map needs old=new volume keys.',
  seed: '--seed needs all, none or volume names separated by commas.',
  format: '--format only takes json.',
};

// The options that may be given several times; of any other that takes a value, the last one wins.
const repeatableOptions = ['services', 'branch', 'profile', 'set', 'map', 'seed'];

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
  'seed',
  'tail',
  'shards',
  'rmi',
  'provider',
  'hostname',
  'index',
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

// Keeps every option the parser did not know, as typed without its value; the parser keeps it too.
function recordUnknownOption(argument: string, unknownOptions: string[]): boolean {
  if (argument.startsWith('-')) {
    unknownOptions.push(argument.split('=')[0]);
  }

  return true;
}

// The parser knows the options that take a value, so one of them is only unknown to it as `--name=`
// or `-w=` with nothing after it.
function unknownProblem(option: string): string {
  const long = option === '-w' ? '--workspace' : option;
  const name = long.slice(2);

  return long.startsWith('--') && Object.hasOwn(valueProblems, name)
    ? valueProblems[name]
    : `Unknown option ${option}.`;
}

export function parseArguments(given: string[]): Success<Arguments> | ArgumentsRefusal {
  const unknownOptions: string[] = [];
  const args = separateExecCommand(given);

  const parsed = parseArgs(args, {
    // `_` keeps operands such as a `1.20` tag as text.
    string: [...valueOptions, 'format'],
    // Every occurrence is kept, so a bare one is seen even when another one carries a value.
    collect: Object.keys(valueProblems),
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
      'stop',
      'rewrite-host',
      'auth',
    ],
    alias: { w: 'workspace', h: 'help', v: 'volumes', f: 'force', d: 'detach', a: 'all' },
    '--': true,
    unknown: (argument) => recordUnknownOption(argument, unknownOptions),
  });

  const [unknownOption = null] = unknownOptions;

  if (unknownOption !== null) {
    return refuse(unknownProblem(unknownOption), parsed._);
  }

  const occurrences = parsed as unknown as Record<string, string[]>;
  // The parser reads an option given without a value as an empty one.
  const bare = Object.keys(valueProblems).find((name) => occurrences[name].includes(''));

  if (bare !== undefined) {
    return refuse(valueProblems[bare], parsed._);
  }

  const singles = Object.keys(valueProblems)
    .filter((name) => !repeatableOptions.includes(name))
    .map((name) => [name, occurrences[name].at(-1)]);

  const result = ArgumentsSchema.safeParse({ ...parsed, ...Object.fromEntries(singles) });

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
    seed,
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
    provider,
    hostname,
    auth,
    stop,
    'rewrite-host': rewriteHost,
    index,
  } = result.data;

  if (format !== undefined && format !== 'json') {
    return refuse(valueProblems.format, _);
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

  const seeds = [...new Set(seed.flatMap((value) => value.split(',')).filter(Boolean))];

  if (seed.length && !seeds.length) {
    return refuse(valueProblems.seed, _);
  }

  const serviceNames = services.flatMap((value) => value.split(',')).filter(Boolean);

  if (services.length && !serviceNames.length) {
    return refuse(valueProblems.services, _);
  }

  return succeed({
    command: canonicalCommand(_),
    forwarded,
    workspace,
    root,
    services: serviceNames,
    branches,
    profiles: profile,
    variant,
    sets,
    from,
    volumeMap,
    move,
    seedStrategy,
    seed: seed.length ? seedChoice(seeds) : undefined,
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
    provider,
    hostname,
    auth,
    stop,
    'rewrite-host': rewriteHost,
    index: index === undefined ? undefined : Number(index),
  });
}

function seedChoice(seeds: string[]): 'all' | string[] {
  const [first, ...others] = seeds;

  if (others.length) {
    return seeds;
  }

  if (first === 'all') {
    return 'all';
  }

  return first === 'none' ? [] : seeds;
}

// What a command needs first, when it was given nothing after its name.
export const missingFirst: Record<string, string> = {
  deploy: 'The environment to deploy to is missing.',
  exec: 'The service to run the command in is missing.',
  workspace: 'The workspace action is missing: use create, list, path, remove or prune.',
  plan: 'What to plan is missing: use up, task, deploy, ops or init.',
  skill: 'The skill action is missing: use install.',
  volume: 'The volume action is missing: use import.',
  proxy: 'The proxy action is missing: use status, up, down or trust.',
};

// What is wrong with the command line before any command reads it, or null. The checks run in
// this order and the first one that applies is the problem reported. `known` holds the commands
// that exist and `stack` those that act on a stack and take no action word.
export function commandProblem(
  input: Arguments,
  { known, stack }: { known: Set<string>; stack: string[] },
): string | null {
  const [command, action, ...operands] = input.command;

  const planningTask = command === 'plan' && action === 'task';
  const planningUp = command === 'plan' && action === 'up';
  const planningDeploy = command === 'plan' && action === 'deploy';
  const planningOps = command === 'plan' && action === 'ops';
  const planningInit = command === 'plan' && action === 'init';
  const initializing = command === 'init';
  const deploying = command === 'deploy';
  const listingDeploys = command === 'deploys';
  const opsing = command === 'ops';
  const runningTask = command === 'run' && action !== undefined;
  const listingActions = command === 'run' && action === undefined;
  const executing = command === 'exec';
  const composing = command === 'compose';
  const creating = command === 'workspace' && action === 'create';
  const opening = command === 'open';
  // `ace stop`, `down`, `status` and `logs`: the stack commands, each a top-level command.
  const stacking = stack.includes(command);
  const readingLogs = command === 'logs';
  const removing = command === 'workspace' && action === 'remove';
  const diagnosing = command === 'doctor';
  const upping = command === 'up';
  const restarting = command === 'restart';
  const starting = command === 'start';
  const installingSkill = command === 'skill' && action === 'install';
  const listingSlots = command === 'slots';
  const pruningImages = command === 'images' && action === 'prune';
  const importingVolumes = command === 'volume' && action === 'import';
  const proxying = command === 'proxy';
  const proxyDown = proxying && action === 'down';
  const proxyTrust = proxying && action === 'trust';
  const sharing = command === 'share';
  const debugging = command === 'debug';

  const creationOptions =
    input.root ||
    input.services.length ||
    Object.keys(input.branches).length ||
    input.profiles.length;

  if (creationOptions && !creating && !upping) {
    const [given] = [
      input.root && '--root',
      input.services.length && '--services',
      Object.keys(input.branches).length && '--branch',
      input.profiles.length && '--profile',
    ].filter(Boolean);

    return `${given} does not go with ${command}.`;
  }

  const forwarding =
    planningTask ||
    planningDeploy ||
    planningOps ||
    runningTask ||
    executing ||
    composing ||
    deploying ||
    (opsing && operands.length === 1);

  const standalone =
    composing ||
    stacking ||
    opening ||
    diagnosing ||
    upping ||
    restarting ||
    starting ||
    installingSkill ||
    listingSlots ||
    listingDeploys ||
    opsing ||
    sharing ||
    debugging ||
    initializing;

  if (!known.has(command) || command === 'project') {
    return `Unknown command ${command}.`;
  }

  if (input.forwarded.length && !forwarding) {
    return `${command} takes no arguments after --.`;
  }

  if (!action && !standalone && !listingActions) {
    return missingFirst[command] ?? `${command} needs more arguments.`;
  }

  // Only these workspace actions exist.
  const workspaceActions = ['create', 'list', 'path', 'remove', 'prune'];
  const proxyActions = ['status', 'up', 'down', 'trust'];
  const pruning = command === 'workspace' && action === 'prune';

  if (command === 'images' && !pruningImages) {
    return `Unknown images action ${action}: use prune.`;
  }

  if (command === 'volume' && !importingVolumes) {
    return `Unknown volume action ${action}: use import.`;
  }

  if (importingVolumes && operands.length) {
    return `Unexpected argument ${operands[0]}.`;
  }

  if ((input.from || Object.keys(input.volumeMap).length || input.move) && !importingVolumes) {
    return '--from, --map and --move only go with volume import.';
  }

  if (pruningImages && operands.length) {
    return `Unexpected argument ${operands[0]}.`;
  }

  if (command === 'workspace' && !workspaceActions.includes(action)) {
    return `Unknown workspace action ${action}: use create, list, path, remove or prune.`;
  }

  if (proxying && !proxyActions.includes(action)) {
    return `Unknown proxy action ${action}: use status, up, down or trust.`;
  }

  if (proxying && operands.length) {
    return `Unexpected argument ${operands[0]}.`;
  }

  if (proxying && input.workspace) {
    return 'proxy takes no -w: the proxy is shared across all projects and workspaces.';
  }

  if (input.version) {
    return '--version goes alone: ace --version.';
  }

  if (input.detach && !upping) {
    return '--detach only goes with up, which always runs detached.';
  }

  if (input.rmi && command !== 'down') {
    return '--rmi only goes with down.';
  }

  if (input.legacy && !pruningImages) {
    return '--legacy only goes with images prune.';
  }

  if (input['dry-run'] && !pruningImages && !importingVolumes) {
    return '--dry-run only goes with images prune and volume import.';
  }

  if (input.force && !upping && command !== 'down' && !pruning && !removing && !importingVolumes) {
    return '--force only goes with up, down, workspace remove, workspace prune and volume import.';
  }

  if (input.seedStrategy && !upping) {
    return '--seed-strategy only goes with up.';
  }

  if (input.seed && !initializing && !planningInit) {
    return '--seed only goes with init and plan init.';
  }

  if (input.all && !pruning && !sharing) {
    return '--all only goes with workspace prune and share.';
  }

  const shareOption = [
    input.provider !== undefined && '--provider',
    input.hostname !== undefined && '--hostname',
    input.auth && '--auth',
    input['rewrite-host'] && '--rewrite-host',
    input.stop && '--stop',
  ].find(Boolean);

  if (shareOption && !sharing) {
    return `${shareOption} only goes with share.`;
  }

  if (input.index !== undefined && !debugging) {
    return '--index only goes with debug.';
  }

  if (debugging && operands.length) {
    return `debug takes one service, but got ${operands[0]} too.`;
  }

  if (debugging && input.index !== undefined && action === undefined) {
    return '--index needs the service whose container it counts.';
  }

  if (
    input.stop &&
    (input.provider !== undefined ||
      input.hostname !== undefined ||
      input.auth ||
      input['rewrite-host'])
  ) {
    return '--stop takes no --provider, --hostname, --auth or --rewrite-host: it stops sharing whatever the provider.';
  }

  if (sharing && input.hostname !== undefined && (input.all || operands.length)) {
    return '--hostname names one endpoint: share one at a time, or set ACE_SHARE_DOMAIN for a hostname each.';
  }

  if (sharing && input.all && action !== undefined) {
    return `--all shares every endpoint: drop ${action}.`;
  }

  if (input.volumes && command !== 'down' && !pruning && !removing && !proxyDown) {
    return '--volumes only goes with down, workspace remove, workspace prune and proxy down.';
  }

  // The removal flags belong to `workspace remove` alone.
  if ((input['delete-data'] || input['discard-source']) && !removing) {
    const flag = input['delete-data'] ? '--delete-data' : '--discard-source';

    return `${flag} only goes with workspace remove.`;
  }

  if (composing && !input.forwarded.length) {
    return 'The Compose command is missing, for example: ace compose ps.';
  }

  // A global option there (-p, -f, --project-directory) would point Compose at another stack.
  if (composing && input.forwarded[0].startsWith('-')) {
    return "Compose's own options before the command (such as -p or -f) cannot be given: Ace sets them for this workspace.";
  }

  if (composing && input.json) {
    return "ace compose prints Compose's own output: drop --json.";
  }

  if (executing && operands.length !== 0) {
    return `Unexpected argument ${operands[0]}: the command goes after --.`;
  }

  if (executing && !input.forwarded.length) {
    return 'The command to run is missing after --.';
  }

  if (input.print && !opening && !proxyTrust) {
    return '--print only goes with open and proxy trust.';
  }

  if ((input.follow || input.tail !== undefined) && !readingLogs) {
    return `${input.follow ? '--follow' : '--tail'} only goes with logs.`;
  }

  if (input.shards !== undefined && !runningTask) {
    return '--shards only goes with run <task>.';
  }

  if (input['no-wait'] && !runningTask) {
    return '--no-wait only goes with run <task>.';
  }

  if (input.build && command !== 'up') {
    return '--build only goes with up.';
  }

  const variantFlag = input.variant !== undefined ? '--variant' : '--set';

  if (
    (input.variant !== undefined || Object.keys(input.sets).length) &&
    !['up', 'run', 'exec'].includes(command) &&
    !planningUp &&
    !planningTask
  ) {
    return `${variantFlag} only goes with up, run, exec or plan.`;
  }

  if ((diagnosing || listingSlots) && action !== undefined) {
    return `Unexpected argument ${action}.`;
  }

  if (
    command === 'plan' &&
    !planningUp &&
    !planningTask &&
    !planningDeploy &&
    !planningOps &&
    !planningInit
  ) {
    return `Unknown plan ${action}: use up, task, deploy, ops or init.`;
  }

  // ace.yaml goes in the current folder: there is no workspace yet, and nothing follows the command.
  if ((initializing && action !== undefined) || (planningInit && operands.length)) {
    return `Unexpected argument ${initializing ? action : operands[0]}.`;
  }

  if ((initializing || planningInit) && input.workspace) {
    return 'init takes no -w: it writes ace.yaml in the current folder, before any workspace exists.';
  }

  // The skill roots belong to the user, not to a project or workspace.
  if (command === 'skill' && !installingSkill) {
    return `Unknown skill action ${action}: use install.`;
  }

  if (command === 'skill' && operands.length !== 0) {
    return `Unexpected argument ${operands[0]}.`;
  }

  if (command === 'skill' && input.workspace) {
    return 'skill install takes no -w: the skill is installed for you, not a workspace.';
  }

  return null;
}
