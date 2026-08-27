import { buildCrd, crdName } from "./crd.ts";
import type {
  InstallationBundle,
  InstallationOptions,
  KubernetesManifest,
  KubernetesPolicyRule,
  OperatorDefinition,
} from "./types.ts";

export function normalizeKubernetesName(value: string): string {
  const normalized = value
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 63)
    .replace(/-+$/g, "");
  if (!normalized) throw new Error(`Cannot turn '${value}' into a Kubernetes name`);
  return normalized;
}

export function buildInstallation(
  definition: OperatorDefinition<any, any>,
  options: InstallationOptions,
): InstallationBundle {
  const name = normalizeKubernetesName(options.name);
  const labels = {
    "app.kubernetes.io/name": name,
    "app.kubernetes.io/part-of": "alchemy-k8s-operator",
    "app.kubernetes.io/managed-by": "alchemy-k8s-operator",
  };
  const serviceAccountName = `${name}-controller`;
  const clusterRoleName = `${name}-controller`;
  const stateRoleName = `${name}-state`;
  const deploymentName = `${name}-controller`;
  const finalizer = `${definition.crd.group}/alchemy`;
  const apiPath = `${definition.crd.group}/${definition.crd.version}`;
  const baseCustomResourceRules: KubernetesPolicyRule[] = [
    {
      apiGroups: [definition.crd.group],
      resources: [definition.crd.plural],
      verbs: ["get", "list", "watch", "patch", "update"],
    },
    {
      apiGroups: [definition.crd.group],
      resources: [
        `${definition.crd.plural}/status`,
        `${definition.crd.plural}/finalizers`,
      ],
      verbs: ["get", "patch", "update"],
    },
  ];

  const objects: KubernetesManifest[] = [
    {
      apiVersion: "v1",
      kind: "Namespace",
      metadata: { name: options.namespace, labels },
    },
    buildCrd(definition),
    {
      apiVersion: "v1",
      kind: "ServiceAccount",
      metadata: {
        name: serviceAccountName,
        namespace: options.namespace,
        labels,
        ...(options.serviceAccountAnnotations
          ? { annotations: { ...options.serviceAccountAnnotations } }
          : {}),
      },
      automountServiceAccountToken: true,
    },
    {
      apiVersion: "rbac.authorization.k8s.io/v1",
      kind: "ClusterRole",
      metadata: { name: clusterRoleName, labels },
      rules: [...baseCustomResourceRules, ...definition.kubernetesPermissions].map(
        (rule) => ({
          ...rule,
          apiGroups: [...rule.apiGroups],
          resources: [...rule.resources],
          verbs: [...rule.verbs],
          ...(rule.resourceNames
            ? { resourceNames: [...rule.resourceNames] }
            : {}),
        }),
      ),
    },
    {
      apiVersion: "rbac.authorization.k8s.io/v1",
      kind: "ClusterRoleBinding",
      metadata: { name: clusterRoleName, labels },
      roleRef: {
        apiGroup: "rbac.authorization.k8s.io",
        kind: "ClusterRole",
        name: clusterRoleName,
      },
      subjects: [
        {
          kind: "ServiceAccount",
          name: serviceAccountName,
          namespace: options.namespace,
        },
      ],
    },
    {
      apiVersion: "rbac.authorization.k8s.io/v1",
      kind: "Role",
      metadata: { name: stateRoleName, namespace: options.namespace, labels },
      rules: [
        {
          apiGroups: [""],
          resources: ["secrets"],
          verbs: ["get", "list", "watch", "create", "update", "patch", "delete"],
        },
      ],
    },
    {
      apiVersion: "rbac.authorization.k8s.io/v1",
      kind: "RoleBinding",
      metadata: { name: stateRoleName, namespace: options.namespace, labels },
      roleRef: {
        apiGroup: "rbac.authorization.k8s.io",
        kind: "Role",
        name: stateRoleName,
      },
      subjects: [
        {
          kind: "ServiceAccount",
          name: serviceAccountName,
          namespace: options.namespace,
        },
      ],
    },
    {
      apiVersion: "apps/v1",
      kind: "Deployment",
      metadata: { name: deploymentName, namespace: options.namespace, labels },
      spec: {
        replicas: 1,
        strategy: { type: "Recreate" },
        selector: { matchLabels: { "app.kubernetes.io/name": name } },
        template: {
          metadata: { labels },
          spec: {
            serviceAccountName,
            automountServiceAccountToken: true,
            ...(options.imagePullSecrets?.length
              ? {
                  imagePullSecrets: options.imagePullSecrets.map((secretName) => ({
                    name: secretName,
                  })),
                }
              : {}),
            securityContext: {
              runAsNonRoot: true,
              seccompProfile: { type: "RuntimeDefault" },
            },
            containers: [
              {
                name: "operator",
                image: options.image,
                imagePullPolicy: options.imagePullPolicy ?? "IfNotPresent",
                workingDir: "/tmp/alchemy",
                env: [
                  { name: "OPERATOR_NAMESPACE", value: options.namespace },
                  { name: "OPERATOR_NAME", value: name },
                  { name: "OPERATOR_FINALIZER", value: finalizer },
                  { name: "ALCHEMY_STAGE", value: "kubernetes" },
                  { name: "CI", value: "true" },
                  { name: "HOME", value: "/tmp/alchemy" },
                  {
                    name: "NODE_EXTRA_CA_CERTS",
                    value:
                      "/var/run/secrets/kubernetes.io/serviceaccount/ca.crt",
                  },
                  ...(options.watchNamespaces
                    ? [
                        {
                          name: "WATCH_NAMESPACE",
                          value: options.watchNamespaces.join(","),
                        },
                      ]
                    : []),
                  ...(options.configMap
                    ? [
                        {
                          name: "OPERATOR_CONFIG",
                          value: `/app/operator-config/${options.configMap.key}`,
                        },
                      ]
                    : []),
                ],
                ports: [{ name: "health", containerPort: 8081 }],
                readinessProbe: {
                  httpGet: { path: "/readyz", port: "health" },
                  initialDelaySeconds: 2,
                  periodSeconds: 5,
                },
                livenessProbe: {
                  httpGet: { path: "/healthz", port: "health" },
                  initialDelaySeconds: 5,
                  periodSeconds: 10,
                },
                securityContext: {
                  allowPrivilegeEscalation: false,
                  readOnlyRootFilesystem: true,
                  capabilities: { drop: ["ALL"] },
                },
                volumeMounts: [
                  { name: "alchemy-work", mountPath: "/tmp/alchemy" },
                  ...(options.credentialSecretName
                    ? [
                        {
                          name: "credentials",
                          mountPath: "/var/run/alchemy-k8s-operator/credentials",
                          readOnly: true,
                        },
                      ]
                    : []),
                  ...(options.configMap
                    ? [
                        {
                          name: "operator-config",
                          mountPath: "/app/operator-config",
                          readOnly: true,
                        },
                      ]
                    : []),
                ],
              },
            ],
            volumes: [
              { name: "alchemy-work", emptyDir: {} },
              ...(options.credentialSecretName
                ? [
                    {
                      name: "credentials",
                      secret: {
                        secretName: options.credentialSecretName,
                        optional: options.credentialSecretOptional ?? false,
                      },
                    },
                  ]
                : []),
              ...(options.configMap
                ? [
                    {
                      name: "operator-config",
                      configMap: {
                        name: options.configMap.name,
                        items: [
                          { key: options.configMap.key, path: options.configMap.key },
                        ],
                      },
                    },
                  ]
                : []),
            ],
          },
        },
      },
    },
  ];

  return {
    objects,
    uninstallObjects: objects.filter(
      (object) =>
        object.kind !== "CustomResourceDefinition" && object.kind !== "Namespace",
    ),
    names: {
      namespace: options.namespace,
      serviceAccount: serviceAccountName,
      deployment: deploymentName,
      crd: crdName(definition.crd),
    },
  };
}
