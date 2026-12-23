export type CommandRestriction = {
  pattern: string[]
  reason: string
}

/** Thrown when a command string has unbalanced quotes. */
class InvalidCommandArgsError extends Error {
  constructor() {
    // Same message valkey-cli prints for input that sdssplitargs rejects.
    super("Invalid argument(s)")
    this.name = "InvalidCommandArgsError"
  }
}

const encoder = new TextEncoder()
// ignoreBOM keeps a leading \xef\xbb\xbf in the argument instead of stripping it.
const decoder = new TextDecoder("utf-8", { ignoreBOM: true })

// C isspace(): skipped between arguments.
const isSpace = (c: string | undefined) =>
  c === " " || c === "\t" || c === "\n" || c === "\r" || c === "\v" || c === "\f"
// Characters that end an unquoted argument in sdssplitargs (no \v or \f).
const endsUnquoted = (c: string) => c === " " || c === "\t" || c === "\n" || c === "\r"
export const isHexDigit = (c: string | undefined) => c !== undefined && /^[0-9a-fA-F]$/.test(c)

export const DOUBLE_QUOTE_ESCAPES: Record<string, number> = { n: 0x0a, r: 0x0d, t: 0x09, b: 0x08, a: 0x07 }

/**
 * Splits a command string into raw argument bytes exactly like valkey-cli 9+ (sdssplitargs):
 * - Quoted and unquoted text can be mixed in one argument: `a"b c"d'e'` → `ab cde` (valkey#2098).
 * - Double quotes support `\n \r \t \b \a`, `\xHH` and `\<any>` escapes.
 * - Single quotes only support `\'`; every other backslash is literal.
 * Throws for unbalanced quotes; use parseCommandArgs to get an error result instead.
 */
export const parseCommandArgBytes = (command: string): Uint8Array[] => {
  // Iterate by code point so non-ASCII text is encoded whole; every special character is ASCII.
  const input = Array.from(command)
  const args: Uint8Array[] = []
  let i = 0

  while (true) {
    while (isSpace(input[i])) i++
    if (i >= input.length) return args

    const bytes: number[] = []
    const pushText = (c: string) => {
      // ASCII is its own UTF-8 byte, so skip the encoder (and its allocation) for it.
      const code = c.charCodeAt(0)
      if (code < 0x80) bytes.push(code)
      else for (const b of encoder.encode(c)) bytes.push(b)
    }
    let inDouble = false
    let inSingle = false

    while (true) {
      const c = input[i]
      if (inDouble) {
        if (c === undefined) throw new InvalidCommandArgsError()
        if (c === "\\" && input[i + 1] === "x" && isHexDigit(input[i + 2]) && isHexDigit(input[i + 3])) {
          bytes.push(parseInt(input[i + 2] + input[i + 3], 16))
          i += 4
        } else if (c === "\\" && input[i + 1] !== undefined) {
          const next = input[i + 1]
          if (next in DOUBLE_QUOTE_ESCAPES) bytes.push(DOUBLE_QUOTE_ESCAPES[next])
          else pushText(next)
          i += 2
        } else if (c === "\"") {
          inDouble = false
          i++
        } else {
          pushText(c)
          i++
        }
      } else if (inSingle) {
        if (c === undefined) throw new InvalidCommandArgsError()
        if (c === "\\" && input[i + 1] === "'") {
          bytes.push(0x27)
          i += 2
        } else if (c === "'") {
          inSingle = false
          i++
        } else {
          pushText(c)
          i++
        }
      } else {
        if (c === undefined || endsUnquoted(c)) break
        if (c === "\"") inDouble = true
        else if (c === "'") inSingle = true
        else pushText(c)
        i++
      }
    }

    args.push(Uint8Array.from(bytes))
  }
}

/**
 * Splits a command string into arguments exactly like valkey-cli (see parseCommandArgBytes).
 * Arguments are decoded as UTF-8; use parseCommandArgBytes when the exact bytes matter.
 * Returns an error result, not a throw, for input that valkey-cli rejects.
 */
export const parseCommandArgs = (command: string):
  | { ok: true, args: string[] }
  | { ok: false, error: string } => {
  try {
    return { ok: true, args: parseCommandArgBytes(command).map((bytes) => decoder.decode(bytes)) }
  } catch (err) {
    if (err instanceof InvalidCommandArgsError) return { ok: false, error: err.message }
    throw err
  }
}

