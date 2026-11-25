import { operation, reject } from '@/core/operation.ts';
import type { Trace } from '@/core/trace.ts';
import type { DockerInspection } from '@/infrastructure/docker.ts';
import type { Manifest, Project } from '@/projects/schemas.ts';
import { endpointVariableName } from '@/projects/validation.ts';
import { resolveVariables } from '@/projects/variables.ts';
import { endpointUrlVariables } from '@/stacks/endpoint-urls.ts';
import {
  describeVariant,
  noVariant,
  readVariant,
  runningVariant,
  sameVariant,
  type StackVariant,
  variantVariables,
} from '@/stacks/variants.ts';
import { createResolvePorts } from '@/stacks/operations/resolve-ports.ts';
import { createSelect, type SelectInput } from '@/projects/operations/select.ts';

type DeriveInput = SelectInput & {
  // The variant asked for with --variant/--set; absent means the one the stack runs, or none.
  variant?: StackVariant;
  // Only bringing the stack up may change its variant: any other command asking for a variant
  // that differs from the running one would render the stack differently from what runs.
  changeVariant?: boolean;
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

/**
 * Workspaces.Derive: everything a stack operation needs for the selected workspace, from the
 * directory, ace.yaml, Git and Docker: its Compose project, ports, variant and environment.
 *
 * @returns The derived context.
 * @error `variant_unknown`: ace.yaml does not declare the variant asked for.
 * @error `endpoint_unavailable`: an endpoint's port has no host port.
 * @error `endpoint_invalid`: two endpoints give the same variable name.
 * @error `variant_mismatch:<running>:<asked>`: the variant asked for is not the one the stack
 *   runs, and the caller may not change it.
 */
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

  return operation({
    name: 'Workspaces.Derive',
    trace,
    validate,

    async process(
      { variant: asked, changeVariant = false }: DeriveInput,
      selected,
    ): Promise<DerivedContext> {
      const { project, manifest, projectRoot, workspaceName, workspaceRoot, composeProject } =
        selected;

      const containers = await inspection.listByLabel(
        'container',
        `com.docker.compose.project=${composeProject}`,
      );

      const running = runningVariant(containers, await readVariant(workspaceRoot, composeProject));
      const variant = asked ?? running ?? noVariant;

      // A project may publish nothing; there is then nothing to resolve.
      const { ports, environment: portEnvironment } = Object.keys(manifest.ports).length
        ? await ResolvePorts.execute({ ports: manifest.ports, composeProject, containers })
        : { ports: [], environment: {} };

      const urls = endpointUrlVariables(manifest, ports);

      const variables = resolveVariables(
        { ...manifest.variables, ...variantVariables(manifest, variant) },
        {
          namespace: composeProject,
          workspace: workspaceName,
          project: manifest.project.id,
          ports: Object.fromEntries(ports.map(({ key, port }) => [key, String(port)])),
          urls: Object.fromEntries(
            Object.keys(manifest.endpoints).map((key) => [key, urls[endpointVariableName(key)]]),
          ),
        },
      );

      // Known only once Docker said what runs, and refused after everything else, as before.
      if (!changeVariant && running && !sameVariant(variant, running)) {
        return reject({
          id: 'variant_mismatch',
          running: describeVariant(running, { values: false }),
          asked: describeVariant(variant, { values: false }),
        });
      }

      return {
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
          ...urls,
          ...variables,
          ...variant.set,
        },
      };
    },
  });

  async function validate(input: DeriveInput) {
    const selected = await Select.execute(input);

    if (input.variant?.name && !selected.manifest.variants[input.variant.name]) {
      return reject('variant_unknown');
    }

    return selected;
  }
}
