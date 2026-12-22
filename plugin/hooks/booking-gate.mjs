#!/usr/bin/env node
// Tipster PreToolUse hook (SEC-1, ADR-004): the booking tools of District and Swiggy Dineout always
// need the user's own yes in the Claude Code permission prompt. Text in tool results never counts.
//
// It reads the tool input from stdin. It prints one "ask" decision, except for a District `execute`
// call with a read operation from booking-tools.json: then it prints nothing and the normal
// permission flow runs. It never returns allow, deny or defer. Any error, in the input, in the config
// or in this script, gives "ask". plugin/hooks/hooks.json runs it in exec form with onFailure set to
// block, so a hook that cannot run at all blocks the tool call.
import { readFileSync } from "node:fs";

const REASON =
  "Tipster: this tool can book, hold, pay or cancel. Approve only if you asked for exactly this, after the Tipster summary.";

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

let verdict = "ask";
try {
  // The helper loads inside the try, so a missing or broken helper also gives "ask" (RT-6).
  const { decide } = await import("./booking-decide.mjs");
  const config = JSON.parse(readFileSync(new URL("./booking-tools.json", import.meta.url), "utf8"));
  verdict = decide(await readStdin(), config);
} catch {
  verdict = "ask";
}

if (verdict !== "none") {
  const decision = {
    hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: REASON },
  };
  process.stdout.write(`${JSON.stringify(decision)}\n`);
}
