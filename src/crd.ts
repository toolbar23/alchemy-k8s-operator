import type { TSchema } from "typebox";
import type {
  CrdDefinition,
  KubernetesManifest,
  OperatorDefinition,
} from "./types.ts";

export function crdName(crd: CrdDefinition): string {
  return `${crd.plural}.${crd.group}`;
}

export function buildCrd(
  definition: Pick<OperatorDefinition<TSchema>, "crd">,
): KubernetesManifest {
  const { crd } = definition;
  const specSchema = JSON.parse(JSON.stringify(crd.specSchema)) as Record<
    string,
    unknown
  >;

  return {
    apiVersion: "apiextensions.k8s.io/v1",
    kind: "CustomResourceDefinition",
    metadata: {
      name: crdName(crd),
      annotations: {
        "helm.sh/resource-policy": "keep",
        "operator.alchemy.run/retain-on-uninstall": "true",
      },
      labels: {
        "app.kubernetes.io/managed-by": "alchemy-k8s-operator",
      },
    },
    spec: {
      group: crd.group,
      scope: crd.scope,
      names: {
        kind: crd.kind,
        listKind: `${crd.kind}List`,
        plural: crd.plural,
        singular: crd.singular ?? crd.kind.toLowerCase(),
        ...(crd.shortNames ? { shortNames: [...crd.shortNames] } : {}),
      },
      versions: [
        {
          name: crd.version,
          served: true,
          storage: true,
          subresources: { status: {} },
          ...(crd.printerColumns
            ? {
                additionalPrinterColumns: crd.printerColumns.map((column) => ({
                  ...column,
                })),
              }
            : {}),
          schema: {
            openAPIV3Schema: {
              type: "object",
              required: ["spec"],
              properties: {
                apiVersion: { type: "string" },
                kind: { type: "string" },
                metadata: { type: "object" },
                spec: specSchema,
                status: {
                  type: "object",
                  properties: {
                    observedGeneration: { type: "integer", format: "int64" },
                    lastReconciledAt: { type: "string", format: "date-time" },
                    conditions: {
                      type: "array",
                      items: {
                        type: "object",
                        required: [
                          "type",
                          "status",
                          "reason",
                          "message",
                          "observedGeneration",
                          "lastTransitionTime",
                        ],
                        properties: {
                          type: { type: "string", enum: ["Ready", "Synced"] },
                          status: {
                            type: "string",
                            enum: ["True", "False", "Unknown"],
                          },
                          reason: { type: "string" },
                          message: { type: "string" },
                          observedGeneration: {
                            type: "integer",
                            format: "int64",
                          },
                          lastTransitionTime: {
                            type: "string",
                            format: "date-time",
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      ],
    },
  };
}
