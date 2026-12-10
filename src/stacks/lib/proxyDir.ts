import { join } from '@std/path';
import { ownUid } from '@/infrastructure/ownUid.ts';

type ProxyDirEnv = { get(name: string): string | undefined };

// ACE_PROXY_DIR, else the user's runtime folder, else a folder of the user's own in the temp
// folder. Keeps proxy runtime files (lock, Caddyfile, exported public CA) out of HOME.
export function proxyRuntimeDir(
  env: ProxyDirEnv = Deno.env,
  uid: (tmp: string) => number | null = ownUid,
): string {
  const override = env.get('ACE_PROXY_DIR');

  if (override) {
    return override;
  }

  const runtime = env.get('XDG_RUNTIME_DIR');

  if (runtime) {
    return join(runtime, 'ace', 'proxy');
  }

  const tmp = env.get('TMPDIR') || '/tmp';

  return join(tmp, `ace-proxy-${uid(tmp)}`);
}
