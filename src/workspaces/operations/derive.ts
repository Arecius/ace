import { join } from '@std/path';
import { fail, succeed } from '@/core/operation.ts';
import type { DockerInspection } from '@/infrastructure/docker.ts';
import { operation, type Trace } from '@/infrastructure/trace.ts';
import type { Manifest, Project } from '@/projects/schemas.ts';
import { endpointVariableName } from '@/projects/validation.ts';
import { resolveVariables } from '@/projects/variables.ts';
import { endpointUrlVariables } from '@/stacks/endpoint-urls.ts';
import {
  noVariant,
  readVariant,
  runningVariant,
  type StackVariant,
  variantVariables,
} from '@/stacks/variants.ts';
import { createResolvePorts } from '@/stacks/operations/resolve-ports.ts';
import { listNamedWorkspaces, workspacesRoot } from '@/workspaces/marker.ts';
import { createResolve, type ResolveOutput } from '@/workspaces/operations/resolve.ts';

type SelectInput = {
  directory: string;
  // `default` or a named workspace of the same project; absent means the one the directory is in.
  workspace?: string;
};

type DeriveInput = SelectInput & {
  // The variant asked for with --variant/--set; absent means the one the stack runs, or none.
  variant?: StackVariant;
};

// Everything a stack operation needs, derived from the directory, ace.yaml, Git and Docker.
export type DerivedContext = {
  project: Project;
  manifest: Manifest;
  projectRoot: string;
  workspaceName: string;
  workspaceRoot: string;
  composeProject: string;
  ports: { key: string; port: number }[];
  // The variant this command renders the stack with, and the one the running stack was brought up
  // with (null when the stack has no service container).
  variant: StackVariant;
  runningVariant: StackVariant | null;
  // Variables handed to Compose: ACE_* identity, each port variable, ACE_URL_<KEY>, the project's
  // own `variables` and the variant's.
  environment: Record<string, string>;
};

function validate({ directory }: SelectInput): string[] {
  return directory ? [] : ['directory_required'];
}

// The workspace a directory belongs to, or the named one of the same project; no Docker involved.
export function createSelect({ trace }: { trace: Trace }) {
  const Resolve = createResolve({ trace });

  return operation<SelectInput, ResolveOutput>('Workspaces.Select', trace, async (input) => {
    const errors = validate(input);

    if (errors.length) {
      return fail(...errors);
    }

    const resolved = await Resolve.execute({ directory: input.directory });

    if (!resolved.success) {
      return resolved;
    }

    const selected = input.workspace;

    if (!selected || selected === resolved.data.workspaceName) {
      return resolved;
    }

    const { manifest, projectRoot } = resolved.data;
    let folder = projectRoot;

    if (selected !== 'default') {
      const named = await listNamedWorkspaces({ manifest, projectRoot });

      if (!named.success) {
        return named;
      }

      if (!named.data.includes(selected)) {
        return fail('workspace_not_found');
      }

      folder = join(workspacesRoot(manifest, projectRoot), selected);
    }

    return Resolve.execute({ directory: folder });
  });
}

export function createDerive({
  inspection,
  probe,
  trace,
}: {
  inspection: DockerInspection;
  probe?: Parameters<typeof createResolvePorts>[0]['probe'];
  trace: Trace;
}) {
  const Select = createSelect({ trace });
  const ResolvePorts = createResolvePorts({ inspection, probe, trace });

  return operation<DeriveInput, DerivedContext>('Workspaces.Derive', trace, async (input) => {
    const resolved = await Select.execute(input);

    if (!resolved.success) {
      return resolved;
    }

    const { project, manifest, projectRoot, workspaceName, workspaceRoot, composeProject } =
      resolved.data;

    if (input.variant?.name && !manifest.variants[input.variant.name]) {
      return fail('variant_unknown');
    }

    const containers = await inspection.listByLabel(
      'container',
      `com.docker.compose.project=${composeProject}`,
    );

    if (!containers.success) {
      return containers;
    }

    const running = runningVariant(
      containers.data,
      await readVariant(workspaceRoot, composeProject),
    );

    const variant = input.variant ?? running ?? noVariant;

    let ports: DerivedContext['ports'] = [];
    let portEnvironment: Record<string, string> = {};

    // A project may publish nothing; there is then nothing to resolve.
    if (Object.keys(manifest.ports).length) {
      const resolvedPorts = await ResolvePorts.execute({
        ports: manifest.ports,
        composeProject,
        containers: containers.data,
      });

      if (!resolvedPorts.success) {
        return resolvedPorts;
      }

      ({ ports } = resolvedPorts.data);
      portEnvironment = resolvedPorts.data.environment;
    }

    const urls = endpointUrlVariables(manifest, ports);

    if (!urls.success) {
      return urls;
    }

    const variables = resolveVariables(
      { ...manifest.variables, ...variantVariables(manifest, variant) },
      {
        namespace: composeProject,
        workspace: workspaceName,
        project: manifest.project.id,
        ports: Object.fromEntries(ports.map(({ key, port }) => [key, String(port)])),
        urls: Object.fromEntries(
          Object.keys(manifest.endpoints).map((key) => [key, urls.data[endpointVariableName(key)]]),
        ),
      },
    );

    return succeed({
      project,
      manifest,
      projectRoot,
      workspaceName,
      workspaceRoot,
      composeProject,
      ports,
      variant,
      runningVariant: running,
      environment: {
        ACE_PROJECT_ID: manifest.project.id,
        ACE_WORKSPACE: workspaceName,
        ACE_NAMESPACE: composeProject,
        ACE_WORKSPACE_ROOT: project.root,
        ...portEnvironment,
        ...urls.data,
        ...variables,
        ...variant.set,
      },
    });
  });
}
