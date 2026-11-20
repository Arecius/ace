import type { Style } from './style.ts';

// One line on a terminal that says what Ace is doing while nothing else is printed, so a command
// that takes seconds does not look frozen. It is drawn only after a quiet moment, removed before
// anything else is written, and never drawn while a program holds the terminal.

const labels: Record<string, string> = {
  'Workspaces.Derive': 'Reading the project',
  'Workspaces.Ensure': 'Creating the workspace',
  'Workspaces.Create': 'Creating the workspace',
  'Workspaces.List': 'Reading the workspaces',
  'Workspaces.Remove': 'Removing the workspace',
  'Workspaces.Prune': 'Looking for leftovers',
  'Projects.Setup': 'Setting up the project',
  'Volumes.Seed': 'Seeding volumes',
  'Volumes.Import': 'Importing volumes',
  'Volumes.Copy': 'Copying volumes',
  'Stacks.UpCheck': 'Checking the stack',
  'Stacks.Up': 'Starting the stack',
  'Stacks.Start': 'Starting the stack',
  'Stacks.Down': 'Taking the stack down',
  'Stacks.Stop': 'Stopping the stack',
  'Stacks.Restart': 'Restarting the stack',
  'Stacks.Status': 'Reading the stack',
  'Stacks.Logs': 'Reading the logs',
  'Stacks.Open': 'Finding the address',
  'Tasks.Run': 'Running the task',
  'Tasks.Exec': 'Running the command',
  'Tasks.List': 'Reading the tasks',
  'Slots.List': 'Reading the machine slots',
  'Deploys.Run': 'Deploying',
  'Deploys.List': 'Reading the deploys',
  'Deploys.Status': 'Reading the deploys',
  'Ops.Run': 'Running the script',
  'Diagnostics.Doctor': 'Checking the machine',
};

const frames = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
const eraseLine = '\r\x1b[2K';

export type Working = {
  // An operation started: its plain name becomes what the line says.
  step: (operation: string) => void;
  // Other text is about to be written: the line goes first.
  wrote: (text: string) => void;
  // A program holds the terminal until the returned function is called.
  hold: () => () => void;
  // Draws the line when it is due; called on a timer.
  tick: () => void;
  // Removes the line for good.
  stop: () => void;
};

export const idleWorking: Working = {
  step: () => {},
  wrote: () => {},
  hold: () => () => {},
  tick: () => {},
  stop: () => {},
};

type WorkingOptions = {
  write: (text: string) => void;
  now: () => number;
  // How long nothing must have been written before the line shows.
  afterMs: number;
  style: Style;
};

export function createWorking({ write, now, afterMs, style }: WorkingOptions): Working {
  const startedAt = now();
  let quietSince = startedAt;
  let label = 'Working';
  let shown = false;
  let stopped = false;
  let atLineStart = true;
  let holds = 0;
  let frame = 0;

  const erase = () => {
    if (shown) {
      write(eraseLine);
      shown = false;
    }
  };

  return {
    step(operation) {
      label = labels[operation] ?? label;
    },

    wrote(text) {
      erase();
      quietSince = now();

      if (text) {
        atLineStart = text.endsWith('\n');
      }
    },

    hold() {
      erase();
      holds += 1;

      return () => {
        holds -= 1;
        quietSince = now();
        // What the program left on the terminal is unknown; it ends its lines in practice.
        atLineStart = true;
      };
    },

    tick() {
      if (stopped || holds > 0 || !atLineStart || now() - quietSince < afterMs) {
        return;
      }

      const seconds = Math.floor((now() - startedAt) / 1000);

      write(
        `${eraseLine}${style.pending(frames[frame % frames.length])} ${label}… ${style.dim(`${seconds}s`)}`,
      );

      frame += 1;
      shown = true;
    },

    stop() {
      erase();
      stopped = true;
    },
  };
}
