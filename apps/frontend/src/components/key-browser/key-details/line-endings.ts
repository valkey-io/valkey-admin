/**
 * Restores original CR / CRLF line endings that `<textarea>` normalizes to LF.
 */
export function restoreLineEndings(original: string, editedNormalized: string): string {
  if (!original.includes("\r")) {
    return editedNormalized
  }

  const normalizedEdited = editedNormalized.replace(/\r\n|\r/g, "\n")

  const origLines: string[] = []
  const origEols: string[] = []
  const eolRegex = /\r\n|\r|\n/g
  let lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = eolRegex.exec(original)) !== null) {
    origLines.push(original.slice(lastIndex, match.index))
    origEols.push(match[0])
    lastIndex = match.index + match[0].length
  }
  origLines.push(original.slice(lastIndex))

  const newLines = normalizedEdited.split("\n")
  if (newLines.length === 1) {
    return normalizedEdited
  }

  const resultEols: string[] = new Array(newLines.length - 1).fill("\n")
  if (origLines.length === newLines.length) {
    for (let i = 0; i < resultEols.length; i++) {
      resultEols[i] = origEols[i]
    }
  } else {
    let p = 0
    while (p < origEols.length && p < resultEols.length && origLines[p] === newLines[p]) {
      resultEols[p] = origEols[p]
      p++
    }
    let s = 0
    while (
      s < origEols.length - p &&
      s < resultEols.length - p &&
      origLines[origLines.length - 1 - s] === newLines[newLines.length - 1 - s]
    ) {
      resultEols[resultEols.length - 1 - s] = origEols[origEols.length - 1 - s]
      s++
    }
  }

  let out = newLines[0]
  for (let i = 0; i < resultEols.length; i++) {
    out += resultEols[i] + newLines[i + 1]
  }
  return out
}
