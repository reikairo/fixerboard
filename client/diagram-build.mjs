import { readFile, writeFile, rename } from "node:fs/promises";
import { findPackageJSON } from "node:module";
import { dirname, join } from "node:path";

// Serve the self-contained browser distribution. No CDN or dynamic imports.
const root = dirname(findPackageJSON("mermaid", import.meta.url));
const parts = await Promise.all(
  ["LICENSE", "THIRD_PARTY_NOTICES", "dist/mermaid.min.js"].map((file) =>
    readFile(join(root, file), "utf8"),
  ),
);
const renderer = await readFile(
  new URL("renderer.js", import.meta.url),
  "utf8",
);
const out = new URL("../public/diagram.js", import.meta.url);
const temp = new URL(".diagram-" + process.pid + ".tmp", out);
await writeFile(
  temp,
  "/*! " + parts[0] + "\n" + parts[1] + " */\n" + parts[2] + "\n;\n" + renderer,
);
await rename(temp, out);
