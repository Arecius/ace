import { fail, type OperationResult } from '@/core/operation.ts';
import { attempt } from '@/cli/attempt.ts';
import { createCloudflared } from '@/infrastructure/cloudflared.ts';
import { createDocker, createDockerInspection } from '@/infrastructure/docker.ts';
import { join } from '@std/path';
import { createCompose } from '@/stacks/compose.ts';
import { missingAsNull } from '@/stacks/lib/missingAsNull.ts';
import {
  isShareProvider,
  ngrokTokenFromConfig,
  ngrokTokenVariable,
  defaultShareUser,
  shareCredentials,
  type ShareProvider,
} from '@/stacks/lib/shareConfig.ts';
import { ShareStart, type ShareStartInput } from '@/stacks/operations/shareStart.ts';
import { ShareStop } from '@/stacks/operations/shareStop.ts';
import type { Call, Outcome } from './call.ts';

// The provider every share on this machine uses when --provider does not say.
const providerVariable = 'ACE_SHARE_PROVIDER';
// The domain of the Cloudflare account every share on this machine gets a hostname under.
const domainVariable = 'ACE_SHARE_DOMAIN';

// The credentials of every share started with --auth on this machine, as user:password. Without
// it Ace makes a password for each share.
const authVariable = 'ACE_SHARE_AUTH';
const passwordAlphabet = 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const passwordLength = 20;

// A password nobody chose: letters and digits that are not mistaken for one another.
function newPassword(): string {
  const picks = crypto.getRandomValues(new Uint32Array(passwordLength));

  return Array.from(picks, (pick) => passwordAlphabet[pick % passwordAlphabet.length]).join('');
}

// Where an installed ngrok keeps its configuration, newest place first.
function ngrokConfigFiles(env: Record<string, string>): string[] {
  const home = env.HOME;

  if (!home) {
    return [];
  }

  return [
    ...(env.XDG_CONFIG_HOME ? [join(env.XDG_CONFIG_HOME, 'ngrok', 'ngrok.yml')] : []),
    join(home, 'Library', 'Application Support', 'ngrok', 'ngrok.yml'),
    join(home, '.config', 'ngrok', 'ngrok.yml'),
    join(home, '.ngrok2', 'ngrok.yml'),
  ];
}

// The ngrok account token: the variable ngrok itself reads, else the one `ngrok config
// add-authtoken` saved on this machine.
export async function ngrokToken(env: Record<string, string>): Promise<string | undefined> {
  if (env[ngrokTokenVariable]) {
    return env[ngrokTokenVariable];
  }

  for (const file of ngrokConfigFiles(env)) {
    const text = await Deno.readTextFile(file).catch(missingAsNull);
    const token = text === null ? null : ngrokTokenFromConfig(text);

    if (token) {
      return token;
    }
  }

  return undefined;
}

// The operation never asks: it refuses to publish until the run is confirmed, after every other
// refusal. Only then is the person asked. With no terminal, or with --json, the refusal stands.
async function startAfterAsking(
  call: Call,
  start: (confirmed: boolean) => Promise<OperationResult<unknown>>,
): Promise<OperationResult<unknown>> {
  const refused = await start(call.input.yes === true);

  if (refused.success || refused.errors[0].id !== 'share_confirmation_required') {
    return refused;
  }

  const answer = await call.question(
    `Publish ${refused.errors[0].endpoints} on the internet? Anyone with the URL reaches it. [y/N] `,
  );

  if (!answer.success || answer.data === null) {
    return answer.success ? refused : answer;
  }

  return answer.data ? start(true) : fail('share_declined');
}

// `ace share [endpoint ...]`: publishes endpoints of the workspace's stack on the internet through
// a tunnel, and with --stop ends that.
export async function shareCommand(call: Call): Promise<Outcome> {
  const { input, trace, runner, signal, refuse, complete } = call;
  const endpoints = input.command.slice(1);
  const machineProvider = Deno.env.get(providerVariable);

  call.performs(input.stop ? 'Share.Stop' : 'Share.Start');

  if (machineProvider && !isShareProvider(machineProvider)) {
    return refuse(`${providerVariable} needs cloudflare or ngrok, not ${machineProvider}.`);
  }

  const derived = await call.derive();

  if (!derived.success) {
    return complete(derived);
  }

  const { data: context } = derived;
  const docker = createDocker({ runner, signal });
  const inspection = createDockerInspection({ docker, signal });
  const named = { ...trace, projectId: context.manifest.project.id };

  if (input.stop) {
    return complete(
      await attempt(named, () => ShareStop.execute({ docker, inspection, context, endpoints })),
    );
  }

  const env = Deno.env.toObject();
  const given = env[authVariable];
  // Text that is no user:password reaches the operation as it is, which refuses it.
  const chosen = given ? (shareCredentials(given) ?? { user: given, password: '' }) : null;

  const auth = input.auth
    ? (chosen ?? { user: defaultShareUser, password: newPassword() })
    : undefined;

  const request: ShareStartInput = {
    compose: createCompose({ runner, signal }),
    docker,
    inspection,
    context,
    endpoints,
    all: input.all,
    provider: input.provider ?? (machineProvider as ShareProvider | undefined),
    hostname: input.hostname?.toLowerCase(),
    domain: env[domainVariable]?.toLowerCase(),
    cloudflared: createCloudflared({ runner, signal, env }),
    rewriteHost: input['rewrite-host'],
    auth,
    ngrokToken: await ngrokToken(env),
  };

  return complete(
    await startAfterAsking(call, (confirmed) =>
      attempt(named, () => ShareStart.execute({ ...request, confirmed })),
    ),
  );
}
