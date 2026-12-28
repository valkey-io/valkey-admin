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
      } else if (origGap > 0 && newGap > 0) {
        if (p + i < origLines.length && p + j < newLines.length) {
          // Preserve the separator directly preceding the surviving line after an edited/split block.
          resultEols[p + j - 1] = origEols[p + i - 1]
        }
        if (origGap >= 2 && newGap >= 2) {
          restoreUnmatchedBlockEols(
            origLines,
            origEols,
            p + prevI + 1,
            origGap,
            newLines,
            resultEols,
            p + prevJ + 1,
            newGap,
          )
        }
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

const MAX_BLOCK_PARTITION_PRODUCT = 10_000

/**
 * Aligns internal separators inside an unmatched block by partitioning `newLines` into `origGap`
 * contiguous groups matching `origLines` when a line was split or edited without surviving intact.
 */
function restoreUnmatchedBlockEols(
  origLines: string[],
  origEols: string[],
  origStart: number,
  origGap: number,
  newLines: string[],
  resultEols: string[],
  newStart: number,
  newGap: number,
): void {
  if (origGap > newGap || origGap * newGap > MAX_BLOCK_PARTITION_PRODUCT) {
    return
  }

  // dp[o][n] = minimum edit distance between origLines[origStart..origStart+o) and
  // merged groups from newLines[newStart..newStart+n).
  const INF = 1e9
  const dp: number[][] = Array.from({ length: origGap + 1 }, () => new Array(newGap + 1).fill(INF))
  const splitFrom: number[][] = Array.from({ length: origGap + 1 }, () => new Array(newGap + 1).fill(-1))
  dp[0][0] = 0

  for (let o = 1; o <= origGap; o++) {
    const target = origLines[origStart + o - 1]
    for (let end = o; end <= newGap - (origGap - o); end++) {
      let merged = ""
      for (let start = end - 1; start >= o - 1; start--) {
        merged = start === end - 1 ? newLines[newStart + start] : `${newLines[newStart + start]}${merged}`
        if (dp[o - 1][start] >= INF) continue
        const cost = dp[o - 1][start] + stringDistance(target, merged)
        if (cost < dp[o][end]) {
          dp[o][end] = cost
          splitFrom[o][end] = start
        }
      }
    }
  }

  let cur = newGap
  for (let o = origGap; o >= 2; o--) {
    const boundary = splitFrom[o][cur]
    if (boundary <= 0) return
    const oi = origStart + o - 2
    const nj = newStart + boundary - 1
    if (oi < origEols.length && nj < resultEols.length) {
      resultEols[nj] = origEols[oi]
    }
    cur = boundary
  }
}

function stringDistance(a: string, b: string): number {
  if (a === b) return 0
  let prefix = 0
  const minLen = Math.min(a.length, b.length)
  while (prefix < minLen && a[prefix] === b[prefix]) prefix++
  let suffix = 0
  while (suffix < minLen - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix++
  return Math.max(a.length, b.length) - prefix - suffix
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
