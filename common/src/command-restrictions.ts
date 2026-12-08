export type CommandRestriction = {
  pattern: string[]
  reason: string
}

/** Thrown when a command string has unbalanced quotes or a closing quote followed by a non-space. */
export class InvalidCommandArgsError extends Error {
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
const isHexDigit = (c: string | undefined) => c !== undefined && /^[0-9a-fA-F]$/.test(c)

const DOUBLE_QUOTE_ESCAPES: Record<string, number> = { n: 0x0a, r: 0x0d, t: 0x09, b: 0x08, a: 0x07 }

/**
 * Splits a command string into raw argument bytes exactly like valkey-cli (sdssplitargs):
 * - A quote can open anywhere in a word: `a"b c"d` → `ab cd`.
 * - Double quotes support `\n \r \t \b \a`, `\xHH` and `\<any>` escapes.
 * - Single quotes only support `\'`; every other backslash is literal.
 * - A closing quote must be followed by whitespace or the end of input.
 * Throws InvalidCommandArgsError for unbalanced quotes or text right after a closing quote.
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
      for (const b of encoder.encode(c)) bytes.push(b)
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
          i++
          if (input[i] !== undefined && !isSpace(input[i])) throw new InvalidCommandArgsError()
          break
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
          i++
          if (input[i] !== undefined && !isSpace(input[i])) throw new InvalidCommandArgsError()
          break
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
 * Throws InvalidCommandArgsError for input that valkey-cli rejects.
 */
export const parseCommandArgs = (command: string): string[] =>
  parseCommandArgBytes(command).map((bytes) => decoder.decode(bytes))

/** Like parseCommandArgs, but returns invalid input as an error result instead of throwing. */
export const safeParseCommandArgs = (command: string):
  | { ok: true, args: string[] }
  | { ok: false, error: string } => {
  try {
    return { ok: true, args: parseCommandArgs(command) }
  } catch (err) {
    if (err instanceof InvalidCommandArgsError) return { ok: false, error: err.message }
    throw err
  }
}

// Block server-destructive commands and changes to the shared connection's state.
export const BLOCKED_COMMANDS: CommandRestriction[] = [
  { pattern: ["SELECT"], reason: "SELECT changes the selected database on the shared connection." },
  { pattern: ["AUTH"], reason: "AUTH changes authentication on the shared connection." },
  { pattern: ["HELLO"], reason: "HELLO can change the protocol, authentication, and name of the shared connection." },
  { pattern: ["RESET"], reason: "RESET resets the shared connection's state." },
  { pattern: ["QUIT"], reason: "QUIT closes the shared connection." },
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