// Block server-destructive commands and changes to the shared connection's state.
//
// Send Command runs on the client that the other views of the connection
// use (the Key Browser, the dashboard, MCP). A command that changes the
// state of that connection changes it for every view (#472).
//
// Not blocked yet: XREAD and XREADGROUP with BLOCK. A BLOCK option can come
// after other options, and a plain XREAD is a normal read, so a block needs a
// rule on the arguments, not on the leading tokens.
export const BLOCKED_COMMANDS: CommandRestriction[] = [
  { pattern: ["SELECT"], reason: "SELECT changes the selected database on the shared connection." },
  { pattern: ["AUTH"], reason: "AUTH changes authentication on the shared connection." },
  { pattern: ["HELLO"], reason: "HELLO can change the protocol, authentication, and name of the shared connection." },
  { pattern: ["RESET"], reason: "RESET resets the shared connection's state." },
  { pattern: ["QUIT"], reason: "QUIT closes the shared connection." },
  // Transactions: after MULTI, the commands of the other views are queued, and EXEC or DISCARD gets them.
  ...["MULTI", "EXEC", "DISCARD", "WATCH", "UNWATCH"].map((name) => ({
    pattern: [name], reason: `${name} changes the transaction state of the shared connection, which the other views also use.`,
  })),
  // Blocking commands: the other views wait behind them, time out, and reconnect.
  ...["BLPOP", "BRPOP", "BRPOPLPUSH", "BLMOVE", "BLMPOP", "BZPOPMIN", "BZPOPMAX", "BZMPOP", "WAIT", "WAITAOF"].map((name) => ({
    pattern: [name], reason: `${name} can block the shared connection, which the other views also use.`,
  })),
  // Mode commands: the connection stops answering normal commands.
  ...["SUBSCRIBE", "PSUBSCRIBE", "SSUBSCRIBE", "MONITOR"].map((name) => ({
    pattern: [name], reason: `${name} puts the shared connection in a mode that the other views cannot use.`,
  })),
  { pattern: ["CLIENT", "REPLY"], reason: "CLIENT REPLY turns off the replies of the shared connection." },
  // The client name is the proof of the collector access check.
  ...["SETNAME", "SETINFO"].map((sub) => ({
    pattern: ["CLIENT", sub], reason: `CLIENT ${sub} changes the name of the shared connection, which the collector access check uses.`,
  })),
  ...["READONLY", "READWRITE"].map((name) => ({
    pattern: [name], reason: `${name} changes how the shared connection reads from replicas.`,
  })),
  ...["TRACKING", "NO-EVICT"].map((sub) => ({
    pattern: ["CLIENT", sub], reason: `CLIENT ${sub} changes the mode of the shared connection.`,
  })),
  { pattern: ["SHUTDOWN"], reason: "SHUTDOWN stops the server and cannot be undone remotely." },
  { pattern: ["DEBUG"], reason: "DEBUG can cause crashes or data corruption." },
  { pattern: ["FLUSHALL"], reason: "FLUSHALL deletes all keys in all databases. This cannot be undone." },
  { pattern: ["FLUSHDB"], reason: "FLUSHDB deletes all keys in the current database. This cannot be undone." },
]

// these commands require confirmation before execution because they can cause severe problems or data loss
export const CONFIRM_COMMANDS: CommandRestriction[] = [
  { pattern: ["KEYS"], reason: "KEYS can block the server for a long time when many keys exist. Consider using SCAN instead." },
  { pattern: ["CONFIG", "RESETSTAT"], reason: "CONFIG RESETSTAT resets all server statistics." },
  { pattern: ["CONFIG", "REWRITE"], reason: "CONFIG REWRITE overwrites the server configuration file." },
  { pattern: ["SLAVEOF"], reason: "SLAVEOF changes replication topology." },
  { pattern: ["REPLICAOF"], reason: "REPLICAOF changes replication topology." },
  { pattern: ["CLUSTER", "RESET"], reason: "CLUSTER RESET resets the cluster state and may cause data loss." },
]

/**
 * Matches the leading command/subcommand tokens against an uppercase restriction
 * pattern, ignoring input case and allowing trailing command arguments.
 */
export function matchesRestriction(parsedArgs: string[], restriction: CommandRestriction): boolean {
  const parts = parsedArgs.map((p) => p.toUpperCase())
  return (
    restriction.pattern.length <= parts.length &&
    restriction.pattern.every((token, i) => parts[i] === token)
  )
}

/**
 * Returns the first blocking rule for a parsed command on any connection type,
 * or undefined when no block applies. Shared by the UI and backend enforcement.
 */
export function findBlockedCommand(parsedArgs: string[]): CommandRestriction | undefined {
  return BLOCKED_COMMANDS.find((r) => matchesRestriction(parsedArgs, r))
}

/**
 * Returns the first matching confirmation rule, or undefined if none applies.
 */
export function findConfirmCommand(parsedArgs: string[]): CommandRestriction | undefined {
  return CONFIRM_COMMANDS.find((r) => matchesRestriction(parsedArgs, r))
}
