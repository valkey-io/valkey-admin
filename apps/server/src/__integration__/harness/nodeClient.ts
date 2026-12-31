import { GlideClient, NodeDiscoveryMode } from "@valkey/valkey-glide"

/**
 * A client for one node of the compose stack, through its published port on
 * the host, as `appuser`.
 *
 * Static discovery sends every command to that node, primary or replica. The
 * default modes need a primary: from a replica port they fail with "No primary
 * node found", because the replica names its primary by an address in the
 * container network, which the host cannot reach.
 */
export const nodeClient = (port: number) => GlideClient.createClient({
  addresses: [{ host: "localhost", port }],
  credentials: { username: "appuser", password: "admin" },
  requestTimeout: 5000,
  nodeDiscoveryMode: NodeDiscoveryMode.Static,
})

/** Run one command on one node, with a new client, and close it. A role change does not reuse a stale connection. */
export const onNode = async <T>(port: number, run: (client: GlideClient) => Promise<T>): Promise<T> => {
  const client = await nodeClient(port)
  try {
    return await run(client)
  } finally {
    client.close()
  }
}
