import * as aws from "@pulumi/aws";
import * as pulumi from "@pulumi/pulumi";
import { Sizing } from "../shared/config";

export interface RdsResult {
  instance: aws.rds.Instance;
  connectionString: pulumi.Output<string>;
}

export function createRds(
  env: string,
  sizing: Sizing,
  vpcId: pulumi.Input<string>,
  subnetIds: pulumi.Input<string[]>,
  securityGroupId: pulumi.Input<string>,
  dbPassword: pulumi.Input<string>
): RdsResult {
  const subnetGroup = new aws.rds.SubnetGroup(`trex-${env}-db-subnet`, {
    subnetIds,
  });

  const parameters = new aws.rds.ParameterGroup(`trex-${env}-postgres`, {
    family: "postgres16",
    parameters: [{ name: "rds.logical_replication", value: "1", applyMethod: "pending-reboot" }],
  });

  const instance = new aws.rds.Instance(`trex-${env}-db`, {
    engine: "postgres",
    engineVersion: "16",
    parameterGroupName: parameters.name,
    instanceClass: sizing.dbInstanceClass,
    allocatedStorage: sizing.dbStorageGb,
    storageType: "gp3",
    dbName: "trex",
    username: "postgres",
    password: dbPassword,
    dbSubnetGroupName: subnetGroup.name,
    vpcSecurityGroupIds: [securityGroupId],
    multiAz: sizing.dbMultiAz,
    backupRetentionPeriod: sizing.dbMultiAz ? 7 : 1,
    skipFinalSnapshot: !sizing.dbMultiAz,
    finalSnapshotIdentifier: sizing.dbMultiAz ? `trex-${env}-db-final` : undefined,
    publiclyAccessible: false,
  });

  const connectionString = pulumi.interpolate`postgres://${instance.username}:${dbPassword}@${instance.endpoint}/${instance.dbName}?sslmode=require`;

  return { instance, connectionString };
}
