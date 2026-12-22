// Preload for the killed-holder test. `node --import <this file> bundle.mjs` makes the rename onto
// the trip file named by HOLD_RENAME_OF (for example `trp_abc.json`) never settle. The store does that
// rename while it holds the trip lock, so the process keeps the lock until it is killed. When that
// rename is called, the preload first writes the marker file named by HOLD_RENAME_MARKER, so the test
// knows that the save got there. Every other rename (backups, other trips) runs as usual.
import { writeFileSync } from "node:fs";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";

const held = process.env.HOLD_RENAME_OF;
if (held) {
  const { rename } = fs;
  fs.rename = (from, to) => {
    if (path.basename(String(to)) !== held) {
      return rename(from, to);
    }
    writeFileSync(process.env.HOLD_RENAME_MARKER, "held");
    return new Promise(() => undefined);
  };
  // The bundle uses the ESM exports of node:fs/promises. This call copies the change to them.
  syncBuiltinESMExports();
}
