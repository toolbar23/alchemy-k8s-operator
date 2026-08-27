import * as Alchemy from "alchemy";
import * as Kubernetes from "alchemy/Kubernetes";
import * as Effect from "effect/Effect";
import { installOperator } from "../../src/alchemy.ts";
import definition from "./echo-operator.config.ts";

const kubeconfigPath = process.env.OPERATOR_E2E_KUBECONFIG;
const image = process.env.OPERATOR_E2E_IMAGE;
const imagePullPolicy = process.env.OPERATOR_E2E_IMAGE_PULL_POLICY;
if (!kubeconfigPath) throw new Error("OPERATOR_E2E_KUBECONFIG is required");
if (!image) throw new Error("OPERATOR_E2E_IMAGE is required");
if (imagePullPolicy !== "Always" && imagePullPolicy !== "IfNotPresent") {
  throw new Error(
    "OPERATOR_E2E_IMAGE_PULL_POLICY must be Always or IfNotPresent",
  );
}

export default Alchemy.Stack(
  "OperatorLocalE2EInstall",
  {
    providers: Kubernetes.providers(),
    state: Alchemy.localState(),
  },
  Effect.gen(function* () {
    return yield* installOperator("EchoOperator", definition, {
      cluster: Kubernetes.KubeConfig({ path: kubeconfigPath }),
      name: "echo-operator",
      namespace: "echo-operator-system",
      image,
      imagePullPolicy,
      watchNamespaces: ["default"],
      configMap: {
        name: "echo-operator-config",
        key: "operator.config.ts",
      },
    });
  }),
);
