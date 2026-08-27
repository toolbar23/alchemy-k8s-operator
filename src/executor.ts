import { AlchemyContextLive } from "alchemy/AlchemyContext";
import { Cli, type CLIService } from "alchemy/Cli/Cli";
import * as Deploy from "alchemy/Deploy";
import * as Destroy from "alchemy/Destroy";
import type { Input as AlchemyInput } from "alchemy/Input";
import { Stack, evalStack } from "alchemy/Stack";
import * as Sync from "alchemy/Sync";
import { PlatformServices } from "alchemy/Util/PlatformServices";
import { KubeConfig, type Connection } from "alchemy/Kubernetes";
import * as Effect from "effect/Effect";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Layer from "effect/Layer";
import { mkdir, writeFile } from "node:fs/promises";
import { loadCredentialConfiguration } from "./credentials.ts";
import { kubernetesStateLayer, kubernetesStateSecretClient } from "./state.ts";
import type {
  KubernetesCustomResource,
  OperatorDefinition,
  ReconcileInput,
} from "./types.ts";
import type { KubernetesClient } from "./kubernetes.ts";

const quietCli: CLIService = {
  approvePlan: () => Effect.succeed(true),
  displayPlan: () => Effect.void,
  startApplySession: () =>
    Effect.succeed({
      emit: () => Effect.void,
      done: () => Effect.void,
    }),
};

// The operator embeds Alchemy instead of entering through its CLI runner, so
// install the platform services explicitly around every graph operation.
const alchemyRuntime = AlchemyContextLive.pipe(
  Layer.provideMerge(PlatformServices),
);

export class AlchemyExecutor<Spec, Output> {
  constructor(
    readonly definition: OperatorDefinition<any, Output>,
    readonly kubernetes: KubernetesClient,
    readonly options: {
      operatorName: string;
      stateNamespace: string;
      stage: string;
      credentialDirectory: string;
    },
  ) {}

  apply(
    resource: KubernetesCustomResource<Spec>,
    options: { force?: boolean } = {},
  ): Promise<AlchemyInput.Resolve<Output>> {
    return this.run(resource, "apply", options.force) as Promise<
      AlchemyInput.Resolve<Output>
    >;
  }

  sync(resource: KubernetesCustomResource<Spec>): Promise<void> {
    return this.run(resource, "sync") as Promise<void>;
  }

  destroy(resource: KubernetesCustomResource<Spec>): Promise<void> {
    return this.run(resource, "destroy") as Promise<void>;
  }

  private async run(
    resource: KubernetesCustomResource<Spec>,
    action: "apply" | "sync" | "destroy",
    force = false,
  ): Promise<AlchemyInput.Resolve<Output> | void> {
    let kubernetesCluster: Connection;
    if (process.env.KUBERNETES_SERVICE_HOST) {
      const directory = "/tmp/alchemy";
      const kubeconfigPath = `${directory}/in-cluster-${resource.metadata.uid}.json`;
      const serviceAccountDirectory =
        "/var/run/secrets/kubernetes.io/serviceaccount";
      const port = process.env.KUBERNETES_SERVICE_PORT_HTTPS ?? "443";
      await mkdir(directory, { recursive: true });
      await writeFile(
        kubeconfigPath,
        JSON.stringify({
          apiVersion: "v1",
          kind: "Config",
          "current-context": "in-cluster",
          clusters: [
            {
              name: "in-cluster",
              cluster: {
                server: `https://${process.env.KUBERNETES_SERVICE_HOST}:${port}`,
                "certificate-authority": `${serviceAccountDirectory}/ca.crt`,
              },
            },
          ],
          contexts: [
            {
              name: "in-cluster",
              context: { cluster: "in-cluster", user: "service-account" },
            },
          ],
          users: [
            {
              name: "service-account",
              user: { tokenFile: `${serviceAccountDirectory}/token` },
            },
          ],
        }),
        { mode: 0o600 },
      );
      kubernetesCluster = KubeConfig({ path: kubeconfigPath });
    } else {
      kubernetesCluster = KubeConfig(
        process.env.KUBECONFIG ? { path: process.env.KUBECONFIG } : undefined,
      );
    }
    const credentials = loadCredentialConfiguration(
      this.options.credentialDirectory,
    );
    const input: ReconcileInput<Spec> = {
      apiVersion: resource.apiVersion,
      kind: resource.kind,
      metadata: {
        name: resource.metadata.name,
        ...(resource.metadata.namespace
          ? { namespace: resource.metadata.namespace }
          : {}),
        uid: resource.metadata.uid,
        generation: resource.metadata.generation ?? 0,
        ...(resource.metadata.deletionTimestamp
          ? { deletionTimestamp: resource.metadata.deletionTimestamp }
          : {}),
        ...(resource.metadata.finalizers
          ? { finalizers: resource.metadata.finalizers }
          : {}),
        ...(resource.metadata.labels ? { labels: resource.metadata.labels } : {}),
        ...(resource.metadata.annotations
          ? { annotations: resource.metadata.annotations }
          : {}),
      },
      spec: resource.spec,
      kubernetesCluster,
    };
    const stackName = `${this.options.operatorName}-${resource.metadata.uid}`;
    const state = kubernetesStateLayer({
      client: kubernetesStateSecretClient(this.kubernetes),
      namespace: this.options.stateNamespace,
      operatorName: this.options.operatorName,
      ownerUid: resource.metadata.uid,
    });
    const providers = this.definition.providers.pipe(
      Layer.provideMerge(ConfigProvider.layer(credentials.provider)),
    );
    const stack = Stack(
      stackName,
      { providers: providers as any, state },
      this.definition.expand(input as never),
    );
    const operation = (
      action === "apply"
        ? Deploy.deploy({
            stack,
            stage: this.options.stage,
            dev: false,
            force,
          })
        : action === "destroy"
          ? Destroy.destroy({
              stack,
              stage: this.options.stage,
              dev: false,
            })
          : evalStack(
              stack,
              (compiled) =>
                Sync.sync({
                  name: compiled.name,
                  stage: compiled.stage,
                }).pipe(Effect.asVoid),
              { stage: this.options.stage, dev: false },
            )
    ).pipe(
      Effect.provideService(Cli, quietCli),
      Effect.provide(alchemyRuntime),
    );

    try {
      return await Effect.runPromise(
        operation as Effect.Effect<AlchemyInput.Resolve<Output> | void, any>,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(credentials.redact(message));
    }
  }
}
