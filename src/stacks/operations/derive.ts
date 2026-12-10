import { ListContainersByLabel } from '@/docker/operations/listContainersByLabel.ts';
import { operation, reject } from '@/core/operation.ts';
import type { DockerInspection } from '@/docker/docker.ts';
import type { Manifest, Project } from '@/projects/schemas.ts';
import type { ResolveOutput } from '@/projects/operations/resolve.ts';
import type { ResolvedEndpointInfo } from '@/projects/lib/endpointUrls.ts';
import { FetchWorkspaceEnvironment } from '@/projects/operations/fetchWorkspaceEnvironment.ts';
import {
  describeVariant,
  noVariant,
  runningVariant,
  sameVariant,
  savedVariant,
  type StackVariant,
  variantFile,
} from '@/stacks/lib/variants.ts';
import { type Probe, ResolvePorts } from '@/stacks/operations/resolvePorts.ts';

type DeriveInput = {
  // The selected workspace, as its caller resolved it.
  resolved: ResolveOutput;
  inspection: DockerInspection;
  probe?: Probe;
  // The variant asked for with --variant/--set; absent means the one the stack runs, or none.
  variant?: StackVariant;
  // Only bringing the stack up may change its variant: any other command asking for a variant
  // that differs from the running one would render the stack differently from what runs.
  changeVariant?: boolean;
};

// Everything a stack operation needs, derived from the resolved workspace, ace.yaml and Docker.
export type DerivedContext = {
  project: Project;
  manifest: Manifest;
  projectRoot: string;
  workspaceName: string;
  workspaceRoot: string;
  composeProject: string;
  repositoryRoots: string[];
  ports: { key: string; port: number }[];
  // Resolved endpoints with URLs, hostnames and proxy flags.
  endpoints?: ResolvedEndpointInfo[];
  // The variant this command renders the stack with, and the one the running stack was brought up
  // with (null when the stack has no service container).
  variant: StackVariant;
  runningVariant: StackVariant | null;
  // Variables handed to Compose: ACE_* identity, each port variable, ACE_URL_<KEY>, the project's
  // own `variables` and the variant's.
  environment: Record<string, string>;
};

/**
 * Stacks.Derive: everything a stack operation needs for the workspace its caller resolved, from
 * ace.yaml and Docker: its Compose project, ports, variant and environment.
 *
 * @returns The derived context.
 * @error `variant_unknown`: ace.yaml does not declare the variant asked for.
 * @error `endpoint_unavailable`: an endpoint's port has no host port.
 * @error `endpoint_invalid`: two endpoints give the same variable name.
 * @error `variant_mismatch` (`running`, `asked`): the variant asked for is not the one the stack
 *   runs, and the caller may not change it.
 */
export const Derive = operation({
  name: 'Stacks.Derive',
  validate,
  process,
});

async function validate(input: DeriveInput) {
  const selected = input.resolved;

  if (input.variant?.name && !selected.manifest.variants[input.variant.name]) {
    return reject('variant_unknown');
  }

  const { inspection, probe, variant: asked, changeVariant = false } = input;
  const { manifest, workspaceName, workspaceRoot, composeProject } = selected;

  const containers = await ListContainersByLabel.execute({
    inspection,
    label: 'com.docker.compose.project',
    value: composeProject,
  });

  const running = runningVariant(containers, await readVariant(workspaceRoot, composeProject));
  const variant = asked ?? running ?? noVariant;

  // A project may publish nothing; there is then nothing to resolve.
  const { ports, environment: portEnvironment } = Object.keys(manifest.ports).length
    ? await ResolvePorts.execute({
        inspection,
        probe,
        ports: manifest.ports,
        composeProject,
        containers,
      })
    : { ports: [], environment: {} };

  const environment = await FetchWorkspaceEnvironment.execute({
    manifest,
    ports,
    workspaceName,
    composeProject,
    variantName: variant.name,
  });

  // Known only once Docker said what runs, and refused after everything else, as before.
  if (!changeVariant && running && !sameVariant(variant, running)) {
    return reject({
      id: 'variant_mismatch',
      running: describeVariant(running, { values: false }),
      asked: describeVariant(variant, { values: false }),
    });
  }

  return { selected, ports, portEnvironment, environment, variant, running };
}

function process(
  _input: DeriveInput,
  loaded: Awaited<ReturnType<typeof validate>>,
): DerivedContext {
  const { selected, ports, portEnvironment, environment, variant, running } = loaded;
  const { project, manifest, projectRoot, workspaceName, workspaceRoot, composeProject } = selected;
  const { endpoints, urlVariables, hostVariables, projectVariables } = environment;

  return {
    project,
    manifest,
    projectRoot,
    workspaceName,
    workspaceRoot,
    composeProject,
    repositoryRoots: selected.repositoryRoots,
    ports,
    endpoints,
    variant,
    runningVariant: running,
    environment: {
      ACE_PROJECT_ID: manifest.project.id,
      ACE_WORKSPACE: workspaceName,
      ACE_NAMESPACE: composeProject,
      ACE_WORKSPACE_ROOT: project.root,
      ...portEnvironment,
      ...urlVariables,
      ...hostVariables,
      ...projectVariables,
      ...variant.set,
    },
  };
}

// The variant saved for the stack, or null when none is (or the file is for another stack).
async function readVariant(
  workspaceRoot: string,
  composeProject: string,
): Promise<StackVariant | null> {
  let text: string;

  try {
    text = await Deno.readTextFile(variantFile(workspaceRoot));
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) {
      return null;
    }

    throw error;
  }

  return savedVariant(text, composeProject);
}
