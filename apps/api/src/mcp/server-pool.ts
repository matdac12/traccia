/** Idle servers kept per key: enough for a few parallel agents. */
export const MAX_IDLE_SERVERS = 4;

/**
 * Reuses built MCP servers between requests. A request `acquire`s a server
 * for itself alone (an idle one, or a new build) and `release`s it once its
 * response is done; a server never serves two requests at once. Each key
 * keeps at most `maxIdle` idle servers, so memory stays bounded however
 * bursty the traffic. A request that fails is simply not released.
 *
 * A reused server still holds what the last `initialize` told it (client
 * capabilities and version). Requests are stateless, so tools must never
 * read those: they may belong to another client.
 */
export function createServerPool<S>(
  build: (key: string) => S,
  maxIdle = MAX_IDLE_SERVERS,
) {
  const idle = new Map<string, S[]>();
  return {
    acquire(key: string): S {
      return idle.get(key)?.pop() ?? build(key);
    },
    release(key: string, server: S): void {
      const list = idle.get(key) ?? [];
      if (list.length >= maxIdle) return;
      list.push(server);
      idle.set(key, list);
    },
  };
}
