import { existsSync, readdirSync, readFileSync, statSync, watch } from "node:fs";
import * as ConfigProvider from "effect/ConfigProvider";

export interface CredentialConfiguration {
  readonly values: Readonly<Record<string, string>>;
  readonly provider: ConfigProvider.ConfigProvider;
  redact(value: string): string;
}

export function loadCredentialConfiguration(
  directory = "/var/run/alchemy-k8s-operator/credentials",
): CredentialConfiguration {
  const values: Record<string, string> = {
    CI: "true",
    ALCHEMY_PROFILE: "operator",
  };
  if (existsSync(directory)) {
    for (const entry of readdirSync(directory)) {
      if (entry.startsWith("..")) continue;
      const path = `${directory}/${entry}`;
      if (statSync(path).isFile()) values[entry] = readFileSync(path, "utf8");
    }
  }
  const secrets = Object.entries(values)
    .filter(([key, value]) => key !== "CI" && key !== "ALCHEMY_PROFILE" && value.length >= 4)
    .map(([, value]) => value)
    .sort((left, right) => right.length - left.length);
  return {
    values,
    provider: ConfigProvider.fromUnknown(values),
    redact: (value) =>
      secrets.reduce(
        (safe, secret) => safe.split(secret).join("[REDACTED]"),
        value,
      ),
  };
}

export function watchCredentialDirectory(
  directory: string,
  onChange: () => void,
  signal: AbortSignal,
): void {
  if (!existsSync(directory)) return;
  let debounce: ReturnType<typeof setTimeout> | undefined;
  const watcher = watch(directory, () => {
    if (debounce) clearTimeout(debounce);
    debounce = setTimeout(onChange, 250);
  });
  const close = () => {
    if (debounce) clearTimeout(debounce);
    watcher.close();
  };
  signal.addEventListener("abort", close, { once: true });
  watcher.on("close", () => signal.removeEventListener("abort", close));
}
