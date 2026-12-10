import { reject, type RejectionError } from '@/core/operation.ts';

export type OwnershipLabels = Record<string, string>;

/**
 * Planned resource descriptor for name-conflict checking.
 */
export type PlannedResource = { kind: string; name: string };

/**
 * Existing resource descriptor with optional labels.
 */
export type ExistingResource = {
  kind: string;
  name: string;
  labels?: Record<string, string>;
};

/**
 * Check planned resources against existing objects for foreign same-name conflicts.
 * Per section 16.3: a matching name is not proof of ownership; check labels.
 * Rejects with `foreign_resource_conflict` (`kind`, `name`) for every existing object
 * that shares a planned name but does not carry our exact ownership labels.
 */
export function checkNameConflicts(
  planned: PlannedResource[],
  existing: ExistingResource[],
  labels: OwnershipLabels,
): void {
  const errors: RejectionError[] = [];

  for (const plannedResource of planned) {
    // Find existing objects with the same kind and name.
    const matchingExisting = existing.filter(
      (e) => e.kind === plannedResource.kind && e.name === plannedResource.name,
    );

    for (const existingResource of matchingExisting) {
      // Check if it has our exact labels — ours, OK.
      const isOurs = owns(existingResource.labels, labels);

      if (!isOurs) {
        // No matching labels or partial match: foreign resource conflict.
        errors.push({
          id: 'foreign_resource_conflict',
          kind: plannedResource.kind,
          name: plannedResource.name,
        });
      }
    }
  }

  if (errors.length > 0) {
    reject(...errors);
  }
}

/**
 * Check whether existing labels carry the expected labels.
 * A matching name is not proof of ownership; every label must be present and match exactly.
 */
export function owns(
  existingLabels: Record<string, string> | undefined,
  ourLabels: OwnershipLabels,
): boolean {
  if (!existingLabels) {
    return false;
  }

  // Verify all our labels are present and match.
  const allLabelsMatch = Object.entries(ourLabels).every(
    ([key, value]) => existingLabels[key] === value,
  );

  // Verify we have all our label keys present.
  const hasOurLabels = Object.keys(ourLabels).every((key) => existingLabels[key] !== undefined);

  return allLabelsMatch && hasOurLabels;
}
