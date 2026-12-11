export function buildListUpdateCommands(
  key: string,
  updates: { index: number; value: string }[],
  ttl?: number,
  deletedListItems?: { index: number; value: string }[],
  newListItems?: string[],
): string[][] {
  const commands: string[][] = []

  // Run updates first while original indexes are still valid.
  if (updates && updates.length > 0) {
    updates.forEach(({ index, value }) => {
      commands.push(["LSET", key, index.toString(), value])
    })
  }

  // Delete by exact index (sorted descending) using a unique sentinel so duplicates are handled safely.
  if (deletedListItems && deletedListItems.length > 0) {
    const sentinel = `__valkey_admin_del_${Date.now()}_${Math.random().toString(36).slice(2)}__`
    const sortedDeletes = [...deletedListItems].sort((a, b) => b.index - a.index)
    sortedDeletes.forEach(({ index }) => {
      commands.push(["LSET", key, index.toString(), sentinel])
      commands.push(["LREM", key, "1", sentinel])
    })
  }

  // Add new items to the end of the list.
  if (newListItems && newListItems.length > 0) {
    commands.push(["RPUSH", key, ...newListItems])
  }

  if (ttl && ttl > 0) {
    commands.push(["EXPIRE", key, ttl.toString()])
  }

  return commands
}
