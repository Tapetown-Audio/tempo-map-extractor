import { cpSync, rmSync, existsSync, mkdirSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "..");
const coreSrc = resolve(repoRoot, "packages/core/src");
const targetCoreDir = resolve(__dirname, "public/core");

if (!existsSync(coreSrc)) {
  throw new Error(`Missing tempo-map-extractor core source directory: ${coreSrc}`);
}

rmSync(targetCoreDir, { recursive: true, force: true });
mkdirSync(targetCoreDir, { recursive: true });
cpSync(coreSrc, targetCoreDir, {
  recursive: true,
  filter: (src) => !src.endsWith(".d.ts"),
});

console.log(`Synced @tapetown-audio/tempo-map-extractor ESM modules -> ${targetCoreDir}`);
