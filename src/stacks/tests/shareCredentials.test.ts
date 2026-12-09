import { assertEquals } from '@std/assert';
import { newSharePassword, shareAuth } from '@/stacks/lib/shareConfig.ts';
import { ngrokToken } from '@/stacks/queries/ngrokToken.ts';

const fixed = () => 'chosen-by-nobody';

Deno.test('a share has credentials only when they are asked for', () => {
  assertEquals(shareAuth(false, 'me:secret', fixed), undefined);
  assertEquals(shareAuth(false, undefined, fixed), undefined);
});

Deno.test(
  'asked credentials are the machine ones, else the default user with a made password',
  () => {
    assertEquals(shareAuth(true, 'me:secret', fixed), { user: 'me', password: 'secret' });
    assertEquals(shareAuth(true, undefined, fixed), { user: 'ace', password: 'chosen-by-nobody' });
    assertEquals(shareAuth(true, '', fixed), { user: 'ace', password: 'chosen-by-nobody' });
  },
);

Deno.test(
  'machine credentials that are no user:password stay as the user, for the operation to refuse',
  () => {
    assertEquals(shareAuth(true, 'only-a-name', fixed), { user: 'only-a-name', password: '' });
  },
);

Deno.test(
  'a made share password has twenty letters and digits that are not mistaken for others',
  () => {
    const password = newSharePassword();

    assertEquals(password.length, 20);
    assertEquals(/^[a-km-zA-HJ-NP-Z2-9]{20}$/.test(password), true);
  },
);

async function* texts(...given: string[]): AsyncGenerator<string> {
  for (const text of given) {
    yield text;
  }
}

Deno.test(
  'the ngrok token is the variable ngrok reads, before any configuration file',
  async () => {
    const token = await ngrokToken({ NGROK_AUTHTOKEN: 'from-variable' }, () =>
      texts('authtoken: from-file\n'),
    );

    assertEquals(token, 'from-variable');
  },
);

Deno.test(
  'without the variable the ngrok token is the first configuration file that has one',
  async () => {
    const token = await ngrokToken({}, () =>
      texts('version: "3"\nagent:\n    region: us\n', 'authtoken: second\n', 'authtoken: third\n'),
    );

    assertEquals(token, 'second');
    assertEquals(await ngrokToken({}, () => texts('version: "2"\n')), undefined);
  },
);
