import { failWithDetails, operation, reject, Rejection } from '@/core/operation.ts';
import { type ProcessRunner, processSucceeded } from '@/infrastructure/process/request.ts';
import { type Opener, resolveOpener } from '@/stacks/operations/open.ts';

type OpenBrowserInput = {
  runner: ProcessRunner;
  signal: AbortSignal;
  url: string;
  // The folder the opener runs in.
  cwd: string;
  opener?: Opener | null;
};

const openerTimeoutMs = 10000;

/**
 * Stacks.OpenBrowser: opens the URL in the browser of this machine, through the platform's opener
 * (`open` on macOS, `xdg-open` on Linux). The URL is the opener's only argument; no shell is
 * involved. A refusal to start the opener keeps the runner's own identifier.
 *
 * @returns Nothing; the opener exited cleanly.
 * @error `unsupported_platform`: this platform has no opener.
 * @error `operation_cancelled`: the opener was cancelled.
 * @error `operation_timeout`: the opener did not exit within ten seconds.
 * @error `opener_failed`: the opener exited with an error; its output is in the details.
 */
export const OpenBrowser = operation({
  name: 'Stacks.OpenBrowser',
  validate,
  process,
});

function validate({ opener = resolveOpener() }: OpenBrowserInput): Opener {
  return opener ?? reject('unsupported_platform');
}

async function process(input: OpenBrowserInput, opener: Opener): Promise<void> {
  const { runner, signal, url, cwd } = input;

  const opened = await runner.run({
    executable: opener.executable,
    argv: [url],
    cwd,
    env: opener.env,
    stdin: 'closed',
    output: 'capture',
    timeoutMs: openerTimeoutMs,
    signal,
  });

  if (opened.cancelled) {
    reject('operation_cancelled');
  }

  if (opened.timedOut) {
    reject('operation_timeout');
  }

  if (!processSucceeded(opened)) {
    const { errors, details } = failWithDetails('opener_failed', opened, 'browser opener');

    throw new Rejection(errors, { details });
  }
}
