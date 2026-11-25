type Protocol = 'tcp' | 'udp';

// The addresses the default probe binds, bound here the same way and independently of it.
const hosts = ['127.0.0.1', '0.0.0.0', '::'];

// Whether this process can bind the port on every address the probe checks, right now. A host
// without IPv6 skips `::`, as the probe does.
export function bindsEverywhere(port: number, protocols: Protocol[]): boolean {
  for (const protocol of protocols) {
    for (const hostname of hosts) {
      try {
        const socket =
          protocol === 'tcp'
            ? Deno.listen({ hostname, port })
            : Deno.listenDatagram({ hostname, port, transport: 'udp' });

        socket.close();
      } catch (error) {
        if (error instanceof Deno.errors.AddrInUse) {
          return false;
        }

        if (hostname !== '::') {
          throw error;
        }
      }
    }
  }

  return true;
}

// A port no program on this machine holds for these protocols on any address the probe checks.
// A port the system hands out for 127.0.0.1 is free there only: another program can hold it on
// `::` or another interface (a browser's QUIC socket, a sync daemon), and the probe rightly calls
// such a port taken. So the port is tried on every address and replaced until one is free.
export function portFreeEverywhere(protocols: Protocol[]): number {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const socket = Deno.listen({ hostname: '127.0.0.1', port: 0 });
    const { port } = socket.addr as Deno.NetAddr;

    socket.close();

    if (bindsEverywhere(port, protocols)) {
      return port;
    }
  }

  throw new Error('no port is free on every interface after 20 tries');
}
