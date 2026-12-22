#!/usr/bin/env node
// Tipster PreToolUse hook (M1-CEO-8, like SEC-1): trip_delete and trip_export always need the
// user's own yes in the Claude Code permission prompt. Text in tool results never counts.
//
// It prints one fixed decision, "ask", and exits 0. It reads no input, no file and no
// environment value, so no tool input can change the decision. It never returns allow, deny or defer.
// plugin/hooks/hooks.json runs it in exec form (no shell) with onFailure set to block, so a hook
// that cannot run blocks the tool call.

const decision = {
  hookSpecificOutput: {
    hookEventName: "PreToolUse",
    permissionDecision: "ask",
    permissionDecisionReason:
      "Tipster: deleting a trip or writing an export file needs your yes. Approve only if you asked for this yourself.",
  },
};

process.stdout.write(`${JSON.stringify(decision)}\n`);
