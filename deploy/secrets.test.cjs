const assert = require("node:assert/strict");
const { test } = require("node:test");
const pulumi = require("@pulumi/pulumi");
const { requireStackSecrets } = require("./bin/shared/secrets.js");

const config = {
  "deploy:dbPassword": "test-db",
  "deploy:authSecret": "test-auth",
  "deploy:rootKey": Buffer.alloc(32, 1).toString("base64"),
};

for (const key of Object.keys(config)) {
  test(`requires ${key} before provisioning`, () => {
    const partial = { ...config };
    delete partial[key];
    pulumi.runtime.setAllConfig(partial);
    assert.throws(requireStackSecrets, new RegExp(key));
  });
}

test("returns the configured values as Pulumi secrets", async () => {
  pulumi.runtime.setAllConfig(config);
  const { dbPasswordPlain, authSecretPlain, rootKey } = requireStackSecrets();
  for (const [output, key] of [
    [dbPasswordPlain, "deploy:dbPassword"],
    [authSecretPlain, "deploy:authSecret"],
    [rootKey, "deploy:rootKey"],
  ]) {
    assert.equal(await pulumi.isSecret(output), true);
    assert.equal(await output.promise(), config[key]);
  }
});
