import { cpSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");
const srcAssets = resolve(root, "src", "client");
const dstAssets = resolve(root, "dist", "client");

mkdirSync(dstAssets, { recursive: true });
cpSync(srcAssets, dstAssets, { recursive: true });

cpSync(resolve(root,'node_modules/katex/dist'),resolve(dstAssets,'katex'),{recursive:true});
