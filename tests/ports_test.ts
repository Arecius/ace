import { assert, assertEquals } from '@std/assert';
import { probePort } from '@/workspaces/identity.ts';

Deno.test('TCP and UDP probes detect real listeners and release their own sockets', async () => {
  for (const protocol of ['tcp', 'udp'] as const) {
    const socket =
      protocol === 'tcp'
        ? Deno.listen({ hostname: '127.0.0.1', port: 0 })
        : Deno.listenDatagram({ hostname: '127.0.0.1', port: 0, transport: 'udp' });

    const address = socket.addr;
    assert('port' in address);
    const port = Number(address.port);

    try {
      assertEquals(await probePort(port, protocol), false);
    } finally {
      socket.close();
    }

    assertEquals(await probePort(port, protocol), true);
    assertEquals(await probePort(port, protocol), true);
  }
});
