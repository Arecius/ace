import { Rejection } from '@/core/operation.ts';

// Both values, read one after the other; the second is read even when the first is refused, and
// the first refusal is the one raised.
export async function readBoth<T>(
  first: () => Promise<T>,
  second: () => Promise<T>,
): Promise<[T, T]> {
  const firstResult = await read(first);
  const secondResult = await read(second);
  const refusal = firstResult.refusal ?? secondResult.refusal;

  if (refusal) {
    throw refusal;
  }

  return [firstResult.value as T, secondResult.value as T];
}

async function read<T>(value: () => Promise<T>): Promise<{ value?: T; refusal?: Rejection }> {
  try {
    return { value: await value() };
  } catch (error) {
    if (!(error instanceof Rejection)) {
      throw error;
    }

    return { refusal: error };
  }
}
