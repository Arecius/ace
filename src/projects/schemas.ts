import { z } from 'zod';

const text = z.string().refine((value) => !value.includes('\0'));
const strings = z.array(text).default([]);
const slug = z.string().regex(/^[a-z][a-z0-9-]{0,39}$/);
const relativePath = text.refine((value) => !value.startsWith('/'));
const taskName = z.string().regex(/^[a-z][a-z0-9:-]{0,63}$/);
const variableName = z.string().regex(/^[A-Z_][A-Z0-9_]*$/);

const RepositorySchema = z.strictObject({
  path: relativePath,
  remote: text.optional(),
  baseRef: text.optional(),
  requires: strings,
  environmentFiles: z
    .array(
      z.strictObject({
        source: relativePath,
        destination: relativePath,
        workspaceSource: z.enum(['primary', 'example']).default('example'),
      }),
    )
    .default([]),
});

const memoryUnits: Record<string, number> = { '': 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3 };

// A Docker-style size (`512`, `64m`, `1g`, `1.5GB`) in whole bytes, or null when it is not one or
// comes to less than one byte.
export function parseMemorySize(value: string): number | null {
  const match = /^(\d+(?:\.\d+)?)([kmg]?)b?$/i.exec(value);

  if (!match) {
    return null;
  }

  const bytes = Math.floor(Number(match[1]) * memoryUnits[match[2].toLowerCase()]);

  return bytes >= 1 ? bytes : null;
}

// How a task runs as shards at once: `shards` is a count or `auto` (as many as fit, up to `max`),
// and each shard is budgeted `cpus` and, when set, `memory`. `shardSetup` runs before each shard
// and `shardTeardown` after it, both with the shard's ACE_SHARD and ACE_SHARDS.
const ParallelSchema = z
  .strictObject({
    shards: z.union([z.literal('auto'), z.number().int().min(1).max(64)]).default('auto'),
    max: z.number().int().min(1).max(64).default(4),
    cpus: z.number().positive().default(1),
    memory: text.refine((value) => parseMemorySize(value) !== null).optional(),
    shardSetup: text.optional(),
    shardTeardown: text.optional(),
  })
  .transform((parallel) => ({
    ...parallel,
    memoryBytes: parallel.memory === undefined ? null : parseMemorySize(parallel.memory),
  }));

export type Parallel = z.infer<typeof ParallelSchema>;

// A task runs either an `argv` or a `script`: a path to a file in the project, run inside the
// service. A script takes the arguments after `--` unless `forwardArgs: none` says otherwise.
export const TaskSchema = z
  .strictObject({
    service: text,
    repository: text.optional(),
    mode: z.enum(['run', 'exec']).default('run'),
    interactive: z.boolean().default(false),
    requires: strings,
    dependsOn: strings,
    argv: z.array(text).min(1).optional(),
    script: text.optional(),
    targetedArgv: z.array(text).min(1).optional(),
    forwardArgs: z.enum(['none', 'append']).optional(),
    // Mounts each forwarded argument that is a file or folder of the machine outside the project
    // into the task's one-off container, at the same path.
    hostFiles: z.enum(['readOnly', 'readWrite']).optional(),
    environmentFiles: strings,
    environment: z.record(text, text).default({}),
    timeoutSeconds: z.number().int().positive().max(86400).default(600),
    parallel: ParallelSchema.optional(),
    // What a heavy task holds from the machine's pool while it runs, shared with every Ace run of
    // the user; a task without cpus never waits. A parallel task's shards declare their own.
    cpus: z.number().positive().optional(),
    memory: text.refine((value) => parseMemorySize(value) !== null).optional(),
  })
  .transform((task) => ({
    ...task,
    forwardArgs: task.forwardArgs ?? (task.script === undefined ? 'none' : 'append'),
    ...(task.memory === undefined ? {} : { memoryBytes: parseMemorySize(task.memory) }),
  }));

// A task of a deploy environment runs the project's own `argv` or `script` on the host, from the
// checkout as it is now. A script's summary is its header, so only an `argv` task declares one.
const OpsTaskSchema = z.strictObject({
  argv: z.array(text).min(1).optional(),
  script: text.optional(),
  summary: text.optional(),
  readOnly: z.boolean().default(false),
  timeoutSeconds: z.number().int().positive().max(86400).default(600),
});

// A deploy environment runs the project's own `argv` or `script` on the host, from a worktree of
// the commit being deployed. `repository` picks the repository; otherwise the project's Git root.
// `status` is a script `ace deploys <environment>` runs from the checkout as it is now, and `ops`
// holds the tasks `ace ops <environment>` runs from it.
export const DeploySchema = z.strictObject({
  repository: text.optional(),
  argv: z.array(text).min(1).optional(),
  script: text.optional(),
  status: text.optional(),
  environmentFiles: strings,
  timeoutSeconds: z.number().int().positive().max(86400).default(3600),
  // Where a deploy's outcome tag goes: pushed to origin, kept in this checkout, or not made.
  tags: z.enum(['push', 'local', 'off']).default('push'),
  ops: z.record(taskName, OpsTaskSchema).default({}),
});

const ServiceSchema = z.strictObject({
  repositories: strings,
  buildOwner: text.optional(),
  kind: z.enum(['daemon', 'oneshot']).default('daemon'),
  gitAccess: z.boolean().default(false),
  // Cpus an image build of this service holds from the machine's pool while it runs.
  buildCpus: z.number().positive().default(2),
});

const PortSchema = z.strictObject({
  service: text,
  target: z.number().int().min(1).max(65535),
  // The name Compose reads the reserved host port from; a project may instead place the port with
  // `{port.<key>}` in `variables`.
  variable: variableName.optional(),
  protocol: z.enum(['tcp', 'udp']).default('tcp'),
  preferred: z.number().int().min(1024).max(65535).optional(),
  host: z.literal('127.0.0.1').default('127.0.0.1'),
});

