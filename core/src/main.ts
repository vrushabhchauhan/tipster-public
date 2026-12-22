// Bundle entry stub. It checks the Node.js version first and loads the server only
// after that check, with a dynamic import() (ADR-001). Keep static imports here to
// node-check.ts only: anything else could fail on an old Node.js before the check.
import { start } from "./node-check.js";

void start(
  process.versions.node,
  async () => {
    const { startServer } = await import("./index.js");
    await startServer();
  },
  (line) => process.stderr.write(`${line}\n`),
).then((code) => {
  if (code !== 0) {
    process.exitCode = code;
  }
});
