import { describe, it } from "node:test"
import assert from "node:assert"
import { PROFILE_KEY_SEPARATOR, allOwnerStates, getOwnerState, identityOf, ownerOf } from "../owner"
import { clientProfileOf, profileKeyOf } from "../client-profile"
import type { ConnectionDetails } from "../actions/connection"

const base: ConnectionDetails = {
  host: "127.0.0.1",
  port: "6379",
  tls: false,
  verifyTlsCertificate: false,
  endpointType: "node",
  db: 0,
}

describe("identityOf", () => {
  it("keys password auth by username", () => {
    assert.strictEqual(identityOf({ ...base, username: "alice", password: "pw" }), "password~alice")
  })

  it("uses default when the username is empty or absent", () => {
    assert.strictEqual(identityOf({ ...base, username: "", password: "pw" }), "password~default")
    assert.strictEqual(identityOf({ ...base, password: "pw" }), "password~default")
  })

  // Without a password Glide sends no credentials, so the connection runs as `default`
  // whatever username was typed. Naming a user must not give access to that user's client.
  it("uses default when there is no password, even with a username", () => {
    assert.strictEqual(identityOf({ ...base, username: "admin_user" }), "password~default")
    assert.strictEqual(identityOf({ ...base, username: "admin_user", password: "" }), "password~default")
  })

  it("does not ignore case in the username", () => {
    assert.notStrictEqual(
      identityOf({ ...base, username: "Alice", password: "pw" }),
      identityOf({ ...base, username: "alice", password: "pw" }),
    )
  })

  it("keys ElastiCache IAM by region, replication group and username", () => {
    assert.strictEqual(
      identityOf({ ...base, authType: "iam", username: "iam-user", awsRegion: "us-east-1", awsReplicationGroupId: "my-rg" }),
      "iam~us-east-1~my-rg~iam-user",
    )
  })

  it("keys GCP IAM as default", () => {
    assert.strictEqual(identityOf({ ...base, authType: "gcp-iam", username: "ignored" }), "gcp-iam~default")
  })

  it("does not depend on the password value", () => {
    assert.strictEqual(
      identityOf({ ...base, username: "alice", password: "one" }),
      identityOf({ ...base, username: "alice", password: "two" }),
    )
  })
})

describe("ownerOf", () => {
  const ep = { host: "cache.internal", port: 6379 }
  const plain = clientProfileOf({ tls: false, verifyTlsCertificate: false })
  const plainKey = profileKeyOf(plain)

  it("is the identity on one endpoint with one client profile", () => {
    assert.strictEqual(ownerOf({ ...base, username: "alice", password: "pw" }, ep, plain), `password~alice@cache.internal:6379#${plainKey}`)
    assert.strictEqual(
      ownerOf({ ...base, authType: "iam", username: "u", awsRegion: "r", awsReplicationGroupId: "g" }, ep, plain),
      `iam~r~g~u@cache.internal:6379#${plainKey}`,
    )
    assert.strictEqual(ownerOf({ ...base, authType: "gcp-iam" }, ep, plain), `gcp-iam~default@cache.internal:6379#${plainKey}`)
  })

  // The same username on two servers is two owners.
  it("separates the same identity on different endpoints", () => {
    const details = { ...base, username: "default", password: "pw" }
    assert.notStrictEqual(ownerOf(details, ep, plain), ownerOf(details, { host: "6.6.6.6", port: 6379 }, plain))
    assert.notStrictEqual(ownerOf(details, ep, plain), ownerOf(details, { host: "cache.internal", port: 6380 }, plain))
  })

  // A `#` in a username must not move the profile key.
  it("puts the profile key after the last separator, whatever the username holds", () => {
    const key = ownerOf({ ...base, username: "a#b", password: "pw" }, ep, plain)
    assert.strictEqual(key.slice(key.lastIndexOf(PROFILE_KEY_SEPARATOR) + 1), plainKey)
    const state = getOwnerState(key)
    assert.strictEqual(state.identity, "password~a#b")
    assert.deepStrictEqual(state.seed, ep)
    assert.strictEqual(state.profileKey, plainKey)
  })

  // #644: a connect that verifies certificates must not get a client without verification.
  it("separates plaintext, verified TLS and unverified TLS on the same identity and endpoint", () => {
    const details = { ...base, username: "alice", password: "pw" }
    const keys = [
      clientProfileOf({ tls: false, verifyTlsCertificate: false }),
      clientProfileOf({ tls: true, verifyTlsCertificate: true }),
      clientProfileOf({ tls: true, verifyTlsCertificate: false }),
    ].map((profile) => ownerOf(details, ep, profile))
    assert.strictEqual(new Set(keys).size, 3)
  })
})

/** Run `fn` with no `VALKEY_CA_CERT_PATH`, then restore the value it had before. */
const withoutServerCa = async <T>(fn: () => T | Promise<T>): Promise<T> => {
  const prior = process.env.VALKEY_CA_CERT_PATH
  delete process.env.VALKEY_CA_CERT_PATH
  try {
    return await fn()
  } finally {
    if (prior !== undefined) process.env.VALKEY_CA_CERT_PATH = prior
  }
}

