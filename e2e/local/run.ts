import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

interface CommandOptions {
  readonly allowFailure?: boolean;
  readonly capture?: boolean;
  readonly env?: Readonly<Record<string, string>>;
  readonly input?: string;
  readonly timeoutMs?: number;
}

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const clusterStack = join(root, "e2e/local/cluster.alchemy.ts");
const installStack = join(root, "e2e/local/install.alchemy.ts");
const operatorConfig = join(root, "e2e/local/echo-operator.config.ts");
const alchemy = join(root, "node_modules/.bin/alchemy");
const suffix = `${process.pid}-${Date.now().toString(36)}`;
const stage = `local-e2e-${suffix}`;
const clusterName = `alchemy-e2e-${suffix}`;
const namespace = "echo-operator-system";
const configMapName = "echo-operator-config";
const configKey = "operator.config.ts";
const resourceName = "echo-e2e";
const suppliedImage = process.env.OPERATOR_E2E_IMAGE?.trim();
const image = suppliedImage || `alchemy-k8s-operator-e2e:${suffix}`;
const cacheImage = "alchemy-k8s-operator-e2e:cache";
const localImage = !suppliedImage;
const temporaryDirectory = mkdtempSync(join(tmpdir(), "alchemy-operator-e2e-"));
const kubeconfigPath = join(temporaryDirectory, "kubeconfig.yaml");

function run(
  command: string,
  arguments_: readonly string[],
  options: CommandOptions = {},
): { status: number; stdout: string } {
  console.info(`$ ${command} ${arguments_.join(" ")}`);
  const result = spawnSync(command, arguments_, {
    cwd: root,
    env: { ...process.env, ...options.env },
    encoding: "utf8",
    input: options.input,
    maxBuffer: 32 * 1024 * 1024,
    timeout: options.timeoutMs ?? 15 * 60_000,
    stdio: options.capture
      ? ["pipe", "pipe", "pipe"]
      : options.input === undefined
        ? "inherit"
        : ["pipe", "inherit", "inherit"],
  });
  if (result.error !== undefined) {
    throw new Error(`Failed to run ${command}: ${result.error.message}`);
  }
  const status = result.status ?? 1;
  const stdout = typeof result.stdout === "string" ? result.stdout : "";
  const stderr = typeof result.stderr === "string" ? result.stderr : "";
  if (status !== 0 && !options.allowFailure) {
    throw new Error(
      `${command} failed with status ${status}${stderr ? `:\n${stderr.trim()}` : ""}`,
    );
  }
  return { status, stdout };
}

function runAlchemy(
  action: "deploy" | "destroy",
  stack: string,
  env: Readonly<Record<string, string>>,
  allowFailure = false,
) {
  const arguments_ = [action, "--stage", stage, "--yes", stack];
  return run(alchemy, arguments_, { allowFailure, env, timeoutMs: 20 * 60_000 });
}

function runKubectl(
  arguments_: readonly string[],
  options: CommandOptions = {},
) {
  const commandArguments = ["--kubeconfig", kubeconfigPath, ...arguments_];
  return run("kubectl", commandArguments, options);
}

function readKubernetesJson(arguments_: readonly string[]): any | undefined {
  const result = runKubectl([...arguments_, "-o", "json"], {
    allowFailure: true,
    capture: true,
  });
  if (result.status !== 0) return undefined;
  return JSON.parse(result.stdout);
}

async function waitUntil(
  description: string,
  check: () => boolean,
  timeoutMs = 90_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      if (check()) return;
    } catch (error) {
      lastError = error;
    }
    await Bun.sleep(1_000);
  }
  throw new Error(`Timed out waiting for ${description}`, { cause: lastError });
}

async function waitForEcho(message: string): Promise<void> {
  await waitUntil(`Echo to become Ready with message '${message}'`, () => {
    const resource = readKubernetesJson([
      "--namespace",
      "default",
      "get",
      "echo",
      resourceName,
    ]);
    const ready = resource?.status?.conditions?.find(
      (condition: { type?: string }) => condition.type === "Ready",
    );
    if (
      ready?.status !== "True" ||
      resource.status?.observedGeneration !== resource.metadata?.generation
    ) {
      return false;
    }
    const configMap = readKubernetesJson([
      "--namespace",
      "default",
      "get",
      "configmap",
      resourceName,
    ]);
    return configMap?.data?.message === message;
  });
}

