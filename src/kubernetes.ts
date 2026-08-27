import {
  CoreV1Api,
  CustomObjectsApi,
  KubeConfig,
  KubernetesObjectApi,
  PatchStrategy,
  setHeaderOptions,
  Watch,
  type V1Secret,
} from "@kubernetes/client-node";
import type {
  CustomResourceScope,
  KubernetesCustomResource,
  KubernetesObjectReference,
  OperatorStatus,
} from "./types.ts";

const mergePatchOptions = setHeaderOptions(
  "Content-Type",
  PatchStrategy.MergePatch,
);

export interface CustomResourceList<Spec = unknown> {
  readonly items: KubernetesCustomResource<Spec>[];
  readonly resourceVersion?: string;
}

export interface WatchHandle {
  abort(): void;
}

export class KubernetesClient {
  readonly core: CoreV1Api;
  readonly custom: CustomObjectsApi;
  readonly objects: KubernetesObjectApi;
  readonly watchClient: Watch;

  constructor(readonly kubeConfig: KubeConfig) {
    this.core = kubeConfig.makeApiClient(CoreV1Api);
    this.custom = kubeConfig.makeApiClient(CustomObjectsApi);
    this.objects = KubernetesObjectApi.makeApiClient(kubeConfig);
    this.watchClient = new Watch(kubeConfig);
  }

  static fromDefault(): KubernetesClient {
    const kubeConfig = new KubeConfig();
    kubeConfig.loadFromDefault();
    return new KubernetesClient(kubeConfig);
  }

  async listCustomResources<Spec>(options: {
    group: string;
    version: string;
    plural: string;
    scope: CustomResourceScope;
    namespace?: string;
  }): Promise<CustomResourceList<Spec>> {
    const response =
      options.scope === "Cluster"
        ? await this.custom.listClusterCustomObject({
            group: options.group,
            version: options.version,
            plural: options.plural,
          })
        : options.namespace
          ? await this.custom.listNamespacedCustomObject({
              group: options.group,
              version: options.version,
              namespace: options.namespace,
              plural: options.plural,
            })
          : await this.custom.listCustomObjectForAllNamespaces({
              group: options.group,
              version: options.version,
              resourcePlural: options.plural,
            });
    const list = response as {
      items?: KubernetesCustomResource<Spec>[];
      metadata?: { resourceVersion?: string };
    };
    return {
      items: list.items ?? [],
      ...(list.metadata?.resourceVersion
        ? { resourceVersion: list.metadata.resourceVersion }
        : {}),
    };
  }

  async getCustomResource<Spec>(options: {
    group: string;
    version: string;
    plural: string;
    scope: CustomResourceScope;
    name: string;
    namespace?: string;
  }): Promise<KubernetesCustomResource<Spec> | undefined> {
    try {
      const resource =
        options.scope === "Cluster"
          ? await this.custom.getClusterCustomObject({
              group: options.group,
              version: options.version,
              plural: options.plural,
              name: options.name,
            })
          : await this.custom.getNamespacedCustomObject({
              group: options.group,
              version: options.version,
              namespace: options.namespace ?? "default",
              plural: options.plural,
              name: options.name,
            });
      return resource as KubernetesCustomResource<Spec>;
    } catch (error) {
      if (isKubernetesStatus(error, 404)) return undefined;
      throw error;
    }
  }

  async patchFinalizers<Spec>(
    resource: KubernetesCustomResource<Spec>,
    options: {
      group: string;
      version: string;
      plural: string;
      scope: CustomResourceScope;
      finalizers: readonly string[];
    },
  ): Promise<void> {
    const body = { metadata: { finalizers: [...options.finalizers] } };
    if (options.scope === "Cluster") {
      await this.custom.patchClusterCustomObject(
        {
          group: options.group,
          version: options.version,
          plural: options.plural,
          name: resource.metadata.name,
          body,
          fieldManager: "alchemy-k8s-operator",
        },
        mergePatchOptions,
      );
      return;
    }
    await this.custom.patchNamespacedCustomObject(
      {
        group: options.group,
        version: options.version,
        namespace: resource.metadata.namespace ?? "default",
        plural: options.plural,
        name: resource.metadata.name,
        body,
        fieldManager: "alchemy-k8s-operator",
      },
      mergePatchOptions,
    );
  }

