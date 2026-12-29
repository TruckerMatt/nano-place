import { cpSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = join(__dirname, "..");
const webSrc = join(rootDir, "src", "web");
const webDist = join(rootDir, "dist", "web");

mkdirSync(webDist, { recursive: true });

await build({
  entryPoints: [join(webSrc, "app.ts")],
  bundle: true,
  format: "esm",
  target: "es2022",
  minify: true,
  sourcemap: false,
  outfile: join(webDist, "app.js"),
});

for (const file of ["index.html", "styles.css", "_headers"]) {
  cpSync(join(webSrc, file), join(webDist, file));
}

console.log("Built dist/web successfully.");
