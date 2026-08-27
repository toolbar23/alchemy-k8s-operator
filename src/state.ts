import type { V1Secret } from "@kubernetes/client-node";
import { createHash } from "node:crypto";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import {
  STATE_STORE_VERSION,
  State,
  StateStoreError,
  encodeState,
  reviveStateRecursive,
  type PersistedState,
  type ReplacedResourceState,
  type StateService,
} from "alchemy/State";
import type { KubernetesClient } from "./kubernetes.ts";

const MANAGED_BY = "alchemy-k8s-operator";
const DATA_KEY = "state.json";

export interface StateSecretClient {
  read(namespace: string, name: string): Promise<V1Secret | undefined>;
  list(namespace: string, labelSelector: string): Promise<readonly V1Secret[]>;
  upsert(secret: V1Secret): Promise<void>;
  delete(namespace: string, name: string): Promise<void>;
}

export function kubernetesStateSecretClient(
  client: KubernetesClient,
): StateSecretClient {
  return {
    read: async (namespace, name) => {
      try {
        return await client.core.readNamespacedSecret({ name, namespace });
      } catch (error) {
        const status = error as { code?: number; statusCode?: number };
        if (status.code === 404 || status.statusCode === 404) return undefined;
        throw error;
      }
    },
    list: async (namespace, labelSelector) => {
      const result = await client.core.listNamespacedSecret({
        namespace,
        labelSelector,
      });
      return result.items;
    },
    upsert: (secret) => client.upsertSecret(secret),
    delete: async (namespace, name) => {
      try {
        await client.core.deleteNamespacedSecret({ name, namespace });
      } catch (error) {
        const status = error as { code?: number; statusCode?: number };
        if (status.code !== 404 && status.statusCode !== 404) throw error;
      }
    },
  };
}

