import { spawnSync } from "node:child_process";

const packed = spawnSync(
  "npm",
  ["pack", "--dry-run", "--ignore-scripts", "--json", "."],
  { encoding: "utf8" },
);

if (packed.error !== undefined) throw packed.error;
if (packed.status !== 0) {
  throw new Error(`npm pack failed:\n${packed.stdout}${packed.stderr}`);
}

const output = JSON.parse(packed.stdout) as
  | Array<{
      files: Array<{ mode: number; path: string }>;
    }>
  | Record<
      string,
      {
        files: Array<{ mode: number; path: string }>;
      }
    >;
const result = Array.isArray(output)
  ? output[0]
  : Object.values(output)[0];
if (result === undefined) throw new Error("npm pack returned no package");

const files = new Map(result.files.map((file) => [file.path, file]));
for (const required of [
  "package.json",
  "README.md",
  "LICENSE",
  "src/index.ts",
  "src/core.ts",
  "src/alchemy.ts",
  "src/testing.ts",
  "src/cli.ts",
  "bin/alchemy-k8s-operator",
]) {
  if (!files.has(required)) throw new Error(`npm package is missing ${required}`);
}

const unexpected = [...files.keys()].filter(
  (path) =>
    path !== "package.json" &&
    path !== "README.md" &&
    path !== "LICENSE" &&
    path !== "bin/alchemy-k8s-operator" &&
    !path.startsWith("src/"),
);
if (unexpected.length > 0) {
  throw new Error(`npm package contains unexpected files: ${unexpected.join(", ")}`);
}

const cli = files.get("bin/alchemy-k8s-operator");
if (cli === undefined || (cli.mode & 0o111) === 0) {
  throw new Error("npm package CLI is not executable");
}
