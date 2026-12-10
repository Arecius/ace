import { assertEquals } from '@std/assert';
import { join } from '@std/path';

const SHARED_FOLDERS = new Set(['core', 'infrastructure']);
const PRESENTATION_FOLDER = 'cli';

const IMPORT_PATTERN =
  /^\s*import\s+(type\s+)?(?:(?:\*\s+as\s+[\w$]+|[\w$]+(?:\s*,\s*(?:\{[^}]*\}|\*\s+as\s+[\w$]+))?|\{([^}]*)\})\s+from\s+)?['"]@\/([^/'"]+)\/([^'"]+)['"]/gm;

// `public` is the one file a domain offers besides its operations, `<domain>/<domain>.ts`: what
// others build its handles with and its contract.
export type ImportKind = 'operations' | 'types' | 'public' | 'inside';

export type BoundaryImport = {
  target: string;
  path: string;
  kind: ImportKind;
};

export type PairSummary = {
  caller: string;
  target: string;
  operations: number;
  types: number;
  public: number;
  inside: number;
  insidePaths: string[];
};

export type BoundaryReport = {
  pairs: PairSummary[];
  totals: {
    operations: number;
    types: number;
    public: number;
    inside: number;
    operationsSharePercent: number;
  };
};

type LocatedImport = BoundaryImport & { caller: string };

// Which domain talks to which. A domain knows the ones below it and never one above: a fact a
// higher domain owns reaches it as an argument of its caller. A new arrow is a design decision,
// made here.
export const DOMAIN_MAP: Record<string, readonly string[]> = {
  cli: [
    'deploys',
    'diagnostics',
    'docker',
    'git',
    'projects',
    'skills',
    'slots',
    'stacks',
    'tasks',
    'volumes',
    'workspaces',
  ],
  deploys: ['git', 'projects', 'stacks', 'tasks'],
  diagnostics: ['deploys', 'docker', 'projects', 'stacks', 'volumes', 'workspaces'],
  projects: ['docker', 'git'],
  runs: ['docker', 'slots'],
  slots: ['docker'],
  stacks: ['docker', 'projects', 'runs', 'slots', 'volumes'],
  tasks: ['docker', 'projects', 'runs', 'slots', 'stacks'],
  volumes: ['docker', 'projects'],
  workspaces: ['docker', 'git', 'projects', 'stacks', 'tasks', 'volumes'],
};

/**
 * What breaks the boundaries: a domain reaching inside another, past its operations, types and
 * public file, and a domain talking to one the map does not give it.
 *
 * @returns One line per break, empty when there is none.
 */
export function boundaryBreaks(
  report: BoundaryReport,
  map: Record<string, readonly string[]> = DOMAIN_MAP,
): string[] {
  return report.pairs.flatMap(({ caller, target, insidePaths }) => [
    ...insidePaths.map((path) => `${caller} reaches inside ${target}: ${path}`),
    ...(map[caller]?.includes(target) ? [] : [`${caller} -> ${target} is not in the domain map`]),
  ]);
}

/**
 * Classify cross-domain `@/<folder>/...` import statements in one TypeScript source file.
 *
 * @returns Every import whose target folder differs from `caller` and belongs to `domains`.
 */
export function classifyImports(
  text: string,
  caller: string,
  domains: ReadonlySet<string>,
): BoundaryImport[] {
  const stripped = stripComments(text);
  const results: BoundaryImport[] = [];

  for (const match of stripped.matchAll(IMPORT_PATTERN)) {
    const [, typeKeyword, namedBlock, target, path] = match;

    if (target !== caller && domains.has(target)) {
      const typeOnly = Boolean(typeKeyword) || allNamedAreTypes(namedBlock);

      results.push({
        target,
        path,
        kind: classifyKind(target, path, typeOnly),
      });
    }
  }

  return results;
}

export function summarizeBoundaries(entries: LocatedImport[]): BoundaryReport {
  const byPair = new Map<
    string,
    {
      caller: string;
      target: string;
      operations: number;
      types: number;
      public: number;
      inside: number;
      insidePaths: Set<string>;
    }
  >();

  let totalOperations = 0;
  let totalTypes = 0;
  let totalPublic = 0;
  let totalInside = 0;

  for (const entry of entries) {
    const key = `${entry.caller}\0${entry.target}`;
    let pair = byPair.get(key);

    if (!pair) {
      pair = {
        caller: entry.caller,
        target: entry.target,
        operations: 0,
        types: 0,
        public: 0,
        inside: 0,
        insidePaths: new Set<string>(),
      };

      byPair.set(key, pair);
    }

    if (entry.kind === 'operations') {
      pair.operations += 1;
      totalOperations += 1;
    } else if (entry.kind === 'types') {
      pair.types += 1;
      totalTypes += 1;
    } else if (entry.kind === 'public') {
      pair.public += 1;
      totalPublic += 1;
    } else {
      pair.inside += 1;
      pair.insidePaths.add(entry.path);
      totalInside += 1;
    }
  }

  const pairs = Array.from(byPair.values())
    .sort(
      (left, right) =>
        compareStrings(left.caller, right.caller) || compareStrings(left.target, right.target),
    )
    .map((pair) => ({
      caller: pair.caller,
      target: pair.target,
      operations: pair.operations,
      types: pair.types,
      public: pair.public,
      inside: pair.inside,
      insidePaths: Array.from(pair.insidePaths).sort(compareStrings),
    }));

  const nonType = totalOperations + totalInside;
  const operationsSharePercent = nonType === 0 ? 0 : Math.round((totalOperations / nonType) * 100);

  return {
    pairs,
    totals: {
      operations: totalOperations,
      types: totalTypes,
      public: totalPublic,
      inside: totalInside,
      operationsSharePercent,
    },
  };
}

export function formatTextReport(report: BoundaryReport): string {
  const lines: string[] = [];

  for (const pair of report.pairs) {
    lines.push(
      `${pair.caller} -> ${pair.target}: operations ${pair.operations}, types ${pair.types}, public ${pair.public}, inside ${pair.inside}`,
    );

    for (const insidePath of pair.insidePaths) {
      lines.push(`  ${insidePath}`);
    }
  }

  const { operations, types, inside, operationsSharePercent } = report.totals;
  const shared = report.totals.public;

  lines.push(
    `total: operations ${operations}, types ${types}, public ${shared}, inside ${inside} (${operationsSharePercent}% through operations)`,
  );

  return lines.join('\n');
}

function classifyKind(target: string, path: string, typeOnly: boolean): ImportKind {
  if (path.startsWith('operations/')) {
    return 'operations';
  }

  if (path === `${target}.ts`) {
    return 'public';
  }

  if (typeOnly) {
    return 'types';
  }

  return 'inside';
}

function allNamedAreTypes(namedBlock: string | undefined): boolean {
  if (!namedBlock) {
    return false;
  }

  const specifiers = namedBlock
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);

  return specifiers.length > 0 && specifiers.every((entry) => /^type\s+/.test(entry));
}

