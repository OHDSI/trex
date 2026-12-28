import * as pulumi from "@pulumi/pulumi";

export function requireStackSecrets() {
  const config = new pulumi.Config("deploy");
  return {
    dbPasswordPlain: config.requireSecret("dbPassword"),
    authSecretPlain: config.requireSecret("authSecret"),
    rootKey: config.requireSecret("rootKey"),
  };
}
