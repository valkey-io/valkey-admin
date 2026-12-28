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
 * Atomic Lua script that validates ACL permissions, update/delete indexes, expected deleted
 * values, and TTL before performing any write, so invalid or stale saves leave the list unchanged.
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
  local expectedVal = ARGV[pos + 1]
  pos = pos + 2
  if not idx or idx ~= idx or idx == math.huge or idx == -math.huge or math.floor(idx) ~= idx or idx < 0 or idx >= len then
    return redis.error_reply('ERR index out of range')
  end
  if redis.call('LINDEX', key, idx) ~= expectedVal then
    return redis.error_reply('ERR stale list item at delete index')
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
if not ttl or ttl ~= ttl or ttl == math.huge or ttl == -math.huge or math.floor(ttl) ~= ttl or ttl < 0 then
  return redis.error_reply('ERR value is not an integer or out of range')
end

if type(redis.acl_check_cmd) == 'function' then
  if (updateCount > 0 or deleteCount > 0) and not redis.acl_check_cmd('LSET', key, '0', '') then
    return redis.error_reply("NOPERM this user has no permissions to run the 'lset' command")
  end
  if deleteCount > 0 and not redis.acl_check_cmd('LREM', key, '0', '') then
    return redis.error_reply("NOPERM this user has no permissions to run the 'lrem' command")
  end
  if newCount > 0 and not redis.acl_check_cmd('RPUSH', key, '') then
    return redis.error_reply("NOPERM this user has no permissions to run the 'rpush' command")
  end
  if ttl > 0 and not redis.acl_check_cmd('EXPIRE', key, '1') then
    return redis.error_reply("NOPERM this user has no permissions to run the 'expire' command")
  end
end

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
  let ttlArg = "0"
  if (ttl !== undefined && ttl !== 0 && ttl !== -1) {
    if (!Number.isFinite(ttl) || !Number.isInteger(ttl) || ttl < 0) {
      throw new Error("Invalid TTL: must be a positive integer")
    }
    ttlArg = ttl.toString()
  }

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
  for (const { index, value } of deletes) {
    args.push(index.toString(), value)
  }

  args.push(placeholder, appends.length.toString())
  for (const item of appends) {
    args.push(item)
  }
  args.push(ttlArg)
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
