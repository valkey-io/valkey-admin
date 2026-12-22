import { randomUUID } from "node:crypto"

export interface ListItemUpdate {
  index: number;
  value: string;
}

export interface ListItemDelete {
  index: number;
  value: string;
}

export interface ListCommandClient {
  customCommand(command: string[], options?: unknown): Promise<unknown>;
}

/**
 * Atomic Lua script that validates every update and deletion index against the current list length
 * before performing any write, so an out-of-range index never leaves partial edits behind.
 */
export const LIST_UPDATE_SCRIPT = `
local key = KEYS[1]
local len = redis.call('LLEN', key)
local pos = 1

local updateCount = tonumber(ARGV[pos])
pos = pos + 1
local updates = {}
for i = 1, updateCount do
  local idx = tonumber(ARGV[pos])
  local val = ARGV[pos + 1]
  pos = pos + 2
  if not idx or idx ~= idx or idx == math.huge or idx == -math.huge or math.floor(idx) ~= idx or idx < 0 or idx >= len then
    return redis.error_reply('ERR index out of range')
  end
  updates[i] = { idx, val }
end

local deleteCount = tonumber(ARGV[pos])
pos = pos + 1
local deletes = {}
for i = 1, deleteCount do
  local idx = tonumber(ARGV[pos])
  pos = pos + 1
  if not idx or idx ~= idx or idx == math.huge or idx == -math.huge or math.floor(idx) ~= idx or idx < 0 or idx >= len then
    return redis.error_reply('ERR index out of range')
  end
  deletes[i] = idx
end

local placeholder = ARGV[pos]
pos = pos + 1

local newCount = tonumber(ARGV[pos])
pos = pos + 1
local newItems = {}
for i = 1, newCount do
  newItems[i] = ARGV[pos]
  pos = pos + 1
end

local ttl = tonumber(ARGV[pos])

for i = 1, updateCount do
  redis.call('LSET', key, updates[i][1], updates[i][2])
end

if deleteCount > 0 then
  for i = 1, deleteCount do
    redis.call('LSET', key, deletes[i], placeholder)
  end
  redis.call('LREM', key, 0, placeholder)
end

if newCount > 0 then
  for start = 1, newCount, 1000 do
    local stop = math.min(start + 999, newCount)
    redis.call('RPUSH', key, unpack(newItems, start, stop))
  end
end

if ttl and ttl > 0 then
  redis.call('EXPIRE', key, ttl)
end

return 'OK'
`.trim()

export function buildListUpdateEvalCommand(
  key: string,
  updates: ListItemUpdate[],
  ttl?: number,
  deletedListItems?: ListItemDelete[],
  newListItems?: string[],
): string[] {
  const placeholder = `__valkey-admin-deleted-${randomUUID()}__`
  const listUpdates = updates ?? []
  const deletes = deletedListItems ?? []
  const appends = newListItems ?? []
  const ttlArg = ttl && ttl > 0 ? ttl.toString() : "0"

  const args: string[] = [
    "EVAL",
    LIST_UPDATE_SCRIPT,
    "1",
    key,
    listUpdates.length.toString(),
  ]
  for (const { index, value } of listUpdates) {
    args.push(index.toString(), value)
  }

  args.push(deletes.length.toString())
  for (const { index } of deletes) {
    args.push(index.toString())
  }

  args.push(placeholder, appends.length.toString(), ...appends, ttlArg)
  return args
}

export async function executeListUpdate(
  client: ListCommandClient,
  key: string,
  updates: ListItemUpdate[],
  ttl?: number,
  deletedListItems?: ListItemDelete[],
  newListItems?: string[],
): Promise<void> {
  const evalCommand = buildListUpdateEvalCommand(key, updates, ttl, deletedListItems, newListItems)
  await client.customCommand(evalCommand)
}
