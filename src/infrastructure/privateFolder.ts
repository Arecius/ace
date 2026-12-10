// Makes the folder if missing and says whether it is a folder of the user's own that nobody else
// may enter. A folder others can enter could hold files of theirs, taken for the user's own.
export async function ensurePrivateFolder(dir: string): Promise<boolean> {
  try {
    await Deno.mkdir(dir, { recursive: true, mode: 0o700 });
    const info = await Deno.lstat(dir);

    // No group or other permission bit means the mode is a multiple of 0o100.
    return info.isDirectory && (info.mode === null || info.mode % 0o100 === 0);
  } catch {
    return false;
  }
}
