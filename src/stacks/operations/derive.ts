import { operation, reject } from '@/core/operation.ts';
import type { DockerInspection } from '@/infrastructure/docker.ts';
import type { Manifest, Project } from '@/projects/schemas.ts';
import { endpointVariableName } from '@/projects/lib/validation.ts';
import { resolveVariables } from '@/projects/lib/variables.ts';
import {
  endpointHostVariables,
  resolveEndpoints,
  type ResolvedEndpointInfo,
} from '@/stacks/lib/endpointUrls.ts';
import { dirname } from '@std/path';
import { missingAsNull } from '@/stacks/lib/missingAsNull.ts';
import {
  describeVariant,
  noVariant,
  runningVariant,
  sameVariant,
  savedVariant,
  type StackVariant,
  variantActive,
  variantFile,
  variantVariables,
} from '@/stacks/lib/variants.ts';
import { type Probe, ResolvePorts } from '@/stacks/operations/resolvePorts.ts';
import { Select, type SelectInput } from '@/projects/operations/select.ts';

type SelectedWorkspace = Awaited<ReturnType<typeof Select.execute>>;

type DeriveInput = SelectInput & {
  inspection: DockerInspection;
  probe?: Probe;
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
 * Stacks.Derive: everything a stack operation needs for the selected workspace, from the
 * directory, ace.yaml, Git and Docker: its Compose project, ports, variant and environment.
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

async function validate(input: DeriveInput): Promise<SelectedWorkspace> {
  const selected = await Select.execute(input);

  if (input.variant?.name && !selected.manifest.variants[input.variant.name]) {
    return reject('variant_unknown');
  }

  return selected;
}

async function process(input: DeriveInput, selected: SelectedWorkspace): Promise<DerivedContext> {
  const { inspection, probe, variant: asked, changeVariant = false } = input;
  const { project, manifest, projectRoot, workspaceName, workspaceRoot, composeProject } = selected;

  const containers = await inspection.listByLabel(
    'container',
    `com.docker.compose.project=${composeProject}`,
  );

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

  const endpoints = resolveEndpoints(manifest, ports, workspaceName);

  const urls = Object.fromEntries(
    endpoints.map((endpoint) => [endpointVariableName(endpoint.key), endpoint.url]),
  );

  const hostEnvironment = endpointHostVariables(endpoints);

  const variables = resolveVariables(
    { ...manifest.variables, ...variantVariables(manifest, variant) },
    {
      namespace: composeProject,
      workspace: workspaceName,
      project: manifest.project.id,
      ports: Object.fromEntries(ports.map(({ key, port }) => [key, String(port)])),
      urls: Object.fromEntries(endpoints.map((endpoint) => [endpoint.key, endpoint.url])),
      hosts: Object.fromEntries(endpoints.map((endpoint) => [endpoint.key, endpoint.host])),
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
    endpoints,
    variant,
    runningVariant: running,
    environment: {
      ACE_PROJECT_ID: manifest.project.id,
      ACE_WORKSPACE: workspaceName,
      ACE_NAMESPACE: composeProject,
      ACE_WORKSPACE_ROOT: project.root,
      ...portEnvironment,
      ...urls,
      ...hostEnvironment,
      ...variables,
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

// What `writeVariant` needs to say which stack runs which variant.
type VariantSave = { workspaceRoot: string; composeProject: string; variant: StackVariant };

// Saves the variant the stack is rendered with; a stack without one leaves no file. A file that
// already says the same is not written again, so its time keeps saying when the variant changed.
// It mirrors the read above; the Compose preparation calls it.
export async function writeVariant(save: VariantSave): Promise<void> {
  const { workspaceRoot, composeProject, variant } = save;
  const file = variantFile(workspaceRoot);

  if (!variantActive(variant)) {
    await Deno.remove(file).catch(missingAsNull);

    return;
  }

  const text = `${JSON.stringify(
    { stack: composeProject, variant: variant.name, set: variant.set },
    null,
    2,
  )}\n`;

  const saved = await Deno.readTextFile(file).catch(missingAsNull);

  if (saved === text) {
    return;
  }

  await Deno.mkdir(dirname(file), { recursive: true });
  await Deno.writeTextFile(file, text);
}