// A Docker image reference; it never starts like an option of `docker run`.
const imageReference = text.regex(/^[a-zA-Z0-9][a-zA-Z0-9._/:@-]*$/);

// The images `ace share` runs, each replacing the one Ace ships with: the tunnel client of a
// provider, and the proxy that asks for the password of a share made with `--auth`.
const ShareSchema = z.strictObject({
  images: z
    .strictObject({
      cloudflare: imageReference.optional(),
      ngrok: imageReference.optional(),
      auth: imageReference.optional(),
    })
    .default({}),
});

// How a service is debugged: `terminal` says its container has a terminal a breakpoint prompt
// (byebug, pry, pdb) reads from, and `port` names the declared port an editor's debugger connects
// to. `variant` is the stack variant that starts the service in its debug mode.
const DebugSchema = z.strictObject({
  terminal: z.boolean().default(false),
  port: text.optional(),
  variant: slug.optional(),
});

const domainHostPattern = /^[a-z0-9.{}-]+$/;

const EndpointDomainObjectSchema = z.strictObject({
  host: text.regex(domainHostPattern).optional(),
  wildcard: z.boolean().default(false),
  tls: z.boolean().optional(),
  proxy: z.boolean().default(true),
});

const EndpointDomainSchema = z.union([
  z.boolean(),
  text.regex(domainHostPattern),
  EndpointDomainObjectSchema,
]);

const EndpointSchema = z.strictObject({
  service: text,
  port: text,
  scheme: z.enum(['http', 'https']).optional(),
  path: text.refine((value) => value.startsWith('/')).default('/'),
  domain: EndpointDomainSchema.optional(),
});

export const ManifestSchema = z.strictObject({
  schemaVersion: z.literal(1),
  project: z.strictObject({
    id: slug,
    description: text.optional(),
  }),
  compose: z.strictObject({
    files: z.array(relativePath).min(1),
    projectDirectory: relativePath.default('.'),
    environmentFiles: strings,
    profiles: strings,
    definitionRepository: text.optional(),
  }),
  repositories: z.record(slug, RepositorySchema).default({}),
  services: z.record(text, ServiceSchema).default({}),
  defaults: z.strictObject({
    services: z.array(text).min(1),
    endpoint: text.optional(),
  }),
  workspaces: z
    .strictObject({
      mode: z.enum(['worktree', 'directory']).optional(),
      root: relativePath.optional(),
      branchPrefix: text.default('ace/'),
    })
    .default({ branchPrefix: 'ace/' }),
  tasks: z.record(taskName, TaskSchema).default({}),
  startup: z.strictObject({ tasks: strings }).default({ tasks: [] }),
  deploy: z.record(slug, DeploySchema).default({}),
  resources: z
    .strictObject({
      volumes: z
        .record(
          text,
          z.strictObject({
            scope: z.enum(['workspace', 'external']).default('workspace'),
            persistent: z.boolean().default(true),
            purpose: z.enum(['development', 'test', 'cache']).default('development'),
            // The workspace whose volume a workspace that lacks it gets a copy of, at `ace up`.
            seed: z
              .string()
              .regex(/^[a-z][a-z0-9_-]{0,39}$/)
              .optional(),
          }),
        )
        .default({}),
    })
    .default({ volumes: {} }),
  ports: z.record(text, PortSchema).default({}),
  // Compose interpolation variables the project names itself, set from Ace values through
  // placeholders such as `{port.web}` or `{namespace}-dev`.
  variables: z.record(variableName, text).default({}),
  // Named sets of variables layered over `variables` by `ace up --variant <name>`.
  variants: z
    .record(slug, z.strictObject({ variables: z.record(variableName, text).default({}) }))
    .default({}),
  endpoints: z.record(text, EndpointSchema).default({}),
  share: ShareSchema.default({ images: {} }),
  // The services `ace debug` knows how to debug, by service name.
  debug: z.record(text, DebugSchema).default({}),
  routing: z
    .strictObject({
      enabled: z.boolean().default(false),
      defaultEndpoint: text.optional(),
      routes: z
        .record(
          text,
          z.strictObject({
            service: text,
            target: z.number().int().min(1).max(65535),
            hostname: text.regex(/^(\*\.)?[a-zA-Z0-9.{}-]+$/),
            path: text.default('/'),
          }),
        )
        .default({}),
    })
    .optional(),
});

export type Manifest = z.infer<typeof ManifestSchema>;

export type Project = {
  manifest: Manifest;
  manifestPath: string;
  // Where the manifest's relative paths resolve from: its own folder, or the workspace's.
  directory: string;
  root: string;
  hash: string;
  unresolvedDefinitions?: string[];
};

// The project and workspace a folder belongs to, as `Workspaces.Resolve` finds them: plain data
// for the domains below workspaces, which take it from their callers.
export type ResolveOutput = {
  project: Project;
  manifest: Manifest;
  projectRoot: string;
  workspaceName: string;
  // The project's folder in the workspace.
  workspaceRoot: string;
  composeProject: string;
  repositoryRoots: string[];
};

// What `Workspaces.Resolve` gives: that, and where the project is in its repository and workspace.
export type ResolvedWorkspace = ResolveOutput & {
  // The folder of the project's ace.yaml from the top of its repository; `''` at the top, and for a
  // project that is not its own checkout.
  projectPath: string;
  // The workspace's folder: the top of its worktree, which holds `workspaceRoot`; the same folder
  // when `projectPath` is `''`.
  worktreeRoot: string;
};
