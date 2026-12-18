import { describe, it } from "node:test"
import assert from "node:assert"
import { findBlockedCommand, findConfirmCommand, parseCommandArgBytes, parseCommandArgs } from "../command-restrictions"

// Parse a command (must be valid) and return its args (fails the test otherwise)
const argsOf = (command: string): string[] => {
  const parsed = parseCommandArgs(command)
  assert.ok(parsed.ok, `expected ${JSON.stringify(command)} to parse`)
  return parsed.args
}

describe("command restrictions", () => {
  describe("findBlockedCommand", () => {
    for (const name of ["SELECT", "AUTH", "HELLO", "RESET", "QUIT"]) {
      for (const command of [name, name.toLowerCase(), `"${name}"`, `'${name.toLowerCase()}'`]) {
        it(`blocks connection-state command ${command} without connection context`, () => {
          const restriction = findBlockedCommand(argsOf(`  ${command}  argument  `))
          assert.deepStrictEqual(restriction?.pattern, [name])
          assert.match(restriction!.reason, /shared connection/)
        })
      }
    }

    it("does not confuse arguments, prefixes or subcommands with blocked commands", () => {
      for (const command of ["GET SELECT", "SET AUTH value", "SELECTED 1", "CLIENT INFO", "PING", "CLUSTER RESET", ""]) {
        assert.strictEqual(findBlockedCommand(argsOf(command)), undefined, command)
      }
    })

    // #472: these change the state of the connection that the other views use.
    for (const command of [
      "MULTI", "EXEC", "DISCARD", "WATCH k", "UNWATCH",
      "BLPOP k 0", "BRPOP k 0", "BRPOPLPUSH a b 0", "BLMOVE a b LEFT RIGHT 0", "BLMPOP 0 1 k LEFT",
      "BZPOPMIN k 0", "BZPOPMAX k 0", "BZMPOP 0 1 k MIN", "WAIT 1 0", "WAITAOF 1 0 0",
      "SUBSCRIBE c", "PSUBSCRIBE c*", "SSUBSCRIBE c", "MONITOR", "CLIENT REPLY OFF",
      "CLIENT SETNAME x", "CLIENT SETINFO LIB-NAME x", "READONLY", "READWRITE", "CLIENT TRACKING ON", "CLIENT NO-EVICT ON",
      "multi", "client setname x",
    ]) {
      it(`blocks ${command}, with the reason`, () => {
        const restriction = findBlockedCommand(argsOf(command))
        assert.ok(restriction, command)
        assert.match(restriction.reason, /shared connection/)
      })
    }

    it("keeps the commands that do not change the shared connection, XREAD BLOCK included for now", () => {
      for (const command of [
        "LPOP k", "RPOP k", "ZPOPMIN k", "XREAD STREAMS s 0", "XREAD BLOCK 0 STREAMS s $", "CLIENT LIST", "CLIENT GETNAME",
        "CLIENT INFO", "PUBLISH c m", "OBJECT FREQ k", "GET MULTI",
      ]) {
        assert.strictEqual(findBlockedCommand(argsOf(command)), undefined, command)
      }
    })

    it("blocks FLUSHALL", () => {
      assert.ok(findBlockedCommand(argsOf("FLUSHALL")))
    })

    it("blocks FLUSHALL with arguments", () => {
      assert.ok(findBlockedCommand(argsOf("FLUSHALL ASYNC")))
    })

    it("blocks quoted FLUSHALL (bypass fix)", () => {
      assert.ok(findBlockedCommand(argsOf("\"FLUSHALL\"")))
    })

    it("blocks single-quoted FLUSHALL (bypass fix)", () => {
      assert.ok(findBlockedCommand(argsOf("'FLUSHALL'")))
    })

    it("blocks SHUTDOWN regardless of quoting", () => {
      assert.ok(findBlockedCommand(argsOf("\"SHUTDOWN\"")))
    })

    it("blocks DEBUG regardless of quoting", () => {
      assert.ok(findBlockedCommand(argsOf("\"DEBUG\" SLEEP 1")))
    })

    it("does not block normal commands", () => {
      assert.strictEqual(findBlockedCommand(argsOf("GET mykey")), undefined)
    })

    it("is case-insensitive", () => {
      assert.ok(findBlockedCommand(argsOf("flushall")))
      assert.ok(findBlockedCommand(argsOf("\"flushdb\"")))
    })
  })

  describe("findConfirmCommand", () => {
    it("does not offer confirmation for blocked connection-state commands", () => {
      for (const command of ["SELECT 1", "AUTH user secret", "HELLO 3", "RESET", "QUIT"]) {
        assert.ok(findBlockedCommand(argsOf(command)))
        assert.strictEqual(findConfirmCommand(argsOf(command)), undefined)
      }
    })

    it("preserves existing confirmation rules", () => {
      for (const command of ["KEYS *", "CONFIG RESETSTAT", "CONFIG REWRITE", "SLAVEOF host 6379", "REPLICAOF host 6379", "CLUSTER RESET"]) {
        assert.ok(findConfirmCommand(argsOf(command)), command)
      }
    })

    it("requires confirmation for KEYS", () => {
      assert.ok(findConfirmCommand(argsOf("KEYS *")))
    })

    it("requires confirmation for quoted KEYS (bypass fix)", () => {
      assert.ok(findConfirmCommand(argsOf("\"KEYS\" *")))
    })

    it("requires confirmation for CLUSTER RESET", () => {
      assert.ok(findConfirmCommand(argsOf("CLUSTER RESET")))
    })

    it("requires confirmation for quoted CLUSTER RESET", () => {
      assert.ok(findConfirmCommand(argsOf("\"CLUSTER\" \"RESET\"")))
    })

    it("does not confirm normal commands", () => {
      assert.strictEqual(findConfirmCommand(argsOf("GET mykey")), undefined)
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
        assert.deepStrictEqual(parseCommandArgs(input), { ok: true, args: expected })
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
        assert.deepStrictEqual(parseCommandArgs(input), { ok: false, error: "Invalid argument(s)" })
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
})
