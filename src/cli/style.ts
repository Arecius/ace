// Colour carries meaning only: green for what is up or done, yellow for what is on its way or
// needs a look, red for what failed, dim for detail (paths, ids, keys), bold for headings and
// names. Off when the output is not a terminal or NO_COLOR is set.

export type Style = {
  enabled: boolean;
  bold: (text: string) => string;
  dim: (text: string) => string;
  good: (text: string) => string;
  pending: (text: string) => string;
  bad: (text: string) => string;
  // Something to type: a command or URL.
  action: (text: string) => string;
  // Tells services apart in log prefixes; the same name always gets the same colour.
  service: (name: string) => string;
};

const paint =
  (enabled: boolean, open: string, close: string) =>
  (text: string): string =>
    enabled && text ? `\x1b[${open}m${text}\x1b[${close}m` : text;

// Cyan, magenta, blue, green and yellow with their bright forms; red is kept for failures.
const servicePalette = ['36', '35', '34', '32', '33', '96', '95', '94', '92', '93'];

export function createStyle(enabled: boolean): Style {
  return {
    enabled,
    bold: paint(enabled, '1', '22'),
    dim: paint(enabled, '2', '22'),
    good: paint(enabled, '32', '39'),
    pending: paint(enabled, '33', '39'),
    bad: paint(enabled, '31', '39'),
    action: paint(enabled, '36', '39'),
    service: (name) => {
      let hash = 0;

      for (const character of name) {
        hash = (hash * 31 + character.charCodeAt(0)) % 2147483647;
      }

      return paint(enabled, servicePalette[hash % servicePalette.length], '39')(name);
    },
  };
}

export const plainStyle = createStyle(false);

const escapeSequence = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g');

// Width as the terminal shows it: escape sequences take no columns.
export function visibleLength(text: string): number {
  return text.replace(escapeSequence, '').length;
}

export function colorWanted(isTerminal: boolean, environment: (key: string) => string | undefined) {
  return isTerminal && !environment('NO_COLOR');
}
