const MIN_FILE_SIZE = 256 * 1024         // 256 KB
const MAX_FILE_SIZE = 10 * 1024 * 1024  // 10 MB
const MIN_FILES = 4

/** The file count and file size of one epic's writer, from its disk budget. */
export const computeCapacity = (retentionMb) => {
  const capacityBytes = retentionMb * 1024 * 1024
  const maxFileSize = Math.min(MAX_FILE_SIZE, Math.max(MIN_FILE_SIZE, Math.floor(capacityBytes / MIN_FILES)))
  const maxFiles = Math.max(MIN_FILES, Math.floor(capacityBytes / maxFileSize))
  return { maxFiles, maxFileSize }
}
