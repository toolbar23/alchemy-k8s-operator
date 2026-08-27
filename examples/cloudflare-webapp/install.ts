import * as Redacted from "effect/Redacted";
import type * as Config from "effect/Config";
import type * as Kubernetes from "alchemy/Kubernetes";
import { installOperator } from "../../src/alchemy.ts";
import definition from "./operator.config.ts";

/** A composable installer for cluster graphs already managed by Alchemy. */
export const installCloudflareWebAppOperator = (props: {
  cluster: Kubernetes.ClusterLike;
  image: string;
  namespace?: string;
  cloudflareCredentials?: {
    accountId: string;
    apiToken:
      | Redacted.Redacted<string>
      | Config.Config<Redacted.Redacted<string>>;
  };
}) =>
  installOperator("CloudflareWebAppOperator", definition, {
    cluster: props.cluster,
    name: "cloudflare-webapp-operator",
    namespace: props.namespace ?? "cloudflare-webapp-system",
    image: props.image,
    ...(props.cloudflareCredentials
      ? {
          credentials: {
            stringData: {
              CLOUDFLARE_ACCOUNT_ID: Redacted.make(
                props.cloudflareCredentials.accountId,
              ),
              CLOUDFLARE_API_TOKEN: props.cloudflareCredentials.apiToken,
            },
          },
        }
      : {}),
  });
