import type { Manifest } from '@/projects/schemas.ts';
import type { ComposeModel } from '@/infrastructure/composeModel.ts';

// The volumes `ace up` must seed: those with a `seed` naming another workspace, which this
// workspace does not have yet.
export function seededKeys({
  manifest,
  model,
  workspaceName,
}: {
  manifest: Manifest;
  model: ComposeModel;
  workspaceName: string;
}): [string, string][] {
  return Object.entries(manifest.resources.volumes).flatMap(([key, volume]) =>
    volume.seed &&
    volume.seed !== workspaceName &&
    model.volumes[key] &&
    !model.volumes[key].external
      ? [[key, volume.seed] as [string, string]]
      : [],
  );
}
