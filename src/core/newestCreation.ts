/**
 * The newest creation time among an unowned stack's volumes and networks, as an ISO date, or null
 * when no object gave a readable time. Docker gives them a creation time and no last-use time, so
 * this is all that can honestly be said about how long a stack has sat there.
 */
export function newestCreation(created: (string | null | undefined)[]): string | null {
  const times = created.flatMap(readableTime);

  return times.length ? new Date(Math.max(...times)).toISOString() : null;
}

// A creation time as milliseconds, or nothing when there is none or it cannot be read.
function readableTime(text: string | null | undefined): number[] {
  const time = text ? Date.parse(text) : Number.NaN;

  return Number.isNaN(time) ? [] : [time];
}