  async patchStatus<Spec>(
    resource: KubernetesCustomResource<Spec>,
    status: OperatorStatus,
    options: {
      group: string;
      version: string;
      plural: string;
      scope: CustomResourceScope;
    },
  ): Promise<void> {
    const body = { status };
    if (options.scope === "Cluster") {
      await this.custom.patchClusterCustomObjectStatus(
        {
          group: options.group,
          version: options.version,
          plural: options.plural,
          name: resource.metadata.name,
          body,
          fieldManager: "alchemy-k8s-operator",
        },
        mergePatchOptions,
      );
      return;
    }
    await this.custom.patchNamespacedCustomObjectStatus(
      {
        group: options.group,
        version: options.version,
        namespace: resource.metadata.namespace ?? "default",
        plural: options.plural,
        name: resource.metadata.name,
        body,
        fieldManager: "alchemy-k8s-operator",
      },
      mergePatchOptions,
    );
  }

  async watch(
    path: string,
    query: Record<string, string | number | boolean | undefined>,
    onEvent: (phase: string, object: unknown) => void,
    signal: AbortSignal,
  ): Promise<{ handle: WatchHandle; done: Promise<void> }> {
    let resolveDone!: () => void;
    let rejectDone!: (error: unknown) => void;
    const done = new Promise<void>((resolve, reject) => {
      resolveDone = resolve;
      rejectDone = reject;
    });
    const controller = await this.watchClient.watch(
      path,
      query,
      (phase, object) => onEvent(phase, object),
      (error) => {
        if (!error || signal.aborted) resolveDone();
        else rejectDone(error);
      },
    );
    const abort = () => controller.abort();
    signal.addEventListener("abort", abort, { once: true });
    return {
      handle: { abort },
      done: done.finally(() => signal.removeEventListener("abort", abort)),
    };
  }

  async readObject(
    reference: KubernetesObjectReference,
  ): Promise<{ metadata?: { resourceVersion?: string } } | undefined> {
    try {
      return (await this.objects.read({
        apiVersion: reference.apiVersion,
        kind: reference.kind,
        metadata: {
          name: reference.name,
          ...(reference.namespace ? { namespace: reference.namespace } : {}),
        },
      })) as { metadata?: { resourceVersion?: string } };
    } catch (error) {
      if (isKubernetesStatus(error, 404)) return undefined;
      throw error;
    }
  }

  async upsertSecret(secret: V1Secret): Promise<void> {
    const namespace = secret.metadata?.namespace;
    const name = secret.metadata?.name;
    if (!namespace || !name) throw new Error("Secret requires name and namespace");
    try {
      const current = await this.core.readNamespacedSecret({ name, namespace });
      await this.core.replaceNamespacedSecret({
        name,
        namespace,
        body: {
          ...secret,
          metadata: {
            ...secret.metadata,
            ...(current.metadata?.resourceVersion
              ? { resourceVersion: current.metadata.resourceVersion }
              : {}),
          },
        },
      });
    } catch (error) {
      if (!isKubernetesStatus(error, 404)) throw error;
      await this.core.createNamespacedSecret({ namespace, body: secret });
    }
  }
}

export function primaryWatchPath(options: {
  group: string;
  version: string;
  plural: string;
  scope: CustomResourceScope;
  namespace?: string;
}): string {
  const prefix = `/apis/${options.group}/${options.version}`;
  return options.scope === "Namespaced" && options.namespace
    ? `${prefix}/namespaces/${options.namespace}/${options.plural}`
    : `${prefix}/${options.plural}`;
}

export function objectWatchPath(reference: KubernetesObjectReference): string {
  const builtinPlural: Readonly<Record<string, string>> = {
    ConfigMap: "configmaps",
    DaemonSet: "daemonsets",
    Deployment: "deployments",
    Job: "jobs",
    Pod: "pods",
    Secret: "secrets",
    Service: "services",
    StatefulSet: "statefulsets",
  };
  const plural = reference.plural ?? builtinPlural[reference.kind];
  if (!plural) {
    throw new Error(
      `observe() must include plural for custom kind ${reference.apiVersion}/${reference.kind}`,
    );
  }
  const [group, version] = reference.apiVersion.includes("/")
    ? reference.apiVersion.split("/", 2)
    : [undefined, reference.apiVersion];
  const prefix = group ? `/apis/${group}/${version}` : `/api/${version}`;
  return reference.namespace
    ? `${prefix}/namespaces/${reference.namespace}/${plural}`
    : `${prefix}/${plural}`;
}

export function isKubernetesStatus(error: unknown, status: number): boolean {
  if (!error || typeof error !== "object") return false;
  const candidate = error as {
    code?: number;
    statusCode?: number;
    response?: { statusCode?: number; status?: number };
  };
  return (
    candidate.code === status ||
    candidate.statusCode === status ||
    candidate.response?.statusCode === status ||
    candidate.response?.status === status
  );
}
