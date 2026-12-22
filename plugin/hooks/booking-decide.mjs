// Tipster booking gate (SEC-1, ADR-004 rule 3): the decision, as a pure function so tests can fuzz it.
//
// Input: the raw text that Claude Code sends to a PreToolUse hook on stdin, and the config of
// booking-tools.json. Output: "ask", or "none" when the call is a District read.
//
// "none" means: this hook gives no decision, and the normal permission flow runs. The hook never
// returns allow, deny or defer. "none" happens in one case only. The tool name has the form
// `mcp__<server>__execute`, where <server> has no "__" and, in lower case, contains the
// `server_contains` text of a read gate (for District: "district"), and `tool_input.operation` is a
// string that equals one entry of that gate's read operations. Every other input gives "ask", also
// an input that does not parse and a config that is not what this function expects.

/** The decision for one hook input. */
export function decide(raw, config) {
  try {
    const input = JSON.parse(raw);
    const name = input?.tool_name;
    const operation = input?.tool_input?.operation;
    if (typeof name !== "string" || typeof operation !== "string") return "ask";
    // The server is the part between "mcp__" and the first "__". The tool is the rest, exactly.
    const parts = /^mcp__(.+?)__(.+)$/s.exec(name);
    if (parts === null) return "ask";
    const server = parts[1].toLowerCase();
    for (const gate of config.read_gates) {
      if (parts[2] === gate.tool && server.includes(gate.server_contains) && gate.operations.includes(operation)) return "none";
    }
    return "ask";
  } catch {
    return "ask";
  }
}
