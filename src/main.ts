#!/usr/bin/env bun
import { loadOperatorDefinition } from "./config.ts";
import { OperatorController } from "./controller.ts";
import { AlchemyExecutor } from "./executor.ts";
import { KubernetesClient } from "./kubernetes.ts";

let ready = false;
const healthPort = Number(process.env.HEALTH_PORT ?? 8081);
const health = Bun.serve({
  port: healthPort,
  fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === "/healthz") return new Response("ok");
    if (path === "/readyz") {
      return ready
        ? new Response("ready")
        : new Response("not ready", { status: 503 });
    }
    return new Response("not found", { status: 404 });
  },
});

const abort = new AbortController();
process.on("SIGTERM", () => abort.abort());
process.on("SIGINT", () => abort.abort());

try {
  const configPath = process.env.OPERATOR_CONFIG ?? "/app/operator.config.ts";
  const definition = await loadOperatorDefinition(configPath);
  const client = KubernetesClient.fromDefault();
  const operatorName = process.env.OPERATOR_NAME ?? "alchemy-k8s-operator";
  const stateNamespace =
    process.env.OPERATOR_NAMESPACE ??
    process.env.POD_NAMESPACE ??
    "alchemy-k8s-operator-system";
  const credentialDirectory =
    process.env.CREDENTIAL_DIRECTORY ??
    "/var/run/alchemy-k8s-operator/credentials";
  const executor = new AlchemyExecutor(definition, client, {
    operatorName,
    stateNamespace,
    stage: process.env.ALCHEMY_STAGE ?? "kubernetes",
    credentialDirectory,
  });
  const watchNamespaces = process.env.WATCH_NAMESPACE
    ?.split(",")
    .map((namespace) => namespace.trim())
    .filter(Boolean);
  const controller = new OperatorController(definition, client, executor, {
    finalizer:
      process.env.OPERATOR_FINALIZER ?? `${definition.crd.group}/alchemy`,
    ...(watchNamespaces?.length ? { watchNamespaces } : {}),
    credentialDirectory,
    onReady: () => {
      ready = true;
    },
  });
  console.info(
    JSON.stringify({
      level: "info",
      message: "operator starting",
      config: configPath,
      crd: `${definition.crd.plural}.${definition.crd.group}`,
      watchNamespaces: watchNamespaces ?? "all",
    }),
  );
  await controller.run(abort.signal);
} catch (error) {
  console.error(
    JSON.stringify({
      level: "error",
      message: "operator stopped",
      error: error instanceof Error ? error.message : String(error),
    }),
  );
  process.exitCode = 1;
} finally {
  ready = false;
  health.stop(true);
}
