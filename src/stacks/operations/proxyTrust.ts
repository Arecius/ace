import { ExecContainer } from '@/docker/operations/execContainer.ts';
import { RunContainer } from '@/docker/operations/runContainer.ts';
import { InspectContainer } from '@/docker/operations/inspectContainer.ts';
import { InspectVolume } from '@/docker/operations/inspectVolume.ts';
import { join } from '@std/path';
import { operation, reject, rejectTool } from '@/core/operation.ts';
import type { Docker } from '@/docker/docker.ts';
import {
  hostEnvironment,
  type ProcessRunner,
  processSucceeded,
} from '@/infrastructure/process/request.ts';
import {
  proxyContainer,
  proxyDataVolume,
  proxyImage,
  proxyRootCertContainerPath,
} from '@/stacks/lib/proxyConfig.ts';
import { proxyRuntimeDir } from '@/stacks/lib/proxyDir.ts';
import { EnsureProxyDir } from '@/stacks/operations/ensureProxyDir.ts';

export type ProxyTrustInput = {
  docker: Docker;
  runner: ProcessRunner;
  signal: AbortSignal;
  proxyDir?: string;
  print?: boolean;
  os?: typeof Deno.build.os;
};

export type ProxyTrustOutput = {
  installed: boolean;
  certPath: string;
  command: string | null;
};

/**
 * Proxy.Trust: exports the shared Caddy proxy's public root CA certificate (never private keys)
 * and installs it in the local system trust store, or prints the path and command with `--print`.
 *
 * @returns Whether the CA was installed, the exported certificate path and the install command.
 * @error `proxy_dir_untrusted`: the folder for the proxy's files is a symlink, belongs to another
 *   user or is not a folder.
 * @error `proxy_ca_missing`: Caddy has not generated a local root CA yet.
 * @error `proxy_ca_invalid`: the exported file was not a public PEM certificate.
 * @error `proxy_trust_failed`: installing the certificate in the system trust store failed.
 */
export const ProxyTrust = operation({
  name: 'Proxy.Trust',
  process,
});

async function process(input: ProxyTrustInput): Promise<ProxyTrustOutput> {
  const { docker, runner, signal, print = false, os = Deno.build.os } = input;
  const dir = await EnsureProxyDir.execute({ dir: input.proxyDir ?? proxyRuntimeDir() });
  const cert = await exportPublicRootCert(docker);
  const certPath = join(dir, 'caddy-root-ca.crt');

  await Deno.writeTextFile(certPath, cert, { mode: 0o600 });

  const plan = trustPlan(os, certPath);

  if (print || !plan) {
    return { installed: false, certPath, command: plan?.display ?? null };
  }

  const installed = await runner.run({
    executable: '/bin/sh',
    argv: ['-c', plan.script, '--', certPath],
    cwd: dir,
    env: hostEnvironment(),
    stdin: 'inherit',
    output: 'inherit',
    timeoutMs: 120000,
    signal,
  });

  if (!processSucceeded(installed)) {
    rejectTool('trust store', 'proxy_trust_failed', installed);
  }

  return { installed: true, certPath, command: plan.display };
}

async function exportPublicRootCert(docker: Docker): Promise<string> {
  const proxy = (await InspectContainer.execute({ docker, id: proxyContainer })).inspection;
  const running = proxy?.State?.Status === 'running';

  let read;

  if (running) {
    read = await ExecContainer.execute({
      docker,
      container: proxyContainer,
      command: ['cat', proxyRootCertContainerPath],
    });
  } else {
    const volume = await InspectVolume.execute({ docker, name: proxyDataVolume });

    if (!volume) {
      return reject('proxy_ca_missing');
    }

    read = (
      await RunContainer.execute({
        docker,
        image: proxyImage,
        mounts: [{ source: proxyDataVolume, destination: '/data', readOnly: true }],
        command: ['cat', proxyRootCertContainerPath],
      })
    ).outcome;
  }

  if (!processSucceeded(read)) {
    return reject('proxy_ca_missing');
  }

  const text = read.stdout;

  if (!text.includes('-----BEGIN CERTIFICATE-----') || text.includes('PRIVATE KEY')) {
    return reject('proxy_ca_invalid');
  }

  return text;
}

function trustPlan(
  os: typeof Deno.build.os,
  certPath: string,
): { script: string; display: string } | null {
  if (os === 'darwin') {
    return {
      script:
        'sudo /usr/bin/security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain "$1"',
      display: `sudo /usr/bin/security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain ${certPath}`,
    };
  }

  if (os === 'linux') {
    return {
      script:
        'if command -v update-ca-certificates >/dev/null 2>&1; then ' +
        'sudo cp "$1" /usr/local/share/ca-certificates/ace-proxy-ca.crt && sudo update-ca-certificates; ' +
        'elif command -v update-ca-trust >/dev/null 2>&1; then ' +
        'sudo cp "$1" /etc/pki/ca-trust/source/anchors/ace-proxy-ca.crt && sudo update-ca-trust extract; ' +
        'else exit 1; fi',
      display: `sudo cp ${certPath} /usr/local/share/ca-certificates/ace-proxy-ca.crt && sudo update-ca-certificates`,
    };
  }

  return null;
}
