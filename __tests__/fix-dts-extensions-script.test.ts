import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach } from "vitest";
// @ts-expect-error plain .mjs build script, no declarations
import { rewriteDts, withExtension } from "../scripts/fix-dts-extensions.mjs";

// #1272: nodenext consumers reject extensionless relative specifiers in dist/**/*.d.ts.
describe("fix-dts-extensions", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "dts-ext-"));
    mkdirSync(join(dir, "sub"));
    writeFileSync(join(dir, "types.d.ts"), "export type A = 1;\n");
    writeFileSync(join(dir, "sub", "index.d.ts"), "export type B = 2;\n");
    writeFileSync(join(dir, "index.d.ts"), "export type C = 3;\n");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("adds .js to file, directory and parent-directory specifiers", () => {
    const f = join(dir, "sub", "x.d.ts");
    expect(withExtension(f, "../types")).toBe("../types.js");
    expect(withExtension(f, ".")).toBe("./index.js");
    expect(withExtension(f, "..")).toBe("../index.js");
    expect(withExtension(join(dir, "y.d.ts"), "./sub")).toBe("./sub/index.js");
  });

  it("rewrites from, import() and side-effect imports, and leaves the rest alone", () => {
    const f = join(dir, "y.d.ts");
    writeFileSync(
      f,
      [
        'export * from "./types";',
        'export { type B } from "./sub";',
        'declare const a: import("./types").A;',
        'import "./types";',
        'import type { Z } from "node:fs";',
        'export * from "./types.js";',
      ].join("\n"),
    );
    expect(rewriteDts(f)).toBe(true);
    expect(readFileSync(f, "utf8")).toBe(
      [
        'export * from "./types.js";',
        'export { type B } from "./sub/index.js";',
        'declare const a: import("./types.js").A;',
        'import "./types.js";',
        'import type { Z } from "node:fs";',
        'export * from "./types.js";',
      ].join("\n"),
    );
    expect(rewriteDts(f)).toBe(false);
  });

  it("fails loudly on a specifier that resolves to nothing", () => {
    expect(() => withExtension(join(dir, "y.d.ts"), "./missing")).toThrow(/cannot resolve/);
  });
});
