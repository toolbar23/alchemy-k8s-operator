import * as Alchemy from "alchemy";
import * as Docker from "alchemy/Docker";
import * as DockerK3s from "alchemy-docker-k3s";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

const clusterName = process.env.OPERATOR_E2E_CLUSTER_NAME;
if (!clusterName) throw new Error("OPERATOR_E2E_CLUSTER_NAME is required");

export default Alchemy.Stack(
  "OperatorLocalE2ECluster",
  {
    providers: Layer.mergeAll(Docker.providers(), DockerK3s.providers()),
    state: Alchemy.localState(),
  },
  Effect.gen(function* () {
    const cluster = yield* DockerK3s.Cluster(clusterName, {
      k3s: {
        channel: "v1.35",
        updateWindow: {
          days: [
            "Monday",
            "Tuesday",
            "Wednesday",
            "Thursday",
            "Friday",
            "Saturday",
            "Sunday",
          ],
          startTime: "00:00",
          endTime: "23:59",
          timeZone: "UTC",
        },
      },
    });
    return {
      name: cluster.name,
      endpoint: cluster.endpoint,
      kubeconfigPath: cluster.kubeconfigPath,
    };
  }),
);
