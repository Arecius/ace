import { ngrokConfigTexts } from '@/infrastructure/ngrokConfig.ts';
import { ngrokTokenFromConfig, ngrokTokenVariable } from '@/stacks/lib/shareConfig.ts';

// The ngrok account token: the variable ngrok itself reads, else the one `ngrok config
// add-authtoken` saved on this machine.
export async function ngrokToken(
  env: Record<string, string>,
  texts: (variables: Record<string, string>) => AsyncIterable<string> = ngrokConfigTexts,
): Promise<string | undefined> {
  if (env[ngrokTokenVariable]) {
    return env[ngrokTokenVariable];
  }

  for await (const text of texts(env)) {
    const token = ngrokTokenFromConfig(text);

    if (token) {
      return token;
    }
  }

  return undefined;
}
