/* Deployment gate for a deliberately build-free site: every local module the
   shell can reach must exist and have a Vercel rewrite, and the compiler must
   stay data-driven. */

import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const staticDir = join(root, "static");
const config = JSON.parse(readFileSync(join(root, "vercel.json"), "utf8"));
const rewrites = new Map(config.rewrites.map((rule) => [rule.source, rule.destination]));
const errors = [];

function walk(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...walk(path));
    else out.push(path);
  }
  return out;
}

const files = walk(staticDir).filter((file) => file.endsWith(".js"));
for (const file of files) {
  try {
    execFileSync(process.execPath, ["--check", file], { stdio: "pipe" });
  } catch (err) {
    errors.push(`${relative(root, file)}: syntax error\n${err.stderr?.toString() || err.message}`);
  }
}

for (const [source, destination] of rewrites) {
  const target = join(root, destination.replace(/^\//, ""));
  if (!statSync(target, { throwIfNoEntry: false })?.isFile()) {
    errors.push(`rewrite ${source} -> ${destination} points at a missing file`);
  }
}

const importPattern = /(?:import|export)\s+(?:[^"']*?\sfrom\s+)?["']([^"']+)["']/g;
const visited = new Set();
const queue = [join(staticDir, "app.js")];
while (queue.length) {
  const file = queue.pop();
  if (visited.has(file)) continue;
  visited.add(file);
  const source = readFileSync(file, "utf8");
  for (const match of source.matchAll(importPattern)) {
    const spec = match[1];
    if (!spec.startsWith(".")) continue;
    const target = resolve(dirname(file), spec);
    if (!statSync(target, { throwIfNoEntry: false })?.isFile()) {
      errors.push(`${relative(root, file)} imports missing ${spec}`);
      continue;
    }
    const served = `/${relative(staticDir, target).split(sep).join("/")}`;
    if (!rewrites.has(served)) {
      errors.push(`${relative(root, file)} imports ${served} with no Vercel rewrite`);
    } else if (rewrites.get(served) !== `/static${served}`) {
      errors.push(`${served} should rewrite to /static${served}`);
    }
    queue.push(target);
  }
}

const compiler = readFileSync(join(staticDir, "compiler.js"), "utf8");
for (const needle of ["eval(", "new Function", "innerHTML", "document.write"]) {
  if (compiler.includes(needle)) errors.push(`compiler.js contains ${needle}`);
}

/* app.js is not in jsconfig, so guard it separately against references to
   names it never declares — those throw ReferenceError only at interaction
   time (e.g. a hand gesture or Generate), long after the page loads. */
const tscFlags = [
  "--noEmit", "--allowJs", "--checkJs", "--target", "ES2022",
  "--module", "ESNext", "--moduleResolution", "Bundler", "--skipLibCheck",
];
let tscOut = "";
try {
  execFileSync(process.execPath, [join(root, "node_modules/typescript/bin/tsc"), ...tscFlags, join(staticDir, "app.js")], { stdio: "pipe" });
} catch (err) {
  tscOut = `${err.stdout || ""}${err.stderr || ""}`;
}
for (const line of tscOut.split("\n")) {
  if (line.includes("TS2304")) errors.push(`app.js references an undefined name: ${line.trim()}`);
}

const index = readFileSync(join(staticDir, "index.html"), "utf8");
if (!index.includes('src="/app.js"')) errors.push("index.html does not load /app.js");
for (const needle of ["opt-stark", "opt-audio", "btn-mic", "btn-voice-patch", "opt-hand-hz"]) {
  if (!index.includes(`id="${needle}"`)) errors.push(`index.html is missing #${needle}`);
}

if (errors.length) {
  console.error(`build gate failed (${errors.length})`);
  for (const error of errors) console.error(`- ${error}`);
  process.exit(1);
}
console.log(`build gate ok: ${files.length} modules parse, ${rewrites.size} rewrites resolve, module graph closed`);
