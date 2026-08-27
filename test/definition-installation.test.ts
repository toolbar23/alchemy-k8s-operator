import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Type } from "typebox";
import { buildCrd } from "../src/crd.ts";
import { defineOperator } from "../src/definition.ts";
import { buildInstallation } from "../src/installation.ts";

const definition = defineOperator({
  crd: {
    group: "testing.example.com",
    version: "v1alpha1",
    kind: "Widget",
    plural: "widgets",
    scope: "Namespaced",
    specSchema: Type.Object({
      size: Type.Integer({ minimum: 1 }),
      label: Type.Optional(Type.String()),
    }),
  },
  providers: Layer.empty as unknown as Layer.Layer<any, never, any>,
  kubernetesPermissions: [
    {
      apiGroups: ["apps"],
      resources: ["deployments"],
      verbs: ["get", "list", "watch", "patch"],
    },
  ],
  expand: (input) => Effect.succeed({ size: input.spec.size }),
  observe: (output) => {
    const size: number = output.size;
    return size > 0 ? [] : [];
  },
});

describe("operator definition and installation", () => {
  test("turns the TypeBox schema into a status-enabled CRD", () => {
    const crd = buildCrd(definition);
    expect(crd.metadata.name).toBe("widgets.testing.example.com");
    expect((crd.spec as any).scope).toBe("Namespaced");
    expect(
      (crd.spec as any).versions[0].schema.openAPIV3Schema.properties.spec
        .properties.size.minimum,
    ).toBe(1);
    expect(
      (crd.spec as any).versions[0].subresources.status,
    ).toEqual({});
    expect(crd.metadata.annotations?.["helm.sh/resource-policy"]).toBe("keep");
  });

  test("generates explicit CR, state, and client-supplied RBAC", () => {
    const bundle = buildInstallation(definition, {
      name: "Widget Operator",
      namespace: "widgets-system",
      image: "registry.example/operator@sha256:abc",
      credentialSecretName: "widget-provider",
      credentialSecretOptional: true,
    });
    const clusterRole = bundle.objects.find(
      (object) => object.kind === "ClusterRole",
    );
    const role = bundle.objects.find((object) => object.kind === "Role");
    const deployment = bundle.objects.find(
      (object) => object.kind === "Deployment",
    );
    expect((clusterRole?.rules as any[]).map((rule) => rule.resources)).toEqual([
      ["widgets"],
      ["widgets/status", "widgets/finalizers"],
      ["deployments"],
    ]);
    expect((role?.rules as any[])[0].resources).toEqual(["secrets"]);
    expect((deployment?.spec as any).replicas).toBe(1);
    expect((deployment?.spec as any).strategy.type).toBe("Recreate");
    expect(
      (deployment?.spec as any).template.spec.containers[0].env.find(
        (entry: { name: string }) => entry.name === "OPERATOR_FINALIZER",
      ).value,
    ).toBe("testing.example.com/alchemy");
    expect(
      (deployment?.spec as any).template.spec.containers[0].env.find(
        (entry: { name: string }) => entry.name === "NODE_EXTRA_CA_CERTS",
      ).value,
    ).toBe("/var/run/secrets/kubernetes.io/serviceaccount/ca.crt");
    expect(
      (deployment?.spec as any).template.spec.volumes[1].secret,
    ).toEqual({ secretName: "widget-provider", optional: true });
    expect(
      bundle.uninstallObjects.some(
        (object) =>
          object.kind === "CustomResourceDefinition" ||
          object.kind === "Namespace",
      ),
    ).toBeFalse();
  });

  test("rejects invalid public definitions at module-load time", () => {
    expect(() =>
      defineOperator({
        crd: {
          group: "not-a-domain",
          version: "v1",
          kind: "Widget",
          plural: "widgets",
          scope: "Namespaced",
          specSchema: Type.Object({}),
        },
        providers: Layer.empty as unknown as Layer.Layer<any, never, any>,
        kubernetesPermissions: [],
        expand: () => Effect.void,
      }),
    ).toThrow("DNS subdomain");
  });
});
