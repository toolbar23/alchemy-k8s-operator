import * as Kubernetes from "alchemy/Kubernetes";
import * as Effect from "effect/Effect";
import { Type } from "typebox";
import { defineOperator } from "alchemy-k8s-operator";

const EchoSpec = Type.Object({
  message: Type.String({ minLength: 1, maxLength: 1_024 }),
});

export default defineOperator({
  crd: {
    group: "e2e.alchemy.run",
    version: "v1alpha1",
    kind: "Echo",
    plural: "echoes",
    singular: "echo",
    shortNames: ["ec"],
    scope: "Namespaced",
    specSchema: EchoSpec,
    printerColumns: [
      { name: "Ready", type: "string", jsonPath: ".status.conditions[0].status" },
    ],
  },
  providers: Kubernetes.providers(),
  kubernetesPermissions: [
    {
      apiGroups: [""],
      resources: ["configmaps"],
      verbs: ["get", "list", "watch", "create", "update", "patch", "delete"],
    },
  ],
  expand: Effect.fn(function* (input) {
    const namespace = input.metadata.namespace ?? "default";
    const configMap = yield* Kubernetes.Manifest("EchoConfig", {
      cluster: input.kubernetesCluster,
      manifest: {
        apiVersion: "v1",
        kind: "ConfigMap",
        metadata: {
          name: input.metadata.name,
          namespace,
          labels: { "app.kubernetes.io/managed-by": "echo-operator-e2e" },
        },
        data: { message: input.spec.message },
      },
    });
    return {
      configMap,
      observedConfigMap: {
        apiVersion: "v1",
        kind: "ConfigMap",
        name: input.metadata.name,
        namespace,
      } as const,
    };
  }),
  observe: (output) => [output.observedConfigMap],
  sync: { intervalMs: 5 * 60_000, jitter: 0.1 },
});
