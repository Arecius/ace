import type { Style } from './style.ts';

// One line on a terminal that says what Ace is doing while nothing else is printed, so a command
// that takes seconds does not look frozen. It is drawn only after a quiet moment, removed before
// anything else is written, and never drawn while a program holds the terminal.

const labels: Record<string, string> = {
  'Stacks.Derive': 'Reading the project',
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
  'Share.Start': 'Opening the tunnel',
  'Share.AwaitAnswer': 'Waiting for Cloudflare to serve the address',
  'Share.Stop': 'Closing the tunnel',
  'Debug.Fetch': 'Reading the debuggers',
  'Debug.Attach': 'Attaching to the service',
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

// What the line knows between one call and the next.
type WorkingState = {
  startedAt: number;
  quietSince: number;
  label: string;
  shown: boolean;
  stopped: boolean;
  atLineStart: boolean;
  holds: number;
  frame: number;
};

function erase(state: WorkingState, write: (text: string) => void): void {
  if (state.shown) {
    write(eraseLine);
    Object.assign(state, { shown: false });
  }
}

// A program gave the terminal back: what it left there is unknown; it ends its lines in practice.
function release(state: WorkingState, now: () => number): void {
  Object.assign(state, { holds: state.holds - 1, quietSince: now(), atLineStart: true });
}

function draw(state: WorkingState, options: WorkingOptions): void {
  const { write, now, afterMs, style } = options;

  if (
    state.stopped ||
    state.holds > 0 ||
    !state.atLineStart ||
    now() - state.quietSince < afterMs
  ) {
    return;
  }

  const seconds = Math.floor((now() - state.startedAt) / 1000);
  const spinner = style.pending(frames[state.frame % frames.length]);

  write(`${eraseLine}${spinner} ${state.label}… ${style.dim(`${seconds}s`)}`);

  Object.assign(state, { frame: state.frame + 1, shown: true });
}

export function createWorking(options: WorkingOptions): Working {
  const { write, now } = options;
  const startedAt = now();

  const state: WorkingState = {
    startedAt,
    quietSince: startedAt,
    label: 'Working',
    shown: false,
    stopped: false,
    atLineStart: true,
    holds: 0,
    frame: 0,
  };

  return {
    step(operation) {
      state.label = labels[operation] ?? state.label;
    },

    wrote(text) {
      erase(state, write);
      state.quietSince = now();

      if (text) {
        state.atLineStart = text.endsWith('\n');
      }
    },

    hold() {
      erase(state, write);
      state.holds += 1;

      return () => release(state, now);
    },

    tick() {
      draw(state, options);
    },

    stop() {
      erase(state, write);
      state.stopped = true;
    },
  };
}