export function makeKubernetesStateService(options: {
  client: StateSecretClient;
  namespace: string;
  operatorName: string;
  ownerUid: string;
}): StateService {
  const operatorHash = createHash("sha256")
    .update(options.operatorName)
    .digest("hex")
    .slice(0, 16);
  const selector = [
    "alchemy.run/state=true",
    `alchemy.run/operator=${operatorHash}`,
  ].join(",");

  const nameFor = (
    stack: string,
    stage: string,
    key: string,
    type: "resource" | "output",
  ) =>
    `alchemy-state-${createHash("sha256")
      .update(`${stack}\0${stage}\0${type}\0${key}`)
      .digest("hex")
      .slice(0, 40)}`;

  const read = (stack: string, stage: string, key: string, type: "resource" | "output") =>
    Effect.tryPromise({
      try: async () => {
        const secret = await options.client.read(
          options.namespace,
          nameFor(stack, stage, key, type),
        );
        const encoded = secret?.data?.[DATA_KEY];
        if (!encoded) return undefined;
        return reviveStateRecursive(
          JSON.parse(Buffer.from(encoded, "base64").toString("utf8")),
        );
      },
      catch: (cause) =>
        new StateStoreError({
          message: `Failed to read Kubernetes state for ${stack}/${stage}/${key}`,
          cause: cause instanceof Error ? cause : new Error(String(cause)),
        }),
    });

  const write = <T>(
    stack: string,
    stage: string,
    key: string,
    type: "resource" | "output",
    value: T,
  ) =>
    Effect.tryPromise({
      try: async () => {
        const secretName = nameFor(stack, stage, key, type);
        await options.client.upsert({
          apiVersion: "v1",
          kind: "Secret",
          type: "Opaque",
          metadata: {
            name: secretName,
            namespace: options.namespace,
            labels: {
              "app.kubernetes.io/managed-by": MANAGED_BY,
              "alchemy.run/state": "true",
              "alchemy.run/operator": operatorHash,
              "alchemy.run/owner": createHash("sha256")
                .update(options.ownerUid)
                .digest("hex")
                .slice(0, 16),
              "alchemy.run/type": type,
            },
            annotations: {
              "alchemy.run/stack": stack,
              "alchemy.run/stage": stage,
              "alchemy.run/key": key,
              "alchemy.run/owner-uid": options.ownerUid,
            },
          },
          data: {
            [DATA_KEY]: Buffer.from(
              JSON.stringify(encodeState(value)),
              "utf8",
            ).toString("base64"),
          },
        });
        return value;
      },
      catch: (cause) =>
        new StateStoreError({
          message: `Failed to write Kubernetes state for ${stack}/${stage}/${key}`,
          cause: cause instanceof Error ? cause : new Error(String(cause)),
        }),
    });

  const listSecrets = () =>
    Effect.tryPromise({
      try: () => options.client.list(options.namespace, selector),
      catch: (cause) =>
        new StateStoreError({
          message: "Failed to list Kubernetes state Secrets",
          cause: cause instanceof Error ? cause : new Error(String(cause)),
        }),
    });

  const deleteSecret = (name: string) =>
    Effect.tryPromise({
      try: () => options.client.delete(options.namespace, name),
      catch: (cause) =>
        new StateStoreError({
          message: `Failed to delete Kubernetes state Secret ${name}`,
          cause: cause instanceof Error ? cause : new Error(String(cause)),
        }),
    });

  return {
    id: "kubernetes-secret",
    getVersion: () => Effect.succeed(STATE_STORE_VERSION),
    listStacks: () =>
      listSecrets().pipe(
        Effect.map((secrets) => [
          ...new Set(
            secrets
              .map((secret) => secret.metadata?.annotations?.["alchemy.run/stack"])
              .filter((value): value is string => Boolean(value)),
          ),
        ]),
      ),
    listStages: (stack) =>
      listSecrets().pipe(
        Effect.map((secrets) => [
          ...new Set(
            secrets
              .filter(
                (secret) =>
                  secret.metadata?.annotations?.["alchemy.run/stack"] === stack,
              )
              .map((secret) => secret.metadata?.annotations?.["alchemy.run/stage"])
              .filter((value): value is string => Boolean(value)),
          ),
        ]),
      ),
    get: ({ stack, stage, fqn }) =>
      read(stack, stage, fqn, "resource") as Effect.Effect<
        PersistedState | undefined,
        StateStoreError
      >,
    getReplacedResources: ({ stack, stage }) =>
      Effect.gen(function* () {
        const fqns = yield* listSecrets().pipe(
          Effect.map((secrets) =>
            secrets
              .filter(
                (secret) =>
                  secret.metadata?.labels?.["alchemy.run/type"] === "resource" &&
                  secret.metadata?.annotations?.["alchemy.run/stack"] === stack &&
                  secret.metadata?.annotations?.["alchemy.run/stage"] === stage,
              )
              .map((secret) => secret.metadata?.annotations?.["alchemy.run/key"])
              .filter((value): value is string => Boolean(value)),
          ),
        );
        const rows = yield* Effect.all(
          fqns.map((fqn) => read(stack, stage, fqn, "resource")),
          { concurrency: 8 },
        );
        return rows.filter(
          (row): row is ReplacedResourceState =>
            Boolean(row) &&
            typeof row === "object" &&
            (row as { status?: string }).status === "replaced",
        );
      }),
    set: ({ stack, stage, fqn, value }) =>
      write(stack, stage, fqn, "resource", value),
    delete: ({ stack, stage, fqn }) =>
      deleteSecret(nameFor(stack, stage, fqn, "resource")),
    deleteStack: ({ stack, stage }) =>
      Effect.gen(function* () {
        const secrets = yield* listSecrets();
        yield* Effect.all(
          secrets
            .filter(
              (secret) =>
                secret.metadata?.annotations?.["alchemy.run/stack"] === stack &&
                (stage === undefined ||
                  secret.metadata?.annotations?.["alchemy.run/stage"] === stage),
            )
            .map((secret) => deleteSecret(secret.metadata?.name ?? "")),
          { concurrency: 8 },
        );
      }),
    list: ({ stack, stage }) =>
      listSecrets().pipe(
        Effect.map((secrets) =>
          secrets
            .filter(
              (secret) =>
                secret.metadata?.labels?.["alchemy.run/type"] === "resource" &&
                secret.metadata?.annotations?.["alchemy.run/stack"] === stack &&
                secret.metadata?.annotations?.["alchemy.run/stage"] === stage,
            )
            .map((secret) => secret.metadata?.annotations?.["alchemy.run/key"])
            .filter((value): value is string => Boolean(value)),
        ),
      ),
    getOutput: ({ stack, stage }) => read(stack, stage, "output", "output"),
    setOutput: ({ stack, stage, value }) =>
      write(stack, stage, "output", "output", value),
  };
}

export function kubernetesStateLayer(options: {
  client: StateSecretClient;
  namespace: string;
  operatorName: string;
  ownerUid: string;
}): Layer.Layer<State> {
  return Layer.succeed(
    State,
    Effect.succeed(makeKubernetesStateService(options)),
  );
}
