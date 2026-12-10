import { shellQuote } from '@/infrastructure/process/request.ts';

// A deploy's history is one lightweight tag on origin, `deploy/<env>/<start time>-<result>`,
// pointing at the commit that was deployed. The name holds everything but the commit.

export type DeployResult = 'succeeded' | 'failed' | 'timed_out' | 'cancelled';

export type DeployTag = { environment: string; startedAt: string; result: DeployResult };

const shape =
  /^deploy\/([a-z][a-z0-9-]{0,39})\/(\d{8}T\d{6}Z)-(succeeded|failed|timed_out|cancelled)$/;

// `20261031T050817Z`: a tag name holds no colon, and these sort by time.
function stamp(date: Date): string {
  return date.toISOString().replace(/[-:]|\.\d{3}/g, '');
}

export const deployTagPrefix = 'deploy/';

export const deployTagPattern = 'deploy/*';

// A push of a deploy tag or a read of them must not hold the command up for long, but an SSH agent
// may wait for the user to approve the key first.
export const deployTagTimeoutMs = 120000;

const pendingTagPrefix = 'refs/ace/pending/';

export const pendingDeployTagPrefix = `${pendingTagPrefix}${deployTagPrefix}`;

export function pendingTagRef(tag: string): string {
  return `${pendingTagPrefix}${tag}`;
}

export function pendingTagName(ref: string): string {
  return ref.slice(pendingTagPrefix.length);
}

export function tagPrefix(environment: string): string {
  return `${deployTagPrefix}${environment}/`;
}

export function isDeployTag(name: string): boolean {
  return name.startsWith(deployTagPrefix);
}

export function deployTagName(environment: string, started: Date, result: DeployResult): string {
  return `${tagPrefix(environment)}${stamp(started)}-${result}`;
}

// Null for anything Ace did not write, such as a tag made by hand or a date that does not exist.
export function parseDeployTag(name: string): DeployTag | null {
  const [, environment, written, result] = shape.exec(name) ?? [];

  if (!written) {
    return null;
  }

  const startedAt = written.replace(
    /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/,
    '$1-$2-$3T$4:$5:$6Z',
  );

  const date = new Date(startedAt);

  // The second check is for days such as 31 February, which roll over instead of failing.
  if (Number.isNaN(date.getTime()) || stamp(date) !== written) {
    return null;
  }

  return { environment, startedAt, result: result as DeployResult };
}

// How to push a deploy tag by hand, as a failed push and the pending list print it.
export function pushTagCommand(repository: string, commit: string, tag: string): string {
  return `git -C ${shellQuote(repository)} push origin ${commit}:refs/tags/${tag}`;
}
