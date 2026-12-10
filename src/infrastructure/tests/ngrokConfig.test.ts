import { assertEquals } from '@std/assert';
import { join } from '@std/path';
import { ngrokConfigFiles, ngrokConfigTexts } from '@/infrastructure/ngrokConfig.ts';

Deno.test(
  'ngrok configuration is looked for in four places, newest first, and nowhere without a home',
  () => {
    assertEquals(ngrokConfigFiles({ HOME: '/home/u', XDG_CONFIG_HOME: '/xdg' }), [
      '/xdg/ngrok/ngrok.yml',
      '/home/u/Library/Application Support/ngrok/ngrok.yml',
      '/home/u/.config/ngrok/ngrok.yml',
      '/home/u/.ngrok2/ngrok.yml',
    ]);

    assertEquals(ngrokConfigFiles({ HOME: '/home/u' }).length, 3);
    assertEquals(ngrokConfigFiles({ XDG_CONFIG_HOME: '/xdg' }), []);
  },
);

Deno.test('the ngrok configuration texts are those of the files there are, in order', async () => {
  const home = await Deno.realPath(await Deno.makeTempDir({ prefix: 'ngrok-' }));

  try {
    await Deno.mkdir(join(home, '.config', 'ngrok'), { recursive: true });
    await Deno.mkdir(join(home, '.ngrok2'), { recursive: true });
    await Deno.writeTextFile(join(home, '.config', 'ngrok', 'ngrok.yml'), 'newer');
    await Deno.writeTextFile(join(home, '.ngrok2', 'ngrok.yml'), 'older');

    const texts = await Array.fromAsync(ngrokConfigTexts({ HOME: home }));

    assertEquals(texts, ['newer', 'older']);
  } finally {
    await Deno.remove(home, { recursive: true });
  }
});
