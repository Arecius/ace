import { operation } from '@/core/operation.ts';
import type { Manifest } from '@/projects/schemas.ts';
import { checkoutOf } from '@/workspaces/queries/checkoutOf.ts';

type FetchCheckoutInput = { manifest: Manifest; projectRoot: string };

/**
 * Workspaces.FetchCheckout: the manifest by the own-checkout rule, and where the project's
 * ace.yaml is from the top of its repository.
 *
 * @returns The manifest, with the project's own checkout as its repository when it is one, and the
 *   project's path from the top of the repository (`''` at the top or in no repository).
 */
export const FetchCheckout = operation({
  name: 'Workspaces.FetchCheckout',
  context: ({ manifest }: FetchCheckoutInput) => ({ project: manifest.project.id }),
  process({ manifest, projectRoot }) {
    return checkoutOf(manifest, projectRoot);
  },
});
