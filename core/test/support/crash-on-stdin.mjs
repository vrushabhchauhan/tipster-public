// Preload for the startup-crash test. `node --import <this file> bundle.mjs` makes a
// read of process.stdin throw an Error whose message holds CRASH_MESSAGE. The server
// reads process.stdin only when it builds its stdio transport, after the entry stub
// loads it, so the error reaches the stub's catch block like a real start failure.
const message = process.env.CRASH_MESSAGE;
if (message) {
  // Node reads every property of `process` once, when it first builds the ESM view of
  // "node:process". Build that view now, so the throwing getter below is not read then.
  await import("node:process");
  Object.defineProperty(process, "stdin", {
    configurable: true,
    get() {
      throw new Error(message);
    },
  });
}
