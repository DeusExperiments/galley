import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const env = join(root, ".galley-tools", "figkit");
const python = join(
  env,
  process.platform === "win32" ? "Scripts/python.exe" : "bin/python",
);
function run(command, args) {
  const result = spawnSync(command, args, { cwd: root, stdio: "inherit" });
  if (result.error || result.status !== 0) {
    console.error(
      "Galley media setup failed. Install Python 3.10+ and Git, then run npm run setup:media.",
    );
    process.exit(1);
  }
}
if (!existsSync(python))
  run(process.env.GALLEY_SYSTEM_PYTHON || "python3", ["-m", "venv", env]);
const requirements = join(root, "requirements-figkit.txt");
const revision = readFileSync(requirements, "utf8").match(
  /\.git@([a-f0-9]{40})/,
)?.[1];
const installed = spawnSync(
  python,
  [
    "-c",
    "import importlib.metadata,json; print(json.loads(importlib.metadata.distribution('figkit').read_text('direct_url.json'))['vcs_info']['commit_id'])",
  ],
  { encoding: "utf8" },
);
// pip may keep a VCS package with the same version even when its pinned commit changed.
// Reinstall only Figkit in that case, then let the normal install resolve dependencies.
if (revision && installed.stdout?.trim() !== revision)
  run(python, [
    "-m",
    "pip",
    "install",
    "--disable-pip-version-check",
    "--force-reinstall",
    "--no-deps",
    "-r",
    requirements,
  ]);
run(python, [
  "-m",
  "pip",
  "install",
  "--disable-pip-version-check",
  "-r",
  requirements,
]);
console.log("Galley: Figkit and GIF support are ready.");
