// How long output may stay open after a group's leader exits: long enough for the last lines of a
// finished program, and past the SIGKILL that follows the SIGTERM of an interrupted one.
export const drainMs = 2000;

export const interruptedDrainMs = 6000;

// Deno.kill needs an unrestricted --allow-run, so the group is signalled by the shell's own kill.
export async function signalGroup(leader: number, name: 'TERM' | 'KILL'): Promise<void> {
  await new Deno.Command('/bin/sh', {
    args: ['-c', 'kill -s "$1" -- "-$0" 2>/dev/null', String(leader), name],
    clearEnv: true,
    stdin: 'null',
    stdout: 'null',
    stderr: 'null',
  }).output();
}

// Asks a group to end, then forces whatever is left of it after five seconds.
export const endingGroup = (group: string) =>
  [
    `kill -s TERM -- "-${group}" 2>/dev/null`,
    `kill -s CONT -- "-${group}" 2>/dev/null`,
    'tries=0',
    `while [ "$tries" -lt 50 ] && kill -s 0 -- "-${group}" 2>/dev/null; do`,
    '  PATH=/usr/bin:/bin sleep 0.1',
    '  tries=$((tries + 1))',
    'done',
    `kill -s KILL -- "-${group}" 2>/dev/null`,
  ].join('\n');

export async function endGroupOf(leader: number): Promise<void> {
  await new Deno.Command('/bin/sh', {
    args: ['-c', endingGroup('$0'), String(leader)],
    clearEnv: true,
    env: { PATH: '/usr/bin:/bin' },
    stdin: 'null',
    stdout: 'null',
    stderr: 'null',
  }).output();
}
