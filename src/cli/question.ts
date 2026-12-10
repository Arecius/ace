import { fail, type OperationResult, succeed } from '@/core/operation.ts';
import { attempt } from '@/cli/attempt.ts';
import type { ProcessRunner } from '@/infrastructure/process/request.ts';
import type { Arguments } from './arguments.ts';

// The answer to a yes/no question, or null when there is nobody to ask: no terminal, or --json.
export type Question = (question: string) => Promise<OperationResult<boolean | null>>;

// The shell reads a byte at a time up to the end of the line, so the script's stdin keeps the rest,
// and Ctrl-C ends the read as it does anything else in the foreground.
const readLine = 'IFS= read -r answer && printf %s "$answer"';

type QuestionOptions = {
  input: Arguments;
  inputIsTerminal: () => boolean;
  ask: (question: string) => void;
  // Keeps the working line off the terminal until the answer is read.
  hold?: () => () => void;
  runner: ProcessRunner;
  signal: AbortSignal;
};

// The one way Ace asks before it does something that cannot be undone: the question goes to the
// stream the command was given, and the answer is a line of the terminal.
export function createQuestion(options: QuestionOptions): Question {
  const { input, inputIsTerminal, ask, hold = () => () => {}, runner, signal } = options;

  return async (question) => {
    if (input.json || !inputIsTerminal()) {
      return succeed(null);
    }

    // Held before the question is written and until the answer is read, so the working line
    // neither shares a line with the question nor redraws over the typed answer.
    const release = hold();

    const read = await attempt(null, async () => {
      ask(question);

      return runner.run({
        executable: '/bin/sh',
        argv: ['-c', readLine],
        cwd: '/',
        env: { PATH: '/usr/bin:/bin' },
        stdin: 'inherit',
        output: 'capture',
        timeoutMs: null,
        signal,
      });
    }).finally(release);

    if (!read.success) {
      return read;
    }

    // Ctrl-C reaches this shell too, and it can end before Ace has seen the signal itself.
    if (read.data.cancelled || read.data.signal || read.data.exitCode === 130) {
      return fail('operation_cancelled');
    }

    const answer = read.data.stdout.trim().toLowerCase();

    return succeed(answer === 'y' || answer === 'yes');
  };
}
