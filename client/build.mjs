import { readFile, rename, writeFile } from "node:fs/promises";
import { createRequire, findPackageJSON } from "node:module";
import { dirname, join } from "node:path";

const require = createRequire(import.meta.url);
const parserPath = require.resolve("markdown-it/browser");
const licenses = {
  "markdown-it": "LICENSE",
  entities: "LICENSE",
  "linkify-it": "LICENSE",
  mdurl: "LICENSE",
  "punycode.js": "LICENSE-MIT.txt",
  "uc.micro": "LICENSE.txt",
};
const notices = await Promise.all(Object.entries(licenses).map(async ([name, file]) => {
  const directory = dirname(findPackageJSON(name, parserPath));
  const license = await readFile(join(directory, file), "utf8");
  return "/*! " + name + "\n" + license + " */\n";
}));
const parser = await readFile(parserPath, "utf8");
const app = (await Promise.all(["flame.js", "statistics.js", "help.js", "app.js"].map(file =>
  readFile(new URL(file, import.meta.url), "utf8")))).join("\n");
const bundle = new URL("../public/app.js", import.meta.url);
const temporary = new URL("./.app-" + process.pid + ".tmp", bundle);
await writeFile(temporary, notices.join("") + parser.replace(/^\/\/# sourceMappingURL=.*$/m, "") + "\n;\n" + app);
await rename(temporary, bundle);
await import("./diagram-build.mjs");
