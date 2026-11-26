import { assertEquals, assertExists } from '@std/assert';
import { dirname, fromFileUrl, join } from '@std/path';
import { parse } from '@std/yaml';

const root = join(dirname(dirname(fromFileUrl(import.meta.url))), 'fixtures');

// Known digests resolved from the host environment (arm64 Darwin).
// Keys are image names only (no tags), matching what resolveTag returns for pinned refs.
const KNOWN_DIGESTS: Record<string, string> = {
  postgres: 'sha256:ef257d85f76e48da1c64832459b59fcaba1a4dac97bf5d7450c77753542eee94',
  nginx: 'sha256:a8b39bd9cf0f83869a2162827a0caf6137ddf759d50a171451b335cecc87d236',
  busybox: 'sha256:bdf57e528e45e4433820e045b29b4597825a1c9e38353532d90a01445013f82e',
};

/** Extract every `image:` value from a compose YAML string. */
function extractImages(yamlText: string): string[] {
  const parsed = parse(yamlText) as { services?: Record<string, { image?: string }> };
  const images: string[] = [];

  for (const service of Object.values(parsed.services ?? {})) {
    if (service.image) {
      images.push(service.image);
    }
  }

  return images;
}

/** Check whether an image reference is pinned by digest (contains `@sha256:`). */
function isPinned(image: string): boolean {
  return image.includes('@sha256:');
}

/** Resolve the tag from a pinned reference like `postgres@sha256:abc`.
 *  Returns the full string if no digest is present (mutable tag). */
function resolveTag(image: string): string {
  const atIndex = image.indexOf('@');

  if (atIndex < 0) {
    return image;
  }

  return image.slice(0, atIndex);
}

/** Resolve the digest from a pinned reference. Returns empty string if unpinned. */
function resolveDigest(image: string): string {
  const atIndex = image.indexOf('@');

  if (atIndex < 0) {
    return '';
  }

  return image.slice(atIndex + 1);
}

// ── fixture discovery ────────────────────────────────────────────────

/** Recursively find every compose.yaml under the fixtures root. */
async function discoverComposeFiles(): Promise<string[]> {
  const results: string[] = [];

  async function scan(dir: string): Promise<void> {
    for await (const entry of Deno.readDir(dir)) {
      const fullPath = join(dir, entry.name);

      if (entry.isDirectory) {
        await scan(fullPath);
      } else if (entry.isFile && entry.name === 'compose.yaml') {
        results.push(fullPath);
      }
    }
  }

  await scan(root);

  return results.sort();
}

// ── tests ────────────────────────────────────────────────────────────

Deno.test('pin-validation: every fixture compose.yaml image is pinned by digest', async () => {
  const files = await discoverComposeFiles();

  assertEquals(files.length > 0, true, 'expected at least one compose.yaml in fixtures');

  const unpinned: { file: string; service: string; image: string }[] = [];
  /* eslint-disable-next-line no-template-curly-in-string */
  const ns = '${ACE_NAMESPACE}';

  for (const filePath of files) {
    const text = Deno.readTextFileSync(filePath);
    const images = extractImages(text).filter((img) => !img.includes(ns));

    for (const image of images) {
      if (!isPinned(image)) {
        const fixtureName = filePath.split('fixtures/')[1]?.split('/compose.yaml')[0] ?? 'unknown';
        unpinned.push({ file: fixtureName, service: image, image });
      }
    }
  }

  assertEquals(
    unpinned.length,
    0,
    `Unpinned images found: ${unpinned.map((u) => `${u.file}/${u.service}`).join(', ')}`,
  );
});

