import type { ShareStartOutput } from '@/stacks/operations/share/start.ts';
import type { ShareStatus, ShareStopOutput } from '@/stacks/operations/share/stop.ts';
import { table, title, type View } from '@/cli/human/shared.ts';
import type { Style } from '@/cli/style.ts';

export function renderShareStart(view: View): string[] {
  const { data, style } = view;
  const { shares } = data as unknown as ShareStartOutput;
  const fresh = shares.some((share) => !share.alreadyShared);
  const unanswered = shares.some((share) => share.answers === false);

  return [
    `${title(view)} is ${style.good('shared')} on the internet`,
    ...table(
      shares.map((share) => [
        share.endpoint,
        style.action(share.url),
        style.dim(`→ ${share.localUrl}`),
        style.dim(share.alreadyShared ? `${share.provider}, already shared` : share.provider),
      ]),
    ),
    ...shares.flatMap((share) => credentialLines(share, style)),
    ...(fresh
      ? [
          style.dim(
            'Anyone with the URL reaches the service until ace share --stop, ace stop or ace down.',
          ),
        ]
      : []),
    ...(unanswered
      ? [
          style.pending(
            'The tunnel did not answer yet; Cloudflare can take a minute more. Opened before ' +
              'that, your resolver may say the name is missing for another minute.',
          ),
        ]
      : []),
  ];
}

// The password is said once, when the share is made: Ace keeps it nowhere.
function credentialLines(
  { endpoint, auth }: ShareStartOutput['shares'][number],
  style: Style,
): string[] {
  if (!auth) {
    return [];
  }

  return auth.password
    ? [
        `  ${endpoint} asks for user ${style.bold(auth.user)} and password ${style.bold(auth.password)}`,
      ]
    : [
        style.dim(
          `  ${endpoint} asks for the password of ${auth.user}, said when it was shared; ace share --auth makes a new one.`,
        ),
      ];
}

export function renderShareStop(view: View): string[] {
  const { data, style } = view;
  const { stopped } = data as unknown as ShareStopOutput;

  if (!stopped.length) {
    return [`${title(view)} was ${style.dim('not shared')}`];
  }

  return [
    `${title(view)} is ${style.dim('no longer shared')}: ${stopped
      .map(({ endpoint }) => endpoint)
      .join(', ')}`,
  ];
}

// The shares of a stack, under its services in `ace status`.
export function shareLines(shares: ShareStatus[], style: Style): string[] {
  if (!shares.length) {
    return [];
  }

  return [
    style.bold('Shared on the internet'),
    ...table(
      shares.map((share) => [
        share.endpoint,
        share.url ? style.action(share.url) : style.pending('no tunnel'),
        style.dim(share.auth ? `${share.provider}, password` : share.provider),
      ]),
    ),
  ];
}
