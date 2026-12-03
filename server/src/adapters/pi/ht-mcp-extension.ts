/**
 * Loaded by pi with `-e` for a Harness Team member (never installed into pi's own folders). It only tells pi where this
 * session's Harness Team MCP servers are (Team tools, Harness Team's browser): pi registers them for this session alone,
 * with its own MCP support, writes nothing, and keeps nothing after the process ends. No other behavior is added.
 *
 * HT_PI_MCP_SERVERS: JSON [{ "name": "harness_team", "url": "http://127.0.0.1:…/team-mcp/<token>" }, …]. It is removed
 * from the environment once read, so the commands pi runs do not inherit the member's token.
 */
export default function htMcp(pi: { registerMcpServer(name: string, config: Record<string, unknown>): void }): void {
  const raw = process.env.HT_PI_MCP_SERVERS;
  delete process.env.HT_PI_MCP_SERVERS;
  let servers: unknown = [];
  try {
    servers = JSON.parse(raw ?? '[]');
  } catch {
    return;
  }
  if (!Array.isArray(servers)) return;
  for (const s of servers) {
    if (!s || typeof s.name !== 'string' || typeof s.url !== 'string') continue;
    // Direct: declared to the model like a built-in tool (a handful of tools, used often), not found through code.
    pi.registerMcpServer(s.name, { url: s.url, exposure: 'direct', ...(typeof s.description === 'string' ? { description: s.description } : {}) });
  }
}