Deno.test('pin-validation: every pinned digest matches the known authoritative value', async () => {
  const files = await discoverComposeFiles();

  for (const filePath of files) {
    const text = Deno.readTextFileSync(filePath);
    /* eslint-disable-next-line no-template-curly-in-string */
    const ns = '${ACE_NAMESPACE}';
    const images = extractImages(text).filter((img) => !img.includes(ns));

    for (const image of images) {
      assertExists(image, `image must exist in ${filePath}`);
      assertEquals(isPinned(image), true, `${image} is not pinned by digest in ${filePath}`);

      const tag = resolveTag(image);
      const digest = resolveDigest(image);

      assertExists(
        KNOWN_DIGESTS[tag],
        `image ${tag} has no known digest — did you forget to add it?`,
      );

      assertEquals(
        digest,
        KNOWN_DIGESTS[tag],
        `digest mismatch for ${tag} in ${filePath}: got ${digest}, expected ${KNOWN_DIGESTS[tag]}`,
      );
    }
  }
});

Deno.test('pin-validation: mutable tags are rejected when substituted', () => {
  // Simulate what happens if someone reverts a pin back to a mutable tag.
  const mutableRef = 'nginx:1.28-alpine';

  assertEquals(isPinned(mutableRef), false, 'mutable tag should not be pinned');
  assertEquals(resolveTag(mutableRef), mutableRef);
  assertEquals(resolveDigest(mutableRef), '');

  const pinnedRef = 'nginx@sha256:a8b39bd9cf0f83869a2162827a0caf6137ddf759d50a171451b335cecc87d236';

  assertEquals(isPinned(pinnedRef), true, 'pinned ref should be recognized');
  // For pinned refs, resolveTag returns just the image name (no tag in @sha256 format).
  assertEquals(resolveTag(pinnedRef), 'nginx');
  assertEquals(
    resolveDigest(pinnedRef),
    'sha256:a8b39bd9cf0f83869a2162827a0caf6137ddf759d50a171451b335cecc87d236',
  );
});

Deno.test('pin-validation: image-only fixture parses and resolves pinned digest correctly', () => {
  const composePath = join(root, 'image-only', 'compose.yaml');

  const text = Deno.readTextFileSync(composePath);

  const parsed = parse(text) as {
    services: Record<string, { image?: string; command?: string[] }>;
    volumes?: Record<string, unknown>;
  };

  assertEquals(Object.keys(parsed.services), ['web', 'store']);
  assertEquals(Object.keys(parsed.volumes ?? {}), ['records']);

  // Verify web service uses pinned nginx digest.
  const webImage = parsed.services.web.image;

  assertExists(webImage, 'web service must have an image');
  assertEquals(isPinned(webImage), true, `web image ${webImage} must be pinned`);
  // For pinned refs, resolveTag returns just the image name.
  assertEquals(resolveTag(webImage), 'nginx');
  assertEquals(resolveDigest(webImage), KNOWN_DIGESTS.nginx);

  // Verify store service uses pinned busybox digest.
  const storeImage = parsed.services.store.image;

  assertExists(storeImage, 'store service must have an image');
  assertEquals(isPinned(storeImage), true, `store image ${storeImage} must be pinned`);
  assertEquals(resolveTag(storeImage), 'busybox');
  assertEquals(resolveDigest(storeImage), KNOWN_DIGESTS.busybox);

  // Verify the store service still has its original command (generic behavior preserved).
  assertEquals(parsed.services.store.command, ['sh', '-c', 'while :; do sleep 3600; done']);
});

Deno.test('pin-validation: deno-drizzle fixture pins postgres with correct digest', () => {
  const composePath = join(root, 'deno-drizzle', 'compose.yaml');

  const text = Deno.readTextFileSync(composePath);

  const parsed = parse(text) as {
    services: Record<string, { image?: string }>;
    volumes?: Record<string, unknown>;
  };

  const dbImage = parsed.services.db.image;
  const testDbImage = parsed.services['test-db'].image;

  assertExists(dbImage, 'db service must have an image');
  assertEquals(isPinned(dbImage), true);

  // For pinned refs, resolveTag returns just the image name.
  assertEquals(resolveTag(dbImage), 'postgres');
  assertEquals(resolveDigest(dbImage), KNOWN_DIGESTS.postgres);

  assertEquals(dbImage, testDbImage, 'db and test-db must use the same pinned postgres image');
});
