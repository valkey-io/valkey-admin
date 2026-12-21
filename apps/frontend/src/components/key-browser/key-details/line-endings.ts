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

  let p = 0
  while (p < origLines.length && p < newLines.length && origLines[p] === newLines[p]) {
    if (p < origEols.length && p < resultEols.length) {
      resultEols[p] = origEols[p]
    }
    p++
  }

  let s = 0
  while (
    s < origLines.length - p &&
    s < newLines.length - p &&
    origLines[origLines.length - 1 - s] === newLines[newLines.length - 1 - s]
  ) {
    if (s > 0) {
      resultEols[resultEols.length - s] = origEols[origEols.length - s]
    }
    s++
  }

  const m = origLines.length - p - s
  const n = newLines.length - p - s
  if (m > 0 && n > 0) {
    const matches = computeLcsMatches(origLines, p, m, newLines, p, n)
    let prevI = -1
    let prevJ = -1
    for (let idx = 0; idx <= matches.length; idx++) {
      const [i, j] = idx < matches.length ? matches[idx] : [m, n]
      const origGap = i - prevI - 1
      const newGap = j - prevJ - 1

      if (origGap > 0 && origGap === newGap) {
        for (let k = 0; k < origGap; k++) {
          const oi = p + prevI + 1 + k
          const nj = p + prevJ + 1 + k
          if (oi < origEols.length && nj < resultEols.length) {
            resultEols[nj] = origEols[oi]
          }
        }
      } else if (origGap > 0 && newGap > 0 && p + i < origLines.length && p + j < newLines.length) {
        // Preserve the separator directly preceding the surviving line after an edited/split block.
        resultEols[p + j - 1] = origEols[p + i - 1]
      }

      if (i < m && j < n) {
        const oi = p + i
        const nj = p + j
        if (oi < origEols.length && nj < resultEols.length) {
          resultEols[nj] = origEols[oi]
        }
      }

      prevI = i
      prevJ = j
    }
  }

  let out = newLines[0]
  for (let i = 0; i < resultEols.length; i++) {
    out += resultEols[i] + newLines[i + 1]
  }
  return out
}

const MAX_LCS_CELLS = 1_000_000

function computeLcsMatches(
  origLines: string[],
  origStart: number,
  m: number,
  newLines: string[],
  newStart: number,
  n: number,
): Array<[number, number]> {
  if (m * n > MAX_LCS_CELLS) {
    return []
  }

  const width = n + 1
  const dp = new Int32Array((m + 1) * width)

  for (let i = m - 1; i >= 0; i--) {
    const origLine = origLines[origStart + i]
    const rowOffset = i * width
    const nextRowOffset = (i + 1) * width
    for (let j = n - 1; j >= 0; j--) {
      if (origLine === newLines[newStart + j]) {
        dp[rowOffset + j] = dp[nextRowOffset + j + 1] + 1
      } else {
        const down = dp[nextRowOffset + j]
        const right = dp[rowOffset + j + 1]
        dp[rowOffset + j] = down >= right ? down : right
      }
    }
  }

  const matches: Array<[number, number]> = []
  let i = 0
  let j = 0
  while (i < m && j < n) {
    if (origLines[origStart + i] === newLines[newStart + j]) {
      matches.push([i, j])
      i++
      j++
    } else if (dp[(i + 1) * width + j] >= dp[i * width + j + 1]) {
      i++
    } else {
      j++
    }
  }
  return matches
}
