#!/usr/bin/env bun
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { loadOperatorDefinition } from "./config.ts";
import { buildInstallation, normalizeKubernetesName } from "./installation.ts";
import type { KubernetesManifest } from "./types.ts";

const usage = `alchemy-k8s-operator generate \\
  --config ./operator.config.ts \\
  --image ghcr.io/acme/my-operator@sha256:... \\
  --version 1.0.0 \\
  --out ./dist [--name my-operator] [--namespace my-operator-system]`;

const documents = (objects: readonly KubernetesManifest[]) =>
  objects.map((object) => Bun.YAML.stringify(object).trim()).join("\n---\n") +
  "\n";

async function run(): Promise<void> {
  const [command, ...arguments_] = process.argv.slice(2);
  if (command !== "generate") throw new Error(`Usage:\n${usage}`);
  const flags = new Map<string, string>();
  for (let index = 0; index < arguments_.length; index += 2) {
    const flag = arguments_[index];
    const value = arguments_[index + 1];
    if (!flag?.startsWith("--") || !value || value.startsWith("--")) {
      throw new Error(`Expected --flag value pairs.\n\nUsage:\n${usage}`);
    }
    flags.set(flag.slice(2), value);
  }
  const config = flags.get("config");
  const image = flags.get("image");
  const version = flags.get("version");
  const output = flags.get("out");
  if (!config || !image || !version || !output) {
    throw new Error(`Missing a required option.\n\nUsage:\n${usage}`);
  }

  const definition = await loadOperatorDefinition(config);
  const name = normalizeKubernetesName(
    flags.get("name") ?? definition.crd.kind,
  );
  const namespace =
    flags.get("namespace") ?? `${name}-system`;
  const credentialSecret =
    flags.get("credential-secret") ?? `${name}-credentials`;
  const bundle = buildInstallation(definition, {
    name,
    namespace,
    image,
    credentialSecretName: credentialSecret,
    credentialSecretOptional: true,
  });
  const chartDirectory = join(output, "chart");
  const templateDirectory = join(chartDirectory, "templates");
  const crdDirectory = join(chartDirectory, "crds");
  await Promise.all([
    mkdir(templateDirectory, { recursive: true }),
    mkdir(crdDirectory, { recursive: true }),
  ]);

  const helmBundle = buildInstallation(definition, {
    name,
    namespace: "__RELEASE_NAMESPACE__",
    image: "__OPERATOR_IMAGE__",
    watchNamespaces: ["__WATCH_NAMESPACES__"],
    credentialSecretName: "__CREDENTIAL_SECRET__",
    credentialSecretOptional: true,
    imagePullPolicy: "IfNotPresent",
    serviceAccountAnnotations: {
      __SERVICE_ACCOUNT_ANNOTATION_KEY__: "__SERVICE_ACCOUNT_ANNOTATION_VALUE__",
    },
    imagePullSecrets: ["__IMAGE_PULL_SECRET__"],
  });
  const helmObjects = helmBundle.objects.filter(
    (object) =>
      object.kind !== "Namespace" &&
      object.kind !== "CustomResourceDefinition",
  );
  const deployment = helmObjects.find((object) => object.kind === "Deployment");
  if (!deployment) throw new Error("Generated installation has no Deployment");
  ((deployment.spec as any).template.spec.containers[0] as any).imagePullPolicy =
    "__IMAGE_PULL_POLICY__";
  ((deployment.spec as any).template.spec.volumes as any[])
    .find((volume) => volume.name === "credentials").secret.optional =
    "__CREDENTIALS_OPTIONAL__";
  const helmTemplate = documents(helmObjects)
    .replaceAll("__RELEASE_NAMESPACE__", "{{ .Release.Namespace }}")
    .replaceAll(
      "__OPERATOR_IMAGE__",
      '"{{ .Values.image.reference }}"',
    )
    .replaceAll(
      "__IMAGE_PULL_POLICY__",
      '"{{ .Values.image.pullPolicy }}"',
    )
    .replaceAll(
      "__WATCH_NAMESPACES__",
      '"{{ join "," .Values.watchNamespaces }}"',
    )
    .replaceAll(
      "__CREDENTIAL_SECRET__",
      '"{{ .Values.credentials.existingSecret }}"',
    )
    .replaceAll(
      "__CREDENTIALS_OPTIONAL__",
      "{{ .Values.credentials.optional }}",
    )
    .replaceAll(
      "{__SERVICE_ACCOUNT_ANNOTATION_KEY__: __SERVICE_ACCOUNT_ANNOTATION_VALUE__}",
      "{{ .Values.serviceAccount.annotations | toJson }}",
    )
    .replaceAll(
      "[{name: __IMAGE_PULL_SECRET__}]",
      "{{ .Values.imagePullSecrets | toJson }}",
    );

  await Promise.all([
    Bun.write(join(output, "install.yaml"), documents(bundle.objects)),
    Bun.write(
      join(output, "uninstall.yaml"),
      documents(bundle.uninstallObjects),
    ),
    Bun.write(
      join(output, "crd.yaml"),
      documents(
        bundle.objects.filter(
          (object) => object.kind === "CustomResourceDefinition",
        ),
      ),
    ),
    Bun.write(
      join(chartDirectory, "Chart.yaml"),
      Bun.YAML.stringify({
        apiVersion: "v2",
        name,
        description: `${definition.crd.kind} operator powered by Alchemy`,
        type: "application",
        version,
        appVersion: version,
      }),
    ),
    Bun.write(
      join(chartDirectory, "values.yaml"),
      Bun.YAML.stringify({
        image: {
          reference: image,
          pullPolicy: "IfNotPresent",
        },
        watchNamespaces: [],
        credentials: {
          existingSecret: credentialSecret,
          optional: true,
        },
        serviceAccount: { annotations: {} },
        imagePullSecrets: [],
      }),
    ),
    Bun.write(join(templateDirectory, "install.yaml"), helmTemplate),
    Bun.write(
      join(crdDirectory, `${bundle.names.crd}.yaml`),
      documents(
        bundle.objects.filter(
          (object) => object.kind === "CustomResourceDefinition",
        ),
      ),
    ),
    Bun.write(
      join(templateDirectory, "NOTES.txt"),
      `The ${definition.crd.kind} operator is installed in {{ .Release.Namespace }}.\n` +
        `Provider credentials are read from Secret {{ .Values.credentials.existingSecret }} when present.\n`,
    ),
    Bun.write(
      join(output, "README.md"),
      `# ${definition.crd.kind} operator installation\n\n` +
        `Install with Helm:\n\n` +
        `\`\`\`sh\nhelm upgrade --install ${name} ./chart --namespace ${namespace} --create-namespace\n\`\`\`\n\n` +
        `Or install the static manifests:\n\n` +
        `\`\`\`sh\nkubectl apply -f install.yaml\n\`\`\`\n\n` +
        `If the provider does not use workload identity, create the bootstrap Secret before installation:\n\n` +
        `\`\`\`sh\nkubectl -n ${namespace} create secret generic ${credentialSecret} --from-literal=PROVIDER_TOKEN='...'\n\`\`\`\n\n` +
        `The credential volume is optional by default so workload identity works without a Secret. Set ` +
        `\`credentials.optional=false\` in Helm when credentials must be present. CRDs and the namespace are retained during uninstall.\n`,
    ),
  ]);

  console.info(
    `Generated static manifests and Helm chart for ${definition.crd.kind} in ${output}`,
  );
}

run().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
