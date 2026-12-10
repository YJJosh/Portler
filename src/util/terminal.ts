/**
 * Text from outside (a server's answer, a name in an archive) on its way to a terminal: control characters, which
 * could move the cursor, recolour or retitle the terminal, are written as `\u{1b}` instead. Line breaks and tabs stay.
 */
// C0 but tab and line feed, DEL, C1, and the Unicode marks that reorder text on screen.
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩]/g;

export function printable(text: string): string {
  return text.replace(CONTROL, (char) => `\\u{${char.codePointAt(0)!.toString(16)}}`);
}
