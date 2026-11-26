type Value = string | number | boolean | null;

// A line of progress: its identifier and the named parameters that say what it is about. Only the
// command line turns it into words (`src/cli/notices.ts`).
export type Notice = {
  id: string;
  [parameter: string]: Value | Value[];
};

// What a domain calls to say how it is going.
export type NoticeSink = (notice: Notice) => void;
