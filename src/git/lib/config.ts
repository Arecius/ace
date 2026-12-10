// The text of a repository's own configuration file (gitrepository-layout), read as Git reads it.
// `include` directives are not followed.
const escapes: Record<string, string> = { n: '\n', t: '\t', b: '\b' };

// The last value of `section.key` in the text of a configuration file, as Git takes it; names match
// whatever their case, and a section with a subsection is another one.
export function configValue(text: string, section: string, key: string): string | null {
  let inside = false;
  let found: string | null = null;

  for (const line of text.split('\n')) {
    const header = /^\s*\[\s*([^\]\s"]+)\s*("(?:[^"\\]|\\.)*")?\s*\](.*)$/.exec(line);

    if (header) {
      inside = !header[2] && header[1].toLowerCase() === section.toLowerCase();
    }

    const entry = /^\s*([A-Za-z][A-Za-z0-9-]*)\s*=(.*)$/.exec(header ? header[3] : line);

    if (inside && entry && entry[1].toLowerCase() === key.toLowerCase()) {
      found = valueOf(entry[2]) || null;
    }
  }

  return found;
}

// A value without its quotes, escapes, comment and the blanks around it.
function valueOf(text: string): string {
  let value = '';
  // How much of `value` stays: blanks at the end stay only inside quotes.
  let kept = 0;
  let quoted = false;

  let escaped = false;

  for (const character of text) {
    if (escaped) {
      value += escapes[character] ?? character;
      kept = value.length;
      escaped = false;
    } else if (character === '\\') {
      escaped = true;
    } else if (character === '"') {
      quoted = !quoted;
    } else if (!quoted && (character === '#' || character === ';')) {
      break;
    } else if (value || quoted || !/\s/.test(character)) {
      value += character;
      kept = quoted || !/\s/.test(character) ? value.length : kept;
    }
  }

  return value.slice(0, kept);
}
