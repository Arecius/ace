import { operation } from '@/core/operation.ts';
import { shareAuth } from '@/stacks/lib/shareConfig.ts';
import { ngrokToken } from '@/stacks/queries/ngrokToken.ts';

type FetchShareCredentialsInput = { auth: boolean; env: Record<string, string> };

/**
 * Stacks.FetchShareCredentials: prepares the credentials used for a share and its confirmation.
 *
 * @returns The HTTP auth credentials when requested and the ngrok account token when available.
 */
export const FetchShareCredentials = operation({
  name: 'Stacks.FetchShareCredentials',
  async process({ auth, env }: FetchShareCredentialsInput) {
    return { auth: shareAuth(auth, env.ACE_SHARE_AUTH), ngrokToken: await ngrokToken(env) };
  },
});
