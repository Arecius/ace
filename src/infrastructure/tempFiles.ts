export type TempFile = {
  path: string;
  // Deletes the file; a file already gone is not an error.
  remove: () => Promise<void>;
};

// Writes `text` to a new file in `directory`, a folder the caller owns. A write that fails leaves
// no file behind.
export async function writeTempFile({
  directory,
  prefix,
  suffix,
  text,
}: {
  directory: string;
  prefix: string;
  suffix: string;
  text: string;
}): Promise<TempFile> {
  const path = await Deno.makeTempFile({ dir: directory, prefix, suffix });

  try {
    await Deno.writeTextFile(path, text);
  } catch (error) {
    await Deno.remove(path).catch(() => {});
    throw error;
  }

  return {
    path,
    remove: () =>
      Deno.remove(path).catch((error) => {
        if (!(error instanceof Deno.errors.NotFound)) {
          throw error;
        }
      }),
  };
}
