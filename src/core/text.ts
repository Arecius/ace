// What a terminal would act on, or take for a new line: the C0 and C1 controls and DEL, but for the
// tab, and the Unicode line and paragraph separators.
export function printable(text: string): string {
  return text.replace(/[^\P{Cc}\t]|[\u2028\u2029]/gu, '');
}
