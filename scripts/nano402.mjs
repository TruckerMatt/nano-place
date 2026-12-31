// src/nano402 is an unmodified copy of files from the nano402 repository.
//   node scripts/nano402.mjs check [dir]          fails when the copy differs from its manifest
//   node scripts/nano402.mjs sync <nano402> [rev] replaces the copy with the files of a commit
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "nano402");
const MANIFEST = "manifest.json";
const FILES = [
  "blake2b.ts",
  "challenge.ts",
  "ledger-do.ts",
  "middleware.ts",
  "rpc.ts",
  "session.ts",
  "sessions-routes.ts",
  "settlement.ts",
  "widget.ts",
  "ws-listener.ts",
  "x402.ts",
];

// Git may check files out with CRLF, which is not an edit.
const normalize = (text) => text.replaceAll("\r\n", "\n");
const hash = (text) => createHash("sha256").update(normalize(text)).digest("hex");

function check(dir) {
  const { commit, files } = JSON.parse(readFileSync(join(dir, MANIFEST), "utf8"));
  const present = readdirSync(dir).filter((name) => name !== MANIFEST);
  const problems = [
    ...present.filter((name) => !files[name]).map((name) => `${name}: not part of the copy`),
    ...Object.keys(files).flatMap((name) => {
      if (!present.includes(name)) return [`${name}: missing`];
      return hash(readFileSync(join(dir, name), "utf8")) === files[name] ? [] : [`${name}: edited`];
    }),
  ];
  if (problems.length > 0) {
    console.error(`src/nano402 differs from nano402 commit ${commit}:\n  ${problems.join("\n  ")}`);
    console.error("Change nano402 instead, then run: node scripts/nano402.mjs sync <path to nano402>");
    process.exit(1);
  }
  console.log(`src/nano402 matches nano402 commit ${commit}.`);
}

function sync(repo, rev = "HEAD") {
  const git = (...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" });
  const commit = git("rev-parse", "--verify", `${rev}^{commit}`).trim();
  const contents = FILES.map((name) => [name, normalize(git("show", `${commit}:src/${name}`))]);
  rmSync(DIR, { recursive: true, force: true });
  mkdirSync(DIR, { recursive: true });
  for (const [name, text] of contents) writeFileSync(join(DIR, name), text);
  const files = Object.fromEntries(contents.map(([name, text]) => [name, hash(text)]));
  const manifest = { source: "https://github.com/TruckerMatt/nano402", commit, files };
  writeFileSync(join(DIR, MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`);
  check(DIR);
}

const [command, target, rev] = process.argv.slice(2);
if (command === "check") check(target ?? DIR);
else if (command === "sync" && target) sync(target, rev);
else {
  console.error("Usage: node scripts/nano402.mjs check [dir] | sync <path to nano402> [rev]");
  process.exit(2);
}
