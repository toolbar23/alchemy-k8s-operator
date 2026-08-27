import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import process from "node:process";

const arguments_ = process.argv.slice(2);
const unknownArguments = arguments_.filter(
  (argument) => argument !== "--dry-run",
);
if (unknownArguments.length > 0) {
  throw new Error(`Unknown arguments: ${unknownArguments.join(", ")}`);
}

const dryRun = arguments_.includes("--dry-run");
const manifest = JSON.parse(readFileSync("package.json", "utf8")) as {
  name?: unknown;
  version?: unknown;
};
if (typeof manifest.name !== "string" || manifest.name === "") {
  throw new Error("package.json must contain a non-empty package name");
}
if (typeof manifest.version !== "string" || manifest.version === "") {
  throw new Error("package.json must contain a non-empty package version");
}

const tag = manifest.version.includes("-") ? "next" : "latest";
if (!dryRun) {
  const workingCopyChanges = execFileSync(
    "jj",
    ["diff", "--summary", "-r", "@"],
    { encoding: "utf8" },
  ).trim();
  if (workingCopyChanges !== "") {
    throw new Error(
      "The JJ working copy must be empty. Finish the release revision and run jj new first.",
    );
  }

  const publishedVersion = spawnSync(
    "npm",
    ["view", `${manifest.name}@${manifest.version}`, "version"],
    { encoding: "utf8" },
  );
  if (publishedVersion.error !== undefined) throw publishedVersion.error;
  if (publishedVersion.status === 0) {
    throw new Error(`${manifest.name}@${manifest.version} is already published`);
  }
  const versionError = `${publishedVersion.stdout}${publishedVersion.stderr}`;
  if (!versionError.includes("E404")) {
    throw new Error(
      `Could not check ${manifest.name}@${manifest.version}:\n${versionError}`,
    );
  }
}

console.log(
  `${dryRun ? "Previewing" : "Publishing"} ${manifest.name}@${manifest.version} with tag ${tag}`,
);
execFileSync(
  "npm",
  [
    "publish",
    ".",
    "--access",
    "public",
    "--tag",
    tag,
    "--provenance=false",
    ...(dryRun ? ["--dry-run"] : []),
  ],
  { stdio: "inherit" },
);
