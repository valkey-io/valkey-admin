import { diffArrays } from "diff"

const EOL = /\r\n|\r|\n/g
// Past this many line edits the diff falls back to a bisection heuristic.
const MAX_EDIT_DISTANCE = 2000

// Restores CR and CRLF line endings (which a textarea turns into LF) on every line the user kept or edited.
export function restoreLineEndings(original: string, edited: string): string {
  const newLines = edited.split(EOL)
  if (!original || !original.includes("\r")) return newLines.join("\n")

  const origLines = original.split(EOL)
  const origEols = original.match(EOL) ?? []
  const eols = newLines.slice(1).map(() => "\n")

  const changes = diffArrays(origLines, newLines, { maxEditLength: MAX_EDIT_DISTANCE })
  if (changes) {
    let i = 0, j = 0
    for (let ci = 0; ci < changes.length; ci++) {
      const c = changes[ci]
      if (!c.added && !c.removed) {
        // equal lines: keep the original ending
        for (let k = 0; k < c.value.length; k++) {
          if (i < origEols.length && j < eols.length) eols[j] = origEols[i]
          i++; j++
        }
      } else if (c.removed) {
        const next = changes[ci + 1]
        const addedCount = next?.added ? next.value.length : 0
        const removedCount = c.value.length
        const pairCount = Math.min(removedCount, addedCount)
        // Default: pair from the end so splits assign the original separator to the
        // continuation line. Exception: a 1→N block where the added lines are not a
        // pure character split of the removed line is a replacement plus insertions —
        // pair from the start so the replacement line keeps the original separator.
        const pairFromStart = removedCount === 1 && addedCount > 1 && next?.added != null
          && c.value[0] !== next.value.join("")
        for (let r = pairCount; r > 0; r--) {
          const oi = pairFromStart ? i + pairCount - r : i + removedCount - r
          const ni = pairFromStart ? j + pairCount - r : j + addedCount - r
          if (oi < origEols.length && ni < eols.length) eols[ni] = origEols[oi]
        }
        i += removedCount
        if (next?.added) { j += addedCount; ci++ }
      } else {
        // insert-only: LF (default)
        j += c.value.length
      }
    }
  } else {
    // Diff exceeded the limit. Bisect and pick up runs at the edges of each half so
    // that unchanged lines adjacent to large edits still keep their original endings.
    const a = origLines, b = newLines
    const a0 = 0, a1 = a.length, b0 = 0, b1 = b.length
    const midA = (a0 + a1) >> 1, midB = (b0 + b1) >> 1
    for (const [ha0, ha1, hb0, hb1] of [[a0, midA, b0, midB], [midA, a1, midB, b1]] as [number, number, number, number][]) {
      let s = ha0, t = hb0
      while (s < ha1 && t < hb1 && a[s] === b[t]) {
        if (s < origEols.length && t < eols.length) eols[t] = origEols[s]
        s++; t++
      }
      let eA = ha1, eB = hb1
      while (eA > s && eB > t && a[eA - 1] === b[eB - 1]) { eA--; eB-- }
      for (let k = 0; eA + k < ha1; k++) {
        const oi = eA + k, ni = eB + k
        if (oi < origEols.length && ni < eols.length) eols[ni] = origEols[oi]
      }
    }
  }

  // A lone CR followed by an empty line then LF would join as CRLF, collapsing two line breaks into one.
  // Extend any such CR to CRLF so the blank line is preserved.
  for (let j = 0; j < eols.length - 1; j++) {
    if (eols[j] === "\r" && newLines[j + 1] === "" && eols[j + 1][0] === "\n") eols[j] = "\r\n"
  }

  return newLines.reduce((out, line, j) => out + eols[j - 1] + line)
}
