import { join } from '@std/path';

// A machine setting in hours, from its text: null when it disables the maintenance (0), `invalid`
// when it is not a number at least zero, which is said once and never fails a build.
export function maintenanceHours(value: string): number | null | 'invalid' {
  const hours = Number(value);

  if (!/^\d+(?:\.\d+)?$/.test(value) || !Number.isFinite(hours) || hours < 0) {
    return 'invalid';
  }

  return hours === 0 ? null : hours;
}

// The files of one kind of maintenance in the machine's pool folder: the stamp whose time says
// when it last started, and the lock that lets one Ace process at a time read and stamp it.
export function maintenanceFiles(dir: string, name: string): { stamp: string; lock: string } {
  return { stamp: join(dir, `${name}.stamp`), lock: join(dir, `${name}.lock`) };
}

// Maintenance runs at most once per quarter of its setting, across every Ace process of the user.
// Attempts are stamped, failures included, so an unavailable daemon cannot cause a prune storm.
export function maintenanceIntervalMs(hours: number): number {
  return (hours * 3600000) / 4;
}
