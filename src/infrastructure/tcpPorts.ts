// Whether something accepts a TCP connection at the address within the time given.
export async function acceptsConnection(
  hostname: string,
  port: number,
  timeoutMs: number,
): Promise<boolean> {
  const limit = AbortSignal.timeout(timeoutMs);

  try {
    const connection = await Deno.connect({ hostname, port, signal: limit });

    connection.close();

    return true;
  } catch {
    return false;
  }
}
