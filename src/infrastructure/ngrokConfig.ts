import { join } from '@std/path';

// Where an installed ngrok keeps its configuration, newest place first.
export function ngrokConfigFiles(env: Record<string, string>): string[] {
  const home = env.HOME;

  if (!home) {
    return [];
  }

  return [
    ...(env.XDG_CONFIG_HOME ? [join(env.XDG_CONFIG_HOME, 'ngrok', 'ngrok.yml')] : []),
    join(home, 'Library', 'Application Support', 'ngrok', 'ngrok.yml'),
    join(home, '.config', 'ngrok', 'ngrok.yml'),
    join(home, '.ngrok2', 'ngrok.yml'),
  ];
}

// The text of each ngrok configuration file there is, in the order of `ngrokConfigFiles`, read
// only when the one before it was not enough.
export async function* ngrokConfigTexts(env: Record<string, string>): AsyncGenerator<string> {
  for (const file of ngrokConfigFiles(env)) {
    const text = await Deno.readTextFile(file).catch(missing);

    if (text !== null) {
      yield text;
    }
  }
}

// A file that is not there is no failure; any other refusal is.
function missing(error: unknown): null {
  if (!(error instanceof Deno.errors.NotFound)) {
    throw error;
  }

  return null;
}
