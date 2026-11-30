import { Rejection } from '@/core/operation.ts';

// What `work` gives, or the refusal it raised: doctor reports a refusal, it does not stop at one.
export async function refusalOr<T>(work: Promise<T>): Promise<T | Rejection> {
  try {
    return await work;
  } catch (error) {
    if (!(error instanceof Rejection)) {
      throw error;
    }

    return error;
  }
}
