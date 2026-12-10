import { assertEquals } from '@std/assert';
import { createDocker } from '@/docker/lib/client.ts';
import { WatchContainerCreates } from '@/docker/operations/watchContainerCreates.ts';
import type { ProcessRequest, ProcessRunner } from '@/infrastructure/process/request.ts';
import { outcome } from '../../../tests/helpers/fakeDocker.ts';

const labels = { 'dev.ace.operation': 'run-1', 'com.docker.compose.project': 'shop' };

function event(action: string, id: string, attributes: Record<string, string>): string {
  return `${JSON.stringify({ Action: action, Actor: { ID: id, Attributes: attributes } })}\n`;
}

// A daemon that answers the subscription with `head`, then sends `events`, and ends the stream
// when the watch is stopped.
function daemon(head: string, events: string[] = []) {
  const requests: ProcessRequest[] = [];

  const runner: ProcessRunner = {
    run(request) {
      const encoder = new TextEncoder();

      requests.push(request);
      request.onOutput?.(encoder.encode(head), 'stdout');
      events.forEach((sent) => request.onOutput?.(encoder.encode(sent), 'stdout'));

      // A refused subscription is cancelled while its answer is still being read.
      if (request.signal?.aborted) {
        return Promise.resolve(outcome({ cancelled: true }));
      }

      return new Promise((resolve) => {
        request.signal?.addEventListener('abort', () => resolve(outcome({ cancelled: true })));
      });
    },
  };

  return { docker: createDocker({ runner, signal: new AbortController().signal }), requests };
}

Deno.test(
  'Docker.WatchContainerCreates subscribes by name and labels, and sees its container come and go',
  async () => {
    const own = { name: 'shop-web-run-1-1', ...labels };

    const { docker, requests } = daemon('HTTP/1.0 200 OK\r\n\r\n', [
      event('create', 'standin', { ...own, 'dev.ace.standin': 'true' }),
      event('create', 'other', { ...own, 'dev.ace.operation': 'run-2' }),
      event('create', 'abc', own),
      event('destroy', 'abc', own),
    ]);

    const watch = await WatchContainerCreates.execute({
      docker,
      name: 'shop-web-run-1-1',
      labels,
      without: { 'dev.ace.standin': 'true' },
    });

    assertEquals(await watch.ready, true);
    await watch.created;
    assertEquals(watch.id, 'abc');
    assertEquals(watch.destroyed, true);
    assertEquals(watch.healthy, true);
    assertEquals(await watch.stop(), true);

    assertEquals(requests.length, 1);
    assertEquals(requests[0].argv, ['system', 'dial-stdio']);

    assertEquals(
      new TextDecoder().decode(requests[0].stdin as Uint8Array),
      `GET /events?filters=${encodeURIComponent(
        '{"type":["container"],"event":["create","destroy"],"container":["shop-web-run-1-1"],' +
          '"label":["dev.ace.operation=run-1","com.docker.compose.project=shop"]}',
      )} HTTP/1.0\r\nHost: docker\r\n\r\n`,
    );
  },
);

Deno.test('Docker.WatchContainerCreates is not ready when the daemon refuses', async () => {
  const { docker } = daemon('HTTP/1.0 500 Internal Server Error\r\n\r\n');

  const watch = await WatchContainerCreates.execute({ docker, name: 'shop-web-run-1-1', labels });

  assertEquals(await watch.ready, false);
  assertEquals(watch.healthy, false);
  assertEquals(watch.id, undefined);
  assertEquals(await watch.stop(), false);
});
