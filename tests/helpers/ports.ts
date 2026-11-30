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
