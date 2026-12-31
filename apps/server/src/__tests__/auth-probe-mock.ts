/* eslint-disable @typescript-eslint/no-explicit-any */
import { mock } from "node:test"
import { __test__ as probeInternals, type AuthProbe, type AuthProbeOptions } from "../auth-probe"
import type { PeerAddress } from "../auth-limiter"

/** The address a mocked probe reports when `answer` does not choose one: the host when it is an IP, else 10.0.0.1. */
const defaultPeer = (options: AuthProbeOptions): PeerAddress => ({
  address: /^[\d.]+$|:/.test(options.host) ? options.host.replace(/^\[(.*)\]$/, "$1") : "10.0.0.1",
  port: options.port,
})

/**
 * Replace the iovalkey AUTH probe in unit tests. `answer` is called once per
 * probe with the probe's options, inside the failed-AUTH gate, as the real
 * probe sends AUTH. Return an object with the probe's commands (`info`,
 * `customCommand`) and optionally the `peer` address the socket connected to,
 * or throw to make Valkey reject the attempt. `peerOf` chooses the address
 * before the gate runs, as the real socket does. Returns the options of every
 * probe and a function that restores the probe.
 */
export const mockAuthProbe = (
  answer: (options: AuthProbeOptions) => Partial<AuthProbe> | Promise<Partial<AuthProbe>>,
  peerOf: (options: AuthProbeOptions) => PeerAddress = defaultPeer,
): { calls: AuthProbeOptions[]; restore: () => void } => {
  const calls: AuthProbeOptions[] = []
  const original = probeInternals.connect
  probeInternals.connect = async (options, gate) => {
    const peer = peerOf(options)
    let commands: Partial<AuthProbe> = {}
    await gate(peer, async () => {
      calls.push(options)
      commands = await answer(options)
    })
    return {
      peer,
      info: commands.info ?? (async () => "cluster_enabled:0"),
      customCommand: commands.customCommand ?? (async () => []),
      close: mock.fn(),
    } as AuthProbe
  }
  return { calls, restore: () => { probeInternals.connect = original } }
}

/** The error Valkey returns for a wrong password or an unknown user, as iovalkey reports it. */
export const wrongPassReply = (): Error =>
  Object.assign(new Error("WRONGPASS invalid username-password pair or user is disabled."), { name: "ReplyError" }) as any
