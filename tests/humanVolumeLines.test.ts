import { assertEquals } from '@std/assert';
import { succeed } from '@/core/operation.ts';
import { renderHuman } from '@/cli/human.ts';
import type { Envelope } from '@/cli/output.ts';

// The lines a person reads for volumes, rendered from an envelope as `ace` prints them without --json.

const envelope = (operation: string, data: unknown): Envelope => ({
  schemaVersion: 2,
  invocationId: 'i',
  projectId: 'shop',
  workspace: 'default',
  operation,
  result: succeed(data),
  report: {},
});

const volume = (overrides: Record<string, unknown>) => ({
  key: 'pgdata',
  target: 'ace-shop-default-1234abcd_pgdata',
  source: 'shop_pgdata',
  image: 'postgres:16',
  usedKb: 2048,
  imported: false,
  problem: null,
  ...overrides,
});

const importOutput = (overrides: Record<string, unknown>) => ({
  volumes: [],
  unmatched: [],
  freeKb: 100_000,
  neededKb: 2048,
  problems: [],
  applied: true,
  copied: [],
  skipped: [],
  removed: [],
  notRemoved: [],
  keptSources: [],
  ...overrides,
});

Deno.test(
  'the import plan says a volume without an old counterpart in words, not by identifier',
  () => {
    const output = renderHuman(
      envelope(
        'Volumes.Import',
        importOutput({
          applied: false,
          volumes: [
            volume({}),
            volume({
              key: 'redisdata',
              target: 'ace-shop-default-1234abcd_redisdata',
              source: null,
              usedKb: null,
              problem: { id: 'volume_source_missing' },
            }),
          ],
          problems: [{ id: 'volume_source_missing' }],
        }),
      ),
    );

    assertEquals(
      output,
      [
        'Volume import plan (nothing copied)',
        '  shop_pgdata  ->  ace-shop-default-1234abcd_pgdata     2 MB  would copy',
        '  (no source)  ->  ace-shop-default-1234abcd_redisdata        no old volume matches this one',
        'Needs 2 MB, free 98 MB.',
        'Refused: no old volume matches this one',
        '',
      ].join('\n'),
    );
  },
);

Deno.test('the import plan words every problem a volume can have', () => {
  const problems = [
    'volume_copy_image_missing',
    'volume_in_use',
    'volume_not_empty',
    'disk_space_insufficient',
  ];

  const output = renderHuman(
    envelope(
      'Volumes.Import',
      importOutput({
        applied: false,
        volumes: problems.map((id, index) =>
          volume({ key: `v${index}`, target: `t${index}`, source: `s${index}`, problem: { id } }),
        ),
      }),
    ),
  );

  assertEquals(output.includes('volume_'), false, output);
  assertEquals(output.includes('disk_space_insufficient'), false, output);
});

Deno.test('the import report says which old volumes were kept or not deleted', () => {
  const output = renderHuman(
    envelope(
      'Volumes.Import',
      importOutput({
        volumes: [
          volume({ source: 'shop_pgdata', imported: true }),
          volume({
            key: 'redisdata',
            target: 'ace-shop-default-1234abcd_redisdata',
            source: 'shop_redisdata',
          }),
          volume({
            key: 'cache',
            target: 'ace-shop-default-1234abcd_cache',
            source: 'shop_cache',
          }),
        ],
        copied: ['ace-shop-default-1234abcd_redisdata', 'ace-shop-default-1234abcd_cache'],
        removed: ['shop_cache'],
        notRemoved: ['shop_redisdata'],
        keptSources: ['shop_pgdata'],
      }),
    ),
  );

  assertEquals(
    output,
    [
      'Volumes imported',
      '  shop_pgdata     ->  ace-shop-default-1234abcd_pgdata     2 MB  already copied, old volume kept (not checked by this run)',
      '  shop_redisdata  ->  ace-shop-default-1234abcd_redisdata  2 MB  copied, old volume not deleted',
      '  shop_cache      ->  ace-shop-default-1234abcd_cache      2 MB  moved',
      '',
    ].join('\n'),
  );
});

Deno.test('down, workspace remove and prune name the volumes Docker would not delete', () => {
  const line = 'Volumes not removed: shop_a, shop_b';
  const notRemoved = ['shop_a', 'shop_b'];

  assertEquals(
    renderHuman(
      envelope('Stacks.Down', {
        preservedVolumes: [],
        missingVolumes: [],
        deletedVolumes: ['shop_c'],
        volumesNotRemoved: notRemoved,
      }),
    ),
    ['shop · default is down', 'Deleted volumes: shop_c', line, ''].join('\n'),
  );

  assertEquals(
    renderHuman(
      envelope('Workspaces.Remove', {
        name: 'feature',
        branchesLeft: [],
        volumes: ['shop_c'],
        volumesNotRemoved: notRemoved,
      }),
    ),
    ['Removed workspace feature.', 'Deleted volumes: shop_c', line, ''].join('\n'),
  );

  assertEquals(
    renderHuman(
      envelope('Workspaces.Prune', {
        stacks: [
          {
            composeProject: 'ace-shop-gone-12345678',
            containers: [],
            networks: [],
            volumes: ['shop_c'],
            images: [],
          },
        ],
        volumesNotRemoved: notRemoved,
      }),
    ),
    ['Removed ace-shop-gone-12345678: volumes shop_c', line, ''].join('\n'),
  );

  // Nothing refused, nothing said.
  assertEquals(
    renderHuman(
      envelope('Stacks.Down', { preservedVolumes: [], missingVolumes: [], deletedVolumes: [] }),
    ),
    'shop · default is down\n',
  );
});
