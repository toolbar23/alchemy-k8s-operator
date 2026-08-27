import * as Cloudflare from "alchemy/Cloudflare";
import * as Kubernetes from "alchemy/Kubernetes";
import * as Output from "alchemy/Output";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Type } from "typebox";
import { defineOperator } from "../../src/index.ts";

const WebAppSpec = Type.Object({
  image: Type.String({
    description: "OCI image served by the application",
    pattern: "^[^\\s]+$",
  }),
  hostname: Type.String({
    description: "Cloudflare DNS name for the application",
    pattern: "^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$",
  }),
  zoneId: Type.String({
    description: "Cloudflare zone ID that owns hostname",
    minLength: 1,
  }),
  replicas: Type.Optional(
    Type.Integer({ minimum: 1, maximum: 100, default: 1 }),
  ),
  port: Type.Optional(
    Type.Integer({ minimum: 1, maximum: 65535, default: 80 }),
  ),
});

export default defineOperator({
  crd: {
    group: "platform.example.com",
    version: "v1alpha1",
    kind: "WebApp",
    plural: "webapps",
    singular: "webapp",
    shortNames: ["wa"],
    scope: "Namespaced",
    specSchema: WebAppSpec,
    printerColumns: [
      { name: "Hostname", type: "string", jsonPath: ".spec.hostname" },
      { name: "Ready", type: "string", jsonPath: ".status.conditions[0].status" },
    ],
  },
  providers: Layer.mergeAll(
    Kubernetes.providers(),
    Cloudflare.providers(),
  ),
  kubernetesPermissions: [
    {
      apiGroups: [""],
      resources: ["services", "serviceaccounts"],
      verbs: ["get", "list", "watch", "create", "update", "patch", "delete"],
    },
    {
      apiGroups: ["apps"],
      resources: ["deployments"],
      verbs: ["get", "list", "watch", "create", "update", "patch", "delete"],
    },
  ],
  expand: Effect.fn(function* (input) {
    const name = input.metadata.name;
    const namespace = input.metadata.namespace ?? "default";
    const application = yield* Kubernetes.Deployment("Application", {
      cluster: input.kubernetesCluster,
      name,
      namespace,
      image: input.spec.image,
      port: input.spec.port ?? 80,
      replicas: input.spec.replicas ?? 1,
      serviceType: "LoadBalancer",
    });
    const dns = yield* Cloudflare.DNS.Record("Dns", {
      zoneId: input.spec.zoneId,
      name: input.spec.hostname,
      type: "CNAME",
      content: application.url.pipe(
        Output.map((url) => {
          if (!url) throw new Error("Kubernetes LoadBalancer has no hostname");
          return new URL(url).hostname;
        }),
      ),
      proxied: true,
      comment: `Managed by WebApp ${namespace}/${name}`,
    });
    return {
      application,
      dns,
      observedService: {
        apiVersion: "v1",
        kind: "Service",
        name,
        namespace,
      } as const,
    };
  }),
  observe: (output) => [output.observedService],
  sync: { intervalMs: 10 * 60 * 1_000, jitter: 0.1 },
});
