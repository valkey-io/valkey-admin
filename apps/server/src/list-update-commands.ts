import { randomUUID } from "node:crypto"

export function buildListUpdateCommands(
  key: string,
  updates: { index: number; value: string }[],
  ttl?: number,
  deletedListItems?: { index: number; value: string }[],
  newListItems?: string[],
): string[][] {
  const commands: string[][] = []

  // LSET never shifts elements, so updates and placeholders both use the indexes the client saw.
  if (updates && updates.length > 0) {
    updates.forEach(({ index, value }) => {
      commands.push(["LSET", key, index.toString(), value])
    })
  }

  if (deletedListItems && deletedListItems.length > 0) {
    const placeholder = `__valkey-admin-deleted-${randomUUID()}__`
    deletedListItems.forEach(({ index }) => {
      commands.push(["LSET", key, index.toString(), placeholder])
    })
    commands.push(["LREM", key, "0", placeholder])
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
