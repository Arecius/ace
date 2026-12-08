// Every wait of a test ends: one that would not fails and says what it waited for. A test that
// polls for something another call does would spin for ever if that call failed first.
const limitMs = 60000;

const late = (what: string, ms: number) => new Error(`gave up after ${ms} ms waiting for ${what}`);

export async function within<T>(what: string, waited: PromiseLike<T>, ms = limitMs): Promise<T> {
  let timer: number | undefined;

  const gaveUp = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(late(what, ms)), ms);
  });

  try {
    return await Promise.race([waited, gaveUp]);
  } finally {
    clearTimeout(timer);
  }
}

export async function until(
  what: string,
  ready: () => boolean | Promise<boolean>,
  ms = limitMs,
): Promise<void> {
  const deadline = Date.now() + ms;

  while (!(await ready())) {
    if (Date.now() > deadline) {
      throw late(what, ms);
    }

    await new Promise((resolve) => {
      setTimeout(resolve, 10);
    });
  }
}
