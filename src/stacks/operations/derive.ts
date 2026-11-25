import { attempt, fail, succeed } from '@/core/operation.ts';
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
import { createSelect, type SelectInput } from '@/projects/operations/select.ts';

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
    const resolved = await attempt(trace, () => Select.execute(input));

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
