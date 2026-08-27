import type * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Kubernetes from "alchemy/Kubernetes";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import type { TSchema } from "typebox";
import { buildInstallation, normalizeKubernetesName } from "./installation.ts";
import type {
  InstallationOptions,
  KubernetesManifest,
  OperatorDefinition,
} from "./types.ts";

export interface OperatorCredentialSecret {
  readonly name?: string;
  readonly optional?: boolean;
  readonly stringData: Readonly<
    Record<
      string,
      | Redacted.Redacted<string>
      | Config.Config<Redacted.Redacted<string>>
    >
  >;
}

export interface InstallOperatorProps extends InstallationOptions {
  readonly cluster: Kubernetes.ClusterLike;
  readonly credentials?:
    | { readonly existingSecretName: string; readonly optional?: boolean }
    | OperatorCredentialSecret;
}

/**
 * Install an operator as part of a larger Alchemy graph. The CRD and
 * namespace are retained on destroy, matching Helm's safe uninstall behavior.
 */
export const installOperator = <Schema extends TSchema>(
  id: string,
  definition: OperatorDefinition<Schema, any>,
  props: InstallOperatorProps,
) =>
  Effect.gen(function* () {
    const credentialName =
      props.credentials && "existingSecretName" in props.credentials
        ? props.credentials.existingSecretName
        : props.credentials
          ? (props.credentials.name ??
            `${normalizeKubernetesName(props.name)}-credentials`)
          : undefined;
    const bundle = buildInstallation(definition, {
      ...props,
      ...(credentialName ? { credentialSecretName: credentialName } : {}),
      ...(props.credentials?.optional !== undefined
        ? { credentialSecretOptional: props.credentials.optional }
        : {}),
    });
    const namespace = yield* Kubernetes.Manifest(`${id}Namespace`, {
      cluster: props.cluster,
      manifest: bundle.objects[0] as Kubernetes.KubernetesManifest,
    }).pipe(RemovalPolicy.retain());

    let credentialSecret: Kubernetes.Manifest | undefined;
    if (props.credentials && "stringData" in props.credentials) {
      const values = { ...props.credentials.stringData };
      const stringData = {
        values,
        toJSON(this: { values: Record<string, Redacted.Redacted<string>> }) {
          return Object.fromEntries(
            Object.entries(this.values).map(([key, value]) => [
              key,
              Redacted.value(value),
            ]),
          );
        },
      };
      credentialSecret = yield* Kubernetes.Manifest(`${id}Credentials`, {
        cluster: props.cluster,
        manifest: {
          apiVersion: "v1",
          kind: "Secret",
          metadata: { name: credentialName!, namespace: namespace.name },
          type: "Opaque",
          stringData,
        } as unknown as Kubernetes.KubernetesManifest,
      });
    }

    const resources: Kubernetes.Manifest[] = [
      namespace,
      ...(credentialSecret ? [credentialSecret] : []),
    ];
    for (const [index, object] of bundle.objects.slice(1).entries()) {
      const metadata = {
        ...object.metadata,
        ...(object.metadata.namespace === props.namespace
          ? { namespace: namespace.name }
          : {}),
      };
      const manifest = {
        ...object,
        metadata,
        ...(object.kind === "Deployment" && credentialSecret
          ? {
              spec: {
                ...(object.spec as Record<string, unknown>),
                template: {
                  ...((object.spec as any).template as Record<string, unknown>),
                  spec: {
                    ...((object.spec as any).template.spec as Record<
                      string,
                      unknown
                    >),
                    volumes: ((object.spec as any).template.spec.volumes as any[]).map(
                      (volume) =>
                        volume.name === "credentials"
                          ? {
                              ...volume,
                              secret: {
                                ...volume.secret,
                                secretName: credentialSecret.name,
                              },
                            }
                          : volume,
                    ),
                  },
                },
              },
            }
          : {}),
      } as Kubernetes.KubernetesManifest;
      const resource = yield* Kubernetes.Manifest(
        `${id}${object.kind}${index}`,
        { cluster: props.cluster, manifest },
      ).pipe(
        object.kind === "CustomResourceDefinition"
          ? RemovalPolicy.retain()
          : (effect) => effect,
      );
      resources.push(resource);
    }

    return {
      namespace,
      credentialSecret,
      resources,
      names: bundle.names,
    };
  });
