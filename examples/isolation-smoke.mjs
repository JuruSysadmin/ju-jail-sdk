import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { JuJailError, Sandbox } from "../dist/index.js";

const baseUrl = process.env.JU_JAIL_BASE_URL;
assert.equal(new URL(baseUrl).protocol, "https:");

const firstId = process.env.CF_ACCESS_CLIENT_ID;
const secondId = process.env.SMOKE_SECOND_CLIENT_ID;
const firstSecret = process.env.CF_ACCESS_CLIENT_SECRET;
const secondSecret = process.env.SMOKE_SECOND_CLIENT_SECRET;
assert.ok(
  firstId && secondId && firstId !== secondId,
  "Two distinct Access client IDs are required",
);
assert.ok(firstSecret && secondSecret, "Both Access secrets are required");

const first = {
  baseUrl,
  timeoutMs: 135_000,
  cloudflareAccess: { clientId: firstId, clientSecret: firstSecret },
};
const second = {
  baseUrl,
  timeoutMs: 135_000,
  cloudflareAccess: { clientId: secondId, clientSecret: secondSecret },
};

function control(path, options, method, body) {
  return fetch(new URL(path, baseUrl), {
    method,
    redirect: "manual",
    signal: AbortSignal.timeout(15_000),
    headers: {
      "CF-Access-Client-Id": options.cloudflareAccess.clientId,
      "CF-Access-Client-Secret": options.cloudflareAccess.clientSecret,
      ...(body && {
        "content-type": "application/json",
        "idempotency-key": randomUUID(),
      }),
    },
    ...(body && { body: JSON.stringify(body) }),
  });
}

async function checkTransferOwnership(sandbox) {
  const path = `/v1/sandboxes/${sandbox.id}/files/transfers`;
  const response = await control(path, first, "POST", {
    direction: "upload",
    path: "isolation.bin",
    size: 1,
    sha256: createHash("sha256").update("x").digest("hex"),
  });
  assert.equal(response.status, 201);
  const lease = await response.json();
  assert.match(lease.id, /^j[a-z2-7]{26}$/);
  const leasePath = `${path}/${lease.id}`;
  try {
    const rejected = await control(leasePath, second, "PUT");
    await rejected.body?.cancel();
    assert.equal(rejected.status, 404);
  } finally {
    const cleanup = await control(leasePath, first, "DELETE");
    assert.equal(cleanup.status, 204);
  }
}

async function checkSandboxOwnership(sandbox) {
  const path = `/v1/sandboxes/${sandbox.id}`;
  for (const [method, target, body] of [
    ["GET", `${path}/files?path=isolation.bin`],
    ["POST", `${path}/exec`, { path: "/bin/true" }],
    ["DELETE", path],
  ]) {
    const rejected = await control(target, first, method, body);
    await rejected.body?.cancel();
    assert.equal(rejected.status, 404);
  }
}

const owned = await Sandbox.create({
  ...first,
  templateId: "base",
  ttlSeconds: 120,
});
try {
  const other = await Sandbox.create({
    ...second,
    templateId: "base",
    ttlSeconds: 120,
  });
  try {
    await assert.rejects(
      Sandbox.get(owned.id, second),
      (error) => error instanceof JuJailError && error.kind === "not_found",
    );
    await assert.rejects(
      Sandbox.get(other.id, first),
      (error) => error instanceof JuJailError && error.kind === "not_found",
    );
    await Sandbox.get(owned.id, first);
    await Sandbox.get(other.id, second);
    await checkSandboxOwnership(other);
    await checkTransferOwnership(owned);
    await Sandbox.get(other.id, second);
  } finally {
    await other.stop();
  }
} finally {
  await owned.stop();
}

console.log(
  "Both identities managed their own sandbox. Cross-principal lookup, file read, execution, stop and transfer confirmation returned 404.",
);
