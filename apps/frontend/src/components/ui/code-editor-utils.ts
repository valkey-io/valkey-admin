// Detects the dominant line separator in a string value.
export function detectSeparator(value: string): "\r\n" | "\r" | undefined {
  if (/\r\n/.test(value)) return "\r\n"
  if (/\r/.test(value)) return "\r"
  return undefined // LF only: use CodeMirror's default
}
