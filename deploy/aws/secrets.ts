import * as aws from "@pulumi/aws";
import * as pulumi from "@pulumi/pulumi";

import { requireStackSecrets } from "../shared/secrets";

export interface SecretsResult extends ReturnType<typeof requireStackSecrets> {
  authSecret: aws.secretsmanager.Secret;
  authSecretValue: aws.secretsmanager.SecretVersion;
  dbPassword: aws.secretsmanager.Secret;
  dbPasswordValue: aws.secretsmanager.SecretVersion;
}

export function createSecrets(env: string): SecretsResult {
  const cfg = new pulumi.Config("deploy");

  const secrets = requireStackSecrets();

  // Recovery window for AWS Secrets Manager soft-delete. Default 7 days
  // (AWS-recommended minimum for production). Operators can opt into immediate
  // deletion by explicitly setting `deploy:secretRecoveryWindowDays` to 0 — only
  // appropriate for short-lived dev stacks.
  const recoveryWindowInDays = cfg.getNumber("secretRecoveryWindowDays") ?? 7;

  const dbPassword = new aws.secretsmanager.Secret(`trex-${env}-db-password`, {
    name: `trex-${env}/db-password`,
    recoveryWindowInDays,
  });

  const dbPasswordValue = new aws.secretsmanager.SecretVersion(`trex-${env}-db-password-val`, {
    secretId: dbPassword.id,
    secretString: secrets.dbPasswordPlain,
  });

  const authSecret = new aws.secretsmanager.Secret(`trex-${env}-auth-secret`, {
    name: `trex-${env}/auth-secret`,
    recoveryWindowInDays,
  });

  const authSecretValue = new aws.secretsmanager.SecretVersion(`trex-${env}-auth-secret-val`, {
    secretId: authSecret.id,
    secretString: secrets.authSecretPlain,
  });

  return {
    authSecret,
    authSecretValue,
    dbPassword,
    dbPasswordValue,
    ...secrets,
  };
}