function stripComments(text: string): string {
  let result = '';
  let index = 0;

  while (index < text.length) {
    const char = text[index];
    const next = text[index + 1];

    if (char === "'" || char === '"' || char === '`') {
      const quote = char;
      result += char;
      index += 1;

      while (index < text.length) {
        const inner = text[index];
        result += inner;
        index += 1;

        if (inner === '\\' && index < text.length) {
          result += text[index];
          index += 1;
        } else if (inner === quote) {
          break;
        }
      }
    } else if (char === '/' && next === '/') {
      while (index < text.length && text[index] !== '\n') {
        index += 1;
      }
    } else if (char === '/' && next === '*') {
      index += 2;

      while (index < text.length && !(text[index] === '*' && text[index + 1] === '/')) {
        if (text[index] === '\n') {
          result += '\n';
        }

        index += 1;
      }

      index += 2;
    } else {
      result += char;
      index += 1;
    }
  }

  return result;
}

function compareStrings(left: string, right: string): number {
  if (left < right) {
    return -1;
  }

  if (left > right) {
    return 1;
  }

  return 0;
}

async function discoverFolders(
  srcRoot: string,
): Promise<{ callers: string[]; domains: Set<string> }> {
  const callers: string[] = [];

  for await (const entry of Deno.readDir(srcRoot)) {
    if (entry.isDirectory) {
      callers.push(entry.name);
    }
  }

  callers.sort(compareStrings);

  const domains = new Set(
    callers.filter((name) => !SHARED_FOLDERS.has(name) && name !== PRESENTATION_FOLDER),
  );

  return { callers, domains };
}

async function collectSourceFiles(folderPath: string): Promise<string[]> {
  const files: string[] = [];

  async function walk(directory: string): Promise<void> {
    for await (const entry of Deno.readDir(directory)) {
      const fullPath = join(directory, entry.name);

      if (entry.isDirectory) {
        if (entry.name !== 'tests') {
          await walk(fullPath);
        }
      } else if (entry.isFile && entry.name.endsWith('.ts')) {
        files.push(fullPath);
      }
    }
  }

  await walk(folderPath);

  return files.sort(compareStrings);
}

async function scanBoundaries(srcRoot: string): Promise<BoundaryReport> {
  const { callers, domains } = await discoverFolders(srcRoot);
  const entries: LocatedImport[] = [];

  for (const caller of callers) {
    const files = await collectSourceFiles(join(srcRoot, caller));

    for (const filePath of files) {
      const text = await Deno.readTextFile(filePath);
      const classified = classifyImports(text, caller, domains);

      for (const item of classified) {
        entries.push({ caller, ...item });
      }
    }
  }

  return summarizeBoundaries(entries);
}

async function main(): Promise<void> {
  const report = await scanBoundaries('src');
  const output = Deno.args.includes('--json') ? JSON.stringify(report) : formatTextReport(report);

  Deno.stdout.writeSync(new TextEncoder().encode(`${output}\n`));

  const breaks = boundaryBreaks(report);

  if (breaks.length) {
    Deno.stderr.writeSync(new TextEncoder().encode(`${breaks.join('\n')}\n`));
    Deno.exit(1);
  }
}

