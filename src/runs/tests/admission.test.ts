import { assertEquals } from '@std/assert';
import { admissionLock } from '@/runs/lib/admission.ts';

Deno.test('the admission lock of a project is named for the hash of its name', async () => {
  assertEquals(
    await admissionLock('/pool', 'shop-main'),
    `/pool/w-${await sha256('shop-main')}.lock`,
  );

  assertEquals(
    await admissionLock('/pool', ''),
    '/pool/w-e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855.lock',
  );
});

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));

  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}
