import { describe, it } from "node:test"
import assert from "node:assert"
import {
  InvalidCommandArgsError,
  findBlockedCommand,
  findConfirmCommand,
  parseCommandArgBytes,
  parseCommandArgs,
  safeParseCommandArgs
} from "../command-restrictions"

describe("command restrictions", () => {
  describe("findBlockedCommand", () => {
    for (const name of ["SELECT", "AUTH", "HELLO", "RESET", "QUIT"]) {
      for (const command of [name, name.toLowerCase(), `"${name}"`, `'${name.toLowerCase()}'`]) {
        it(`blocks connection-state command ${command} without connection context`, () => {
          const restriction = findBlockedCommand(parseCommandArgs(`  ${command}  argument  `))
          assert.deepStrictEqual(restriction?.pattern, [name])
          assert.match(restriction!.reason, /shared connection/)
        })
      }
    }

    it("does not confuse arguments, prefixes or subcommands with blocked commands", () => {
      for (const command of ["GET SELECT", "SET AUTH value", "SELECTED 1", "CLIENT INFO", "PING", "CLUSTER RESET", ""]) {
        assert.strictEqual(findBlockedCommand(parseCommandArgs(command)), undefined, command)
      }
    })

    it("blocks FLUSHALL", () => {
      assert.ok(findBlockedCommand(parseCommandArgs("FLUSHALL")))
    })

    it("blocks FLUSHALL with arguments", () => {
      assert.ok(findBlockedCommand(parseCommandArgs("FLUSHALL ASYNC")))
    })

    it("blocks quoted FLUSHALL (bypass fix)", () => {
      assert.ok(findBlockedCommand(parseCommandArgs("\"FLUSHALL\"")))
    })

    it("blocks single-quoted FLUSHALL (bypass fix)", () => {
      assert.ok(findBlockedCommand(parseCommandArgs("'FLUSHALL'")))
    })

    it("blocks SHUTDOWN regardless of quoting", () => {
      assert.ok(findBlockedCommand(parseCommandArgs("\"SHUTDOWN\"")))
    })

    it("blocks DEBUG regardless of quoting", () => {
      assert.ok(findBlockedCommand(parseCommandArgs("\"DEBUG\" SLEEP 1")))
    })

    it("does not block normal commands", () => {
      assert.strictEqual(findBlockedCommand(parseCommandArgs("GET mykey")), undefined)
    })

    it("is case-insensitive", () => {
      assert.ok(findBlockedCommand(parseCommandArgs("flushall")))
      assert.ok(findBlockedCommand(parseCommandArgs("\"flushdb\"")))
    })
  })

  describe("findConfirmCommand", () => {
    it("does not offer confirmation for blocked connection-state commands", () => {
      for (const command of ["SELECT 1", "AUTH user secret", "HELLO 3", "RESET", "QUIT"]) {
        assert.ok(findBlockedCommand(parseCommandArgs(command)))
        assert.strictEqual(findConfirmCommand(parseCommandArgs(command)), undefined)
      }
    })

    it("preserves existing confirmation rules", () => {
      for (const command of ["KEYS *", "CONFIG RESETSTAT", "CONFIG REWRITE", "SLAVEOF host 6379", "REPLICAOF host 6379", "CLUSTER RESET"]) {
        assert.ok(findConfirmCommand(parseCommandArgs(command)), command)
      }
    })

    it("requires confirmation for KEYS", () => {
      assert.ok(findConfirmCommand(parseCommandArgs("KEYS *")))
    })

    it("requires confirmation for quoted KEYS (bypass fix)", () => {
      assert.ok(findConfirmCommand(parseCommandArgs("\"KEYS\" *")))
    })

    it("requires confirmation for CLUSTER RESET", () => {
      assert.ok(findConfirmCommand(parseCommandArgs("CLUSTER RESET")))
    })

    it("requires confirmation for quoted CLUSTER RESET", () => {
      assert.ok(findConfirmCommand(parseCommandArgs("\"CLUSTER\" \"RESET\"")))
    })

    it("does not confirm normal commands", () => {
      assert.strictEqual(findConfirmCommand(parseCommandArgs("GET mykey")), undefined)
    })
  })

  describe("parseCommandArgs matches valkey-cli (sdssplitargs)", () => {
    const cases: [string, string[]][] = [
      ["GET mykey", ["GET", "mykey"]],
      ["  GET \t mykey \n", ["GET", "mykey"]],
      ["GET \"my key\"", ["GET", "my key"]],
      ["SET 'my key' 'my value'", ["SET", "my key", "my value"]],
      ["SET k \"a\\nb\"", ["SET", "k", "a\nb"]],
      ["SET k \"\\r\\t\\b\\a\"", ["SET", "k", "\r\t\b\x07"]],
      ["SET k \"\\x41\\x7a\"", ["SET", "k", "Az"]],
      ["SET k \"\\xZZ\"", ["SET", "k", "xZZ"]],
      ["SET k \"say \\\"hi\\\"\"", ["SET", "k", "say \"hi\""]],
      ["SET k \"back\\\\slash\"", ["SET", "k", "back\\slash"]],
      ["SET p 'C:\\tmp'", ["SET", "p", "C:\\tmp"]],
      ["SET k 'it\\'s'", ["SET", "k", "it's"]],
      ["SET k 'a\\nb'", ["SET", "k", "a\\nb"]],
      ["SET k \"\"", ["SET", "k", ""]],
      ["SET k ''", ["SET", "k", ""]],
      ["SET k\"ey 1\" v", ["SET", "key 1", "v"]],
      ["SET k'ey 1' v", ["SET", "key 1", "v"]],
      ["SET k \"it's\"", ["SET", "k", "it's"]],
      ["SET k 'say \"hi\"'", ["SET", "k", "say \"hi\""]],
      ["SET k a\\nb", ["SET", "k", "a\\nb"]],
      ["SET k café", ["SET", "k", "café"]],
      ["SET k a\u00a0b", ["SET", "k", "a\u00a0b"]],
      ["GET \"a\"b", ["GET", "ab"]],
      ["GET 'a'b", ["GET", "ab"]],
      ["GET \"a\"\"b\"", ["GET", "ab"]],
      ["GET \"foo\"bar'baz'zzz", ["GET", "foobarbazzzz"]],
      ["GET \"\"key", ["GET", "key"]],
      ["GET \"a b\"'c d' e", ["GET", "a bc d", "e"]],
      ["", []],
      ["   ", []],
    ]
    for (const [input, expected] of cases) {
      it(`parses ${JSON.stringify(input)}`, () => {
        assert.deepStrictEqual(parseCommandArgs(input), expected)
      })
    }

    const invalid = [
      "DEL user:o'neil",
      "RPUSH q it's",
      "GET \"unterminated",
      "GET 'unterminated",
      "SET k \"ends with backslash\\",
      "SET k 'it\\'",
    ]
    for (const input of invalid) {
      it(`rejects unbalanced quotes in ${JSON.stringify(input)} like valkey-cli`, () => {
        assert.throws(() => parseCommandArgs(input), (err: unknown) =>
          err instanceof InvalidCommandArgsError && err.message === "Invalid argument(s)")
      })
    }

    it("keeps raw bytes from \\x escapes", () => {
      assert.deepStrictEqual(
        parseCommandArgBytes("SET k \"\\xff\\x00\\xef\\xbb\\xbf\"").map((b) => Array.from(b)),
        [[0x53, 0x45, 0x54], [0x6b], [0xff, 0x00, 0xef, 0xbb, 0xbf]],
      )
    })

    it("encodes typed non-ASCII text as UTF-8", () => {
      assert.deepStrictEqual(Array.from(parseCommandArgBytes("é")[0]), [0xc3, 0xa9])
    })
  })

  describe("safeParseCommandArgs", () => {
    it("returns the arguments for valid input", () => {
      assert.deepStrictEqual(safeParseCommandArgs("GET \"my key\""), { ok: true, args: ["GET", "my key"] })
    })

    it("returns an error instead of throwing for invalid input", () => {
      assert.deepStrictEqual(safeParseCommandArgs("DEL user:o'neil"), { ok: false, error: "Invalid argument(s)" })
    })
  })
})
