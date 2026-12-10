import { operation } from '@/core/operation.ts';
import { isShareProvider, type ShareProvider } from '@/stacks/lib/shareConfig.ts';

type FetchShareProviderInput = { configured: string | undefined };

/**
 * Stacks.FetchShareProvider: interprets the machine's configured tunnel provider.
 *
 * @returns The configured provider and the invalid value, if one was supplied.
 */
export const FetchShareProvider = operation({
  name: 'Stacks.FetchShareProvider',
  process({ configured }: FetchShareProviderInput): {
    provider: ShareProvider | undefined;
    invalid: string | null;
  } {
    if (configured && !isShareProvider(configured)) {
      return { provider: undefined, invalid: configured };
    }

    // Preserve an explicitly empty setting when Share.Start chooses its provider.
    return { provider: configured as ShareProvider | undefined, invalid: null };
  },
});
