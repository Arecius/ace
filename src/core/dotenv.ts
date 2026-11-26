import { fail, type OperationResult, succeed } from '@/core/operation.ts';

// Ace's own pinned dotenv grammar. Values are always literal: no `$` expansion, no command
// substitution. Single quotes keep their content verbatim; double quotes understand only
// `\n`, `\"` and `\\`. An unquoted value ends at ` #`. A later duplicate key wins.
const assignment = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/;
const doubleEscapes: Record<string, string> = { n: '\n', '"': '"', '\\': '\\' };

export function parseDotenv(text: string): OperationResult<Record<string, string>> {
  const values: Record<string, string> = {};

  const lines = text
    .split('\n')
    .map((raw) => raw.replace(/\r$/, '').trim())
    .filter((line) => line !== '' && !line.startsWith('#'));

  for (const line of lines) {
    const match = assignment.exec(line);
    const value = match ? parseValue(match[2].trim()) : null;

    if (!match || value === null) {
      return fail('dotenv_malformed');
    }

    values[match[1]] = value;
  }

  return succeed(values);
}

function parseValue(text: string): string | null {
  if (text.startsWith("'")) {
    const end = text.indexOf("'", 1);

    return end === -1 || !isTrailer(text.slice(end + 1)) ? null : text.slice(1, end);
  }

  if (text.startsWith('"')) {
    return parseDoubleQuoted(text);
  }

  const comment = text.search(/\s#/);

  return (comment === -1 ? text : text.slice(0, comment)).trim();
}

function parseDoubleQuoted(text: string): string | null {
  let value = '';

  for (let index = 1; index < text.length; index += 1) {
    const character = text[index];

    if (character === '"') {
      return isTrailer(text.slice(index + 1)) ? value : null;
    }

    if (character === '\\' && text[index + 1] in doubleEscapes) {
      value += doubleEscapes[text[index + 1]];
      index += 1;
    } else {
      value += character;
    }
  }

  return null;
}

function isTrailer(text: string): boolean {
  const rest = text.trim();

  return rest === '' || rest.startsWith('#');
}
