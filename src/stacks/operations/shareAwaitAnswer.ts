import { RunContainer } from '@/docker/operations/runContainer.ts';
import { operation } from '@/core/operation.ts';
import type { Docker } from '@/docker/docker.ts';
import { processSucceeded } from '@/infrastructure/process/request.ts';
import { helperImage } from '@/infrastructure/rootCleanup.ts';

export type ShareAwaitAnswerInput = {
  docker: Docker;
  // The public origin of a new quick tunnel: `https://calm-river-demo.trycloudflare.com`.
  origin: string;
  now?: () => number;
};

// The helper stops asking by itself after a minute; the deadline is for a Docker that hangs.
const answerDeadlineMs = 75000;

// Requests the URL ($0) once a second, for a minute, until the tunnel answers. The new hostname
// ($1) is not asked of any resolver: it is given the address of the domain it is under ($2), which
// is the provider's edge. The edge answers 530 until it knows the tunnel; any other HTTP status is
// the service's answer, as the 401 of a share with a password.
const answerProbe =
  'ip=$(nslookup "$2" 2>/dev/null | awk \'/^Address: [0-9.]+$/ { print $2; exit }\'); ' +
  '[ -n "$ip" ] || exit 1; echo "$ip $1" >> /etc/hosts; ' +
  'end=$(( $(date +%s) + 60 )); while [ "$(date +%s)" -lt "$end" ]; do ' +
  'out=$(wget -q -T 2 -O /dev/null "$0" 2>&1) && exit 0; ' +
  'case "$out" in *" 530 "*) ;; *"server returned error"*) exit 0 ;; esac; sleep 1; done; exit 1';

/**
 * Share.AwaitAnswer: waits until a new quick tunnel answers a request for its URL, a minute at
 * most. The URL is given before Cloudflare serves it: for a while, up to most of a minute as
 * measured, the name is missing in DNS and the edge answers 530. A resolver asked that early
 * remembers the name as missing, so nothing here asks for it: a helper container requests the URL
 * at the address of the domain above it. A network that will not let it ask is no failure.
 *
 * @returns Whether the tunnel was seen to answer.
 */
export const ShareAwaitAnswer = operation({
  name: 'Share.AwaitAnswer',
  process,
});

async function process({
  docker,
  origin,
  now = Date.now,
}: ShareAwaitAnswerInput): Promise<boolean> {
  const { hostname } = new URL(origin);
  const domain = hostname.split('.').slice(1).join('.');

  const probed = await RunContainer.execute({
    docker,
    image: helperImage,
    command: ['sh', '-c', answerProbe, origin, hostname, domain],
    bestEffort: true,
    deadline: now() + answerDeadlineMs,
  });

  return probed !== null && processSucceeded(probed.outcome);
}
