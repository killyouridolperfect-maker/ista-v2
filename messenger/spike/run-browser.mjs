// Bundles the spike with esbuild and runs it in the pre-installed Chromium via Playwright.
// Usage: node run-browser.mjs <ciphersuite-name> [groupSize]
import { build } from "esbuild";
import { createServer } from "node:http";
import { readFile, mkdtemp, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, extname } from "node:path";

const [, , cs = "MLS_256_XWING_CHACHA20POLY1305_SHA256_Ed25519", n = "50"] = process.argv;
const { chromium } = createRequire(import.meta.url)("playwright"); // pre-installed; do not npm install it

const out = await mkdtemp(join(tmpdir(), "mitsu-spike-"));
await writeFile(join(out, "entry.mjs"),
  `import * as mls from ${JSON.stringify(new URL("./node_modules/ts-mls/dist/src/index.js", import.meta.url).pathname)};\n` +
  `import { runSpike } from ${JSON.stringify(new URL("./mls-flows.mjs", import.meta.url).pathname)};\n` +
  `window.__result = runSpike(mls, ${JSON.stringify(cs)}, ${Number(n)});\n`);
await build({ entryPoints: [join(out, "entry.mjs")], bundle: true, splitting: true, format: "esm", outdir: join(out, "dist"), logLevel: "error" });
await writeFile(join(out, "dist", "index.html"), `<!doctype html><script type="module" src="./entry.js"></script>`);

const server = createServer(async (req, res) => {
  try {
    const path = join(out, "dist", req.url === "/" ? "index.html" : req.url.slice(1));
    res.writeHead(200, { "content-type": extname(path) === ".html" ? "text/html" : "text/javascript" });
    res.end(await readFile(path));
  } catch { res.writeHead(404).end(); }
}).listen(0, "127.0.0.1");
await new Promise((r) => server.once("listening", r));

const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  await page.goto(`http://localhost:${server.address().port}/`);
  await page.waitForFunction(() => window.__result !== undefined);
  const result = await page.evaluate(async () => ({ ...(await window.__result), runtime: navigator.userAgent, secureContext: isSecureContext }));
  console.log(JSON.stringify(result, null, 2));
  process.exitCode = result.allPassed ? 0 : 1;
} finally {
  await browser.close();
  server.close();
}
