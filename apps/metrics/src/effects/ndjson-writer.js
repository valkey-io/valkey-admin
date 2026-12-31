import fs from "node:fs"
import path from "node:path"
import * as R from "ramda"
import { dayStr, fileCreatedAt, parseSeq } from "../utils/helpers.js"

/** Metrics data can hold key names and command arguments. Only the collector's user can read it. */
export const DATA_DIR_MODE = 0o700
export const DATA_FILE_MODE = 0o600

/**
 * Create `dir` and its missing parents with mode 0700. `mkdir` applies the
 * umask, and an existing directory keeps its mode, so `chmod` sets the mode
 * of `dir` in both cases.
 */
export const ensurePrivateDir = async (dir) => {
  await fs.promises.mkdir(dir, { recursive: true, mode: DATA_DIR_MODE })
  await fs.promises.chmod(dir, DATA_DIR_MODE)
}

const discoverMaxSeq = async (dataDir, filePrefix, day) => {
  const fileNames = await fs.promises.readdir(dataDir).catch(() => [])
  let maxSeq = 0
  const prefix = `${filePrefix}_${day}_`
  for (const name of fileNames) {
    if (!name.startsWith(prefix) || !name.endsWith(".ndjson")) continue
    const match = name.match(/_(\d+)\.ndjson$/)
    if (match) maxSeq = Math.max(maxSeq, Number(match[1]))
  }
  return maxSeq
}

const listPrefixFiles = async (dataDir, filePrefix) => {
  const fileNames = await fs.promises.readdir(dataDir).catch(() => [])
  const matched = fileNames.filter((f) => f.startsWith(`${filePrefix}_`) && f.endsWith(".ndjson"))

  const withStats = await Promise.all(
    matched.map(async (fileName) => {
      const stat = await fs.promises.stat(path.join(dataDir, fileName))
      return { fileName, birthtime: fileCreatedAt(stat), seq: parseSeq(fileName) }
    }),
  )

  return withStats
    .sort((a, b) => a.birthtime - b.birthtime || a.seq - b.seq)
    .map(({ fileName }) => fileName)
}

export const makeNdjsonWriter = ({ dataDir, filePrefix, maxFiles, maxFileSize }) => {
  let prevDay
  let seq
  let dirReady = false
  // Files that this writer already restricted. A file from an older version
  // can have mode 0644, and `appendFile` keeps the mode of an existing file.
  const privateFiles = new Set()

  const resolvedDir = path.resolve(dataDir)

  /**
   * Asserts that `filePrefix` comes from operator-controlled config
   * and the API cannot set it.
   */
  const containedPath = (fileName) => {
    const candidate = path.resolve(dataDir, fileName)
    if (candidate !== resolvedDir && !candidate.startsWith(resolvedDir + path.sep)) {
      throw new Error(`Refusing to write outside the data dir: ${candidate}`)
    }
    return candidate
  }

  const fileWithSizeFor = async (ts) => {
    const day = dayStr(ts)
    if (day !== prevDay) {
      prevDay = day
      seq = await discoverMaxSeq(dataDir, filePrefix, day)
    }

    const currentFile = containedPath(`${filePrefix}_${day}_${seq}.ndjson`)
    const currentSize = await fs.promises.stat(currentFile).then((s) => s.size).catch(() => 0)
    if (currentSize >= maxFileSize) {
      await advanceSeq()
      return { file: containedPath(`${filePrefix}_${day}_${seq}.ndjson`), size: 0 }
    }

    return { file: currentFile, size: currentSize }
  }

  const evictOldest = async () => {
    const files = await listPrefixFiles(dataDir, filePrefix)
    const toDeleteCount = Math.max(0, files.length - maxFiles + 1) // +1 to make room for the new file
    
    const toDelete = files.slice(0, toDeleteCount)

    await Promise.all(
      toDelete.map((f) =>
        fs.promises.unlink(path.join(dataDir, f)).catch(() => {}),
      ),
    )
  }

  const advanceSeq = async () => {
    const prefixFiles = await listPrefixFiles(dataDir, filePrefix)
    if (prefixFiles.length >= maxFiles) {
      await evictOldest()
    }
    seq++
  }

  const appendRows = async (rows = []) => {
    if (R.isEmpty(rows)) return

    const ts = Number.isFinite(rows[0]?.ts) ? rows[0].ts : Date.now()
    if (dirReady) await fs.promises.mkdir(dataDir, { recursive: true, mode: DATA_DIR_MODE })
    else {
      await ensurePrivateDir(dataDir)
      dirReady = true
    }

    const { file, size } = await fileWithSizeFor(ts)
    const budget = maxFileSize - size

    const chunk = []
    let chunkSize = 0
    for (const row of rows) {
      const line = JSON.stringify(row) + "\n"
      if (chunkSize + line.length > budget && chunk.length > 0) break
      chunk.push(line)
      chunkSize += line.length
    }

    await fs.promises.appendFile(file, chunk.join(""), { encoding: "utf8", mode: DATA_FILE_MODE })
    if (!privateFiles.has(file)) {
      await fs.promises.chmod(file, DATA_FILE_MODE)
      privateFiles.add(file)
    }

    const overflow = rows.slice(chunk.length)
    if (overflow.length > 0) {
      await advanceSeq()
      return appendRows(overflow)
    }
  }

  const close = async () => {}

  return { appendRows, close }
}