async function assertConfigMapQuiescent(): Promise<void> {
  await Bun.sleep(2_000);
  const before = readKubernetesJson([
    "--namespace",
    "default",
    "get",
    "configmap",
    resourceName,
  ]);
  await Bun.sleep(5_000);
  const after = readKubernetesJson([
    "--namespace",
    "default",
    "get",
    "configmap",
    resourceName,
  ]);
  if (
    !before?.metadata?.resourceVersion ||
    before.metadata.resourceVersion !== after?.metadata?.resourceVersion
  ) {
    throw new Error("Observed-resource repair did not become quiescent");
  }
}

async function main(): Promise<void> {
  let clusterAttempted = false;
  let installAttempted = false;
  let failure: unknown;
  const cleanupFailures: unknown[] = [];
  const clusterEnvironment = { OPERATOR_E2E_CLUSTER_NAME: clusterName };
  const installEnvironment = {
    OPERATOR_E2E_IMAGE: image,
    OPERATOR_E2E_IMAGE_PULL_POLICY: localImage ? "IfNotPresent" : "Always",
    OPERATOR_E2E_KUBECONFIG: kubeconfigPath,
  };

  try {
    run("docker", ["info", "--format", "{{.ServerVersion}}"], {
      capture: true,
    });
    run("k3d", ["version"], { capture: true });
    run("kubectl", ["version", "--client=true"], { capture: true });

    if (localImage) {
      run(
        "docker",
        [
          "build",
          "--file",
          "Dockerfile",
          "--tag",
          image,
          "--tag",
          cacheImage,
          ".",
        ],
        { timeoutMs: 20 * 60_000 },
      );
    }

    clusterAttempted = true;
    runAlchemy("deploy", clusterStack, clusterEnvironment);
    const kubeconfig = run(
      "k3d",
      ["kubeconfig", "get", clusterName],
      { capture: true },
    ).stdout;
    writeFileSync(kubeconfigPath, kubeconfig, { encoding: "utf8", mode: 0o600 });

    if (localImage) {
      run("k3d", ["image", "import", image, "--cluster", clusterName], {
        timeoutMs: 10 * 60_000,
      });
    }

    runKubectl(["create", "namespace", namespace]);
    runKubectl([
      "--namespace",
      namespace,
      "create",
      "configmap",
      configMapName,
      `--from-file=${configKey}=${operatorConfig}`,
    ]);

    installAttempted = true;
    runAlchemy("deploy", installStack, installEnvironment);
    runKubectl([
      "--namespace",
      namespace,
      "rollout",
      "status",
      "deployment/echo-operator-controller",
      "--timeout=180s",
    ]);

    runKubectl(["apply", "-f", "-"], {
      input: JSON.stringify({
        apiVersion: "e2e.alchemy.run/v1alpha1",
        kind: "Echo",
        metadata: { name: resourceName, namespace: "default" },
        spec: { message: "initial" },
      }),
    });
    await waitForEcho("initial");

    const resource = readKubernetesJson([
      "--namespace",
      "default",
      "get",
      "echo",
      resourceName,
    ]);
    const state = readKubernetesJson([
      "--namespace",
      namespace,
      "get",
      "secrets",
      "--selector=alchemy.run/state=true",
    ]);
    if (!resource?.metadata?.uid || !Array.isArray(state?.items)) {
      throw new Error("Echo or its Kubernetes Secret state could not be read");
    }
    if (
      state.items.length === 0 ||
      !state.items.every(
        (secret: any) =>
          secret.metadata?.annotations?.["alchemy.run/owner-uid"] ===
          resource.metadata.uid,
      )
    ) {
      throw new Error("Alchemy state Secrets are missing or owned by another CR");
    }

    runKubectl([
      "--namespace",
      "default",
      "patch",
      "echo",
      resourceName,
      "--type=merge",
      "--patch",
      JSON.stringify({ spec: { message: "updated" } }),
    ]);
    await waitForEcho("updated");
    await Bun.sleep(1_000);

    runKubectl([
      "--namespace",
      "default",
      "patch",
      "configmap",
      resourceName,
      "--type=merge",
      "--patch",
      JSON.stringify({ data: { message: "tampered" } }),
    ]);
    await waitForEcho("updated");
    await assertConfigMapQuiescent();

    runKubectl([
      "--namespace",
      "default",
      "delete",
      "configmap",
      resourceName,
      "--wait=true",
    ]);
    await waitForEcho("updated");
    await assertConfigMapQuiescent();

    runKubectl([
      "--namespace",
      namespace,
      "rollout",
      "restart",
      "deployment/echo-operator-controller",
    ]);
    runKubectl([
      "--namespace",
      namespace,
      "rollout",
      "status",
      "deployment/echo-operator-controller",
      "--timeout=180s",
    ]);
    await Bun.sleep(1_000);
    runKubectl([
      "--namespace",
      "default",
      "patch",
      "configmap",
      resourceName,
      "--type=merge",
      "--patch",
      JSON.stringify({ data: { message: "tampered-after-restart" } }),
    ]);
    await waitForEcho("updated");
    await assertConfigMapQuiescent();

    runKubectl([
      "--namespace",
      "default",
      "delete",
      "echo",
      resourceName,
      "--wait=true",
      "--timeout=180s",
    ]);
    await waitUntil("managed ConfigMap deletion", () => {
      return (
        readKubernetesJson([
          "--namespace",
          "default",
          "get",
          "configmap",
          resourceName,
        ]) === undefined
      );
    });
    await waitUntil("Alchemy state Secret cleanup", () => {
      const remaining = readKubernetesJson([
        "--namespace",
        namespace,
        "get",
        "secrets",
        "--selector=alchemy.run/state=true",
      ]);
      return Array.isArray(remaining?.items) && remaining.items.length === 0;
    });
  } catch (error) {
    failure = error;
    if (installAttempted) {
      runKubectl(
        ["--namespace", namespace, "get", "pods", "--output=wide"],
        { allowFailure: true },
      );
      runKubectl(
        [
          "--namespace",
          namespace,
          "describe",
          "deployment/echo-operator-controller",
        ],
        { allowFailure: true },
      );
      runKubectl(
        [
          "--namespace",
          namespace,
          "describe",
          "pods",
          "--selector=app.kubernetes.io/name=echo-operator",
        ],
        { allowFailure: true },
      );
      runKubectl(
        [
          "--namespace",
          namespace,
          "logs",
          "deployment/echo-operator-controller",
          "--all-containers=true",
          "--tail=200",
        ],
        { allowFailure: true },
      );
    }
  }

  if (installAttempted) {
    const deleted = runKubectl(
      [
        "--namespace",
        "default",
        "delete",
        "echo",
        resourceName,
        "--ignore-not-found=true",
        "--wait=true",
        "--timeout=60s",
      ],
      { allowFailure: true },
    );
    if (deleted.status !== 0) {
      runKubectl(
        [
          "--namespace",
          "default",
          "patch",
          "echo",
          resourceName,
          "--type=merge",
          "--patch",
          JSON.stringify({ metadata: { finalizers: [] } }),
        ],
        { allowFailure: true },
      );
    }
    const destroyed = runAlchemy(
      "destroy",
      installStack,
      installEnvironment,
      true,
    );
    if (destroyed.status !== 0) {
      cleanupFailures.push(new Error("Failed to destroy the operator install stack"));
    }
  }

  if (clusterAttempted) {
    const destroyed = runAlchemy(
      "destroy",
      clusterStack,
      clusterEnvironment,
      true,
    );
    if (destroyed.status !== 0) {
      cleanupFailures.push(new Error("Failed to destroy the local K3s stack"));
      run("k3d", ["cluster", "delete", clusterName], { allowFailure: true });
    }
    const volumes = run(
      "docker",
      [
        "volume",
        "ls",
        "--filter",
        `label=k3s.cluster=${clusterName}`,
        "--format",
        "{{.Name}}",
      ],
      { capture: true },
    ).stdout
      .split("\n")
      .map((name) => name.trim())
      .filter(Boolean);
    for (const volume of volumes) {
      run("docker", ["volume", "rm", volume], { allowFailure: true });
    }
    rmSync(
      join(root, ".alchemy/kubeconfigs/docker", `${clusterName}.yaml`),
      { force: true },
    );
  }

  if (localImage) {
    run("docker", ["image", "rm", image], { allowFailure: true });
  }
  rmSync(temporaryDirectory, { recursive: true, force: true });

  const failures = [...(failure === undefined ? [] : [failure]), ...cleanupFailures];
  if (failures.length > 0) {
    throw new AggregateError(failures, "Local operator E2E failed");
  }
  console.info(
    "Local operator E2E passed; cluster resources and the run-specific image were removed",
  );
}

await main();