describe("clientProfileOf", () => {
  it("drops the settings that have no effect, so equal clients get one profile", async () => {
    const plain = clientProfileOf({ tls: false, verifyTlsCertificate: false }, "/ca.pem")
    assert.deepStrictEqual(plain, { useTLS: false, verifyTlsCertificate: false })
    assert.deepStrictEqual(clientProfileOf({ tls: false, verifyTlsCertificate: true }, "/ca.pem"), plain)
    assert.deepStrictEqual(
      clientProfileOf({ tls: true, verifyTlsCertificate: false }, "/ca.pem"),
      { useTLS: true, verifyTlsCertificate: false },
    )
    assert.deepStrictEqual(
      clientProfileOf({ tls: true, verifyTlsCertificate: true }, "/ca.pem"),
      { useTLS: true, verifyTlsCertificate: true, caCertPath: "/ca.pem" },
    )
    // No CA file: the default parameter reads VALKEY_CA_CERT_PATH, so clear it.
    await withoutServerCa(() => assert.deepStrictEqual(
      clientProfileOf({ tls: true, verifyTlsCertificate: true }),
      { useTLS: true, verifyTlsCertificate: true },
    ))
  })

  it("takes the CA file from VALKEY_CA_CERT_PATH by default", () => {
    const prior = process.env.VALKEY_CA_CERT_PATH
    process.env.VALKEY_CA_CERT_PATH = "/env-ca.pem"
    try {
      assert.strictEqual(clientProfileOf({ tls: true, verifyTlsCertificate: true }).caCertPath, "/env-ca.pem")
    } finally {
      if (prior === undefined) delete process.env.VALKEY_CA_CERT_PATH
      else process.env.VALKEY_CA_CERT_PATH = prior
    }
  })
})

describe("profileKeyOf", () => {
  it("is 16 hex characters, and does not depend on the field order", () => {
    const key = profileKeyOf({ useTLS: true, verifyTlsCertificate: true, caCertPath: "/ca.pem" })
    assert.match(key, /^[0-9a-f]{16}$/)
    assert.strictEqual(profileKeyOf({ caCertPath: "/ca.pem", verifyTlsCertificate: true, useTLS: true }), key)
  })

  it("changes when any field changes", () => {
    const keys = [
      { useTLS: false, verifyTlsCertificate: false },
      { useTLS: true, verifyTlsCertificate: false },
      { useTLS: true, verifyTlsCertificate: true },
      { useTLS: true, verifyTlsCertificate: true, caCertPath: "/a.pem" },
      { useTLS: true, verifyTlsCertificate: true, caCertPath: "/b.pem" },
    ].map(profileKeyOf)
    assert.strictEqual(new Set(keys).size, keys.length)
  })
})

describe("getOwnerState", () => {
  it("records identity, seed, profile key and record scope", () => {
    const ep = { host: "10.0.0.5", port: 7001 }
    const profile = clientProfileOf({ tls: true, verifyTlsCertificate: true }, undefined)
    const key = profileKeyOf(profile)
    const state = getOwnerState({ ...base, username: "alice", password: "pw" }, ep, profile)
    assert.strictEqual(state.ownerKey, `password~alice@10.0.0.5:7001#${key}`)
    assert.strictEqual(state.identity, "password~alice")
    assert.deepStrictEqual(state.seed, ep)
    assert.strictEqual(state.profileKey, key)
    assert.strictEqual(state.recordScope, `password~alice#${key}`)
    assert.strictEqual(getOwnerState({ ...base, username: "alice", password: "other" }, ep, profile), state)
  })

  it("gives another client profile another owner and another record scope", () => {
    const ep = { host: "10.0.0.6", port: 7001 }
    const details = { ...base, username: "alice", password: "pw" }
    const verified = getOwnerState(details, ep, clientProfileOf({ tls: true, verifyTlsCertificate: true }))
    const unverified = getOwnerState(details, ep, clientProfileOf({ tls: true, verifyTlsCertificate: false }))
    assert.notStrictEqual(verified, unverified)
    assert.notStrictEqual(verified.clients, unverified.clients)
    assert.strictEqual(verified.identity, unverified.identity)
    assert.notStrictEqual(verified.recordScope, unverified.recordScope)
  })

  it("reads the parts of a raw key in the test form", () => {
    const state = getOwnerState("password~raw@h:6379#0123456789abcdef")
    assert.strictEqual(state.identity, "password~raw")
    assert.deepStrictEqual(state.seed, { host: "h", port: 6379 })
    assert.strictEqual(state.profileKey, "0123456789abcdef")
    assert.strictEqual(state.recordScope, "password~raw#0123456789abcdef")
    const bare = getOwnerState("password~bare@h:6379")
    assert.strictEqual(bare.profileKey, undefined)
    assert.strictEqual(bare.recordScope, "password~bare")
  })
})

describe("owner state registry", () => {
  it("gives each owner its own maps and reuses them", () => {
    const a = getOwnerState("password~a-test")
    const b = getOwnerState("password~b-test")
    assert.notStrictEqual(a.clients, b.clients)
    assert.strictEqual(getOwnerState("password~a-test"), a)
    assert.ok(allOwnerStates().includes(a) && allOwnerStates().includes(b))
  })
})

describe("owner state holds no collector or password state", () => {
  it("has no clusterCredentials, metricsServerMap, collectorKeys or clusterNodesRegistry", () => {
    const state = getOwnerState("password~shape-test@h:6379") as unknown as Record<string, unknown>
    for (const field of ["clusterCredentials", "metricsServerMap", "collectorKeys", "clusterNodesRegistry", "env"]) {
      assert.ok(!(field in state), field)
    }
  })
})