if (import.meta.main) {
  await main();
}

Deno.test(
  'classifyImports classifies operations, types, multi-line lib value, and skips own folder',
  () => {
    const domains = new Set(['projects', 'stacks']);

    const source = [
      "import { Load } from '@/projects/operations/load.ts';",
      "import type { Manifest } from '@/projects/schemas.ts';",
      'import {',
      '  normalizeDomain,',
      '  resolveHost,',
      "} from '@/projects/lib/domain.ts';",
      "import { localHelper } from '@/stacks/lib/local.ts';",
    ].join('\n');

    assertEquals(classifyImports(source, 'stacks', domains), [
      { target: 'projects', path: 'operations/load.ts', kind: 'operations' },
      { target: 'projects', path: 'schemas.ts', kind: 'types' },
      { target: 'projects', path: 'lib/domain.ts', kind: 'inside' },
    ]);
  },
);

Deno.test(
  'classifyImports ignores shared and presentation targets, handles inline type imports and comments',
  () => {
    const domains = new Set(['projects', 'stacks', 'volumes']);

    const source = [
      "import { operation } from '@/core/operation.ts';",
      "import { tryCommand } from '@/infrastructure/docker.ts';",
      "import { attempt } from '@/cli/attempt.ts';",
      "import { type Manifest, type Repo } from '@/projects/schemas.ts';",
      "import { type Compose, tryCompose } from '@/stacks/compose.ts';",
      "import { createStack } from '@/stacks/stacks.ts';",
      "import type { SeedStrategy } from '@/volumes/operations/seed.ts';",
      "// import { ignored } from '@/projects/lib/commented.ts';",
      "/* import { alsoIgnored } from '@/projects/lib/block.ts'; */",
    ].join('\n');

    assertEquals(classifyImports(source, 'cli', domains), [
      { target: 'projects', path: 'schemas.ts', kind: 'types' },
      { target: 'stacks', path: 'compose.ts', kind: 'inside' },
      { target: 'stacks', path: 'stacks.ts', kind: 'public' },
      { target: 'volumes', path: 'operations/seed.ts', kind: 'operations' },
    ]);
  },
);

Deno.test(
  'summarizeBoundaries and formatTextReport sort pairs, dedupe inside paths, and total',
  () => {
    const report = summarizeBoundaries([
      { caller: 'workspaces', target: 'stacks', path: 'compose.ts', kind: 'inside' },
      { caller: 'workspaces', target: 'stacks', path: 'compose.ts', kind: 'inside' },
      { caller: 'workspaces', target: 'stacks', path: 'lib/a.ts', kind: 'inside' },
      { caller: 'cli', target: 'projects', path: 'operations/load.ts', kind: 'operations' },
      { caller: 'cli', target: 'projects', path: 'schemas.ts', kind: 'types' },
      { caller: 'cli', target: 'projects', path: 'operations/init.ts', kind: 'operations' },
      { caller: 'cli', target: 'projects', path: 'projects.ts', kind: 'public' },
    ]);

    assertEquals(report, {
      pairs: [
        {
          caller: 'cli',
          target: 'projects',
          operations: 2,
          types: 1,
          public: 1,
          inside: 0,
          insidePaths: [],
        },
        {
          caller: 'workspaces',
          target: 'stacks',
          operations: 0,
          types: 0,
          public: 0,
          inside: 3,
          insidePaths: ['compose.ts', 'lib/a.ts'],
        },
      ],
      totals: {
        operations: 2,
        types: 1,
        public: 1,
        inside: 3,
        operationsSharePercent: 40,
      },
    });

    assertEquals(
      formatTextReport(report),
      [
        'cli -> projects: operations 2, types 1, public 1, inside 0',
        'workspaces -> stacks: operations 0, types 0, public 0, inside 3',
        '  compose.ts',
        '  lib/a.ts',
        'total: operations 2, types 1, public 1, inside 3 (40% through operations)',
      ].join('\n'),
    );
  },
);

Deno.test('boundaryBreaks names each reach inside a domain and each arrow the map lacks', () => {
  const report = summarizeBoundaries([
    { caller: 'stacks', target: 'volumes', path: 'operations/seed.ts', kind: 'operations' },
    { caller: 'stacks', target: 'volumes', path: 'queries/owners.ts', kind: 'inside' },
    { caller: 'volumes', target: 'workspaces', path: 'operations/list.ts', kind: 'operations' },
  ]);

  assertEquals(boundaryBreaks(report, { stacks: ['volumes'], volumes: ['docker'] }), [
    'stacks reaches inside volumes: queries/owners.ts',
    'volumes -> workspaces is not in the domain map',
  ]);
});

Deno.test(
  'the domains of src talk only through operations, types and public files, as the map says',
  async () => {
    assertEquals(boundaryBreaks(await scanBoundaries('src')), []);
  },
);
