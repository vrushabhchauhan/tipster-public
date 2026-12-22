// Preload for the old-Node test. `node --import <this file> bundle.mjs` makes
// process.versions.node report FAKE_NODE_VERSION, so the bundle's entry stub
// sees an old Node.js without an old Node.js install.
const fake = process.env.FAKE_NODE_VERSION;
if (fake) {
  Object.defineProperty(process, "versions", {
    value: { ...process.versions, node: fake },
  });
}
