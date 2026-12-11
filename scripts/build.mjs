import * as fs from "node:fs";
import * as path from "node:path";
import { stripTypeScriptTypes } from "node:module";

const rootDir = path.resolve(import.meta.dirname, "..");

function ensureCleanDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
}

function transpileTs(tsSource, rewriteImports) {
  const stripped = stripTypeScriptTypes(tsSource, { mode: "strip" });
  return rewriteImports(stripped);
}

function buildCore() {
  const coreSrcDir = path.join(rootDir, "packages", "core", "src");
  const coreDistDir = path.join(rootDir, "packages", "core", "dist");
  ensureCleanDir(coreDistDir);

  const outputs = new Map();
  for (const entry of fs.readdirSync(coreSrcDir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".ts")) continue;
    const srcPath = path.join(coreSrcDir, entry.name);
    const outName = entry.name.replace(/\.ts$/, ".js");
    const tsCode = fs.readFileSync(srcPath, "utf-8");
    const jsCode = transpileTs(tsCode, (code) =>
      code.replace(/(from\s+["']\.\/[^"']+)\.ts(["'])/g, "$1.js$2")
    );
    fs.writeFileSync(path.join(coreDistDir, outName), jsCode, "utf-8");
    outputs.set(outName, jsCode);
  }
  return outputs;
}

function buildPluginPackage(pkgName, coreOutputs) {
  const pkgSrcDir = path.join(rootDir, "packages", pkgName, "src");
  const pkgDistDir = path.join(rootDir, "packages", pkgName, "dist");
  const pkgCoreDistDir = path.join(pkgDistDir, "core");

  ensureCleanDir(pkgDistDir);
  fs.mkdirSync(pkgCoreDistDir, { recursive: true });

  for (const [fileName, jsCode] of coreOutputs.entries()) {
    fs.writeFileSync(path.join(pkgCoreDistDir, fileName), jsCode, "utf-8");
  }

  for (const entry of fs.readdirSync(pkgSrcDir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".ts")) continue;
    const srcPath = path.join(pkgSrcDir, entry.name);
    const tsCode = fs.readFileSync(srcPath, "utf-8");
    const jsCode = transpileTs(tsCode, (code) =>
      code
        .replace(/(from\s+["'])\.\.\/\.\.\/core\/src\/([^"']+)\.ts(["'])/g, "$1./core/$2.js$3")
        .replace(/(from\s+["']\.\/[^"']+)\.ts(["'])/g, "$1.js$2")
    );
    // Skip empty type-only files such as types.ts
    if (jsCode.trim().length === 0) continue;
    const outName = entry.name.replace(/\.ts$/, ".js");
    fs.writeFileSync(path.join(pkgDistDir, outName), jsCode, "utf-8");
  }
}

const coreOutputs = buildCore();
buildPluginPackage("pi-word-mask", coreOutputs);
buildPluginPackage("dsh-word-mask", coreOutputs);

console.log("[word-mask] build complete: packages/core, packages/pi-word-mask, packages/dsh-word-mask");
