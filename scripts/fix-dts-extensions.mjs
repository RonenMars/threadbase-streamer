#!/usr/bin/env node
// `tsc -p tsconfig.build.json` keeps the extensionless relative specifiers from
// src/ (`from "./types"`). The package is `"type": "module"`, so a consumer on
// moduleResolution node16/nodenext refuses those and resolves every re-export
// as missing or `any` (#1272). Rewrite each one to the `.js` specifier that
// resolves to its sibling `.d.ts`; bundler resolution accepts both forms.
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SPECIFIER = /(\bfrom\s+|\bimport\s*\(\s*|\bimport\s+)(["'])(\.{1,2}(?:\/[^"']*)?)\2/g;

export function withExtension(dtsFile, spec) {
  if (/\.(?:[cm]?js|json)$/.test(spec)) return spec;
  const target = resolve(dirname(dtsFile), spec);
  if (existsSync(`${target}.d.ts`)) return `${spec}.js`;
  if (existsSync(join(target, "index.d.ts"))) return `${spec.replace(/\/$/, "")}/index.js`;
  throw new Error(`${dtsFile}: cannot resolve "${spec}" to a .d.ts file`);
}

export function rewriteDts(dtsFile) {
  const before = readFileSync(dtsFile, "utf8");
  const after = before.replace(
    SPECIFIER,
    (_m, head, quote, spec) => `${head}${quote}${withExtension(dtsFile, spec)}${quote}`,
  );
  if (after !== before) writeFileSync(dtsFile, after);
  return after !== before;
}

function* walk(dir) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) yield* walk(p);
    else if (p.endsWith(".d.ts")) yield p;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = resolve(process.argv[2] ?? "dist");
  let changed = 0;
  for (const f of walk(root)) if (rewriteDts(f)) changed++;
  console.log(`fix-dts-extensions: rewrote ${changed} declaration files under ${root}`);
}
