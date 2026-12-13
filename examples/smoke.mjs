import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Readable, Writable } from "node:stream";
import { JuJailError, Sandbox } from "../dist/index.js";

const baseUrl = process.argv[2];
if (!baseUrl || process.getuid?.() === 0) {
  throw new Error(
    "Run the SDK smoke with an HTTPS API base URL as a non-root user",
  );
}
assert.equal(new URL(baseUrl).protocol, "https:");

const { CF_ACCESS_CLIENT_ID, CF_ACCESS_CLIENT_SECRET } = process.env;
assert.ok(
  CF_ACCESS_CLIENT_ID && CF_ACCESS_CLIENT_SECRET,
  "Access credentials are required",
);
const options = {
  baseUrl,
  templateId: "base",
  ttlSeconds: 240,
  timeoutMs: 135_000,
  cloudflareAccess: {
    clientId: CF_ACCESS_CLIENT_ID,
    clientSecret: CF_ACCESS_CLIENT_SECRET,
  },
};
for (const headers of [
  {},
  {
    "CF-Access-Client-Id": CF_ACCESS_CLIENT_ID,
    "CF-Access-Client-Secret": "invalid-smoke-credential",
  },
]) {
  const response = await fetch(new URL("/readyz", baseUrl), {
    headers,
    redirect: "manual",
    signal: AbortSignal.timeout(10_000),
  });
  await response.body?.cancel();
  assert.ok(
    [302, 401, 403].includes(response.status),
    "Access did not reject credentials",
  );
}
const ready = await fetch(new URL("/readyz", baseUrl), {
  headers: {
    "CF-Access-Client-Id": CF_ACCESS_CLIENT_ID,
    "CF-Access-Client-Secret": CF_ACCESS_CLIENT_SECRET,
  },
  redirect: "manual",
  signal: AbortSignal.timeout(10_000),
});
await ready.body?.cancel();
assert.equal(ready.status, 204, "Authenticated readiness failed");
console.log("Access credential checks and authenticated readiness passed");

const sandbox = await Sandbox.create(options);
try {
  const script = "printf 'sdk stdout\\n'; printf 'sdk stderr\\n' >&2; exit 7\n";
  await sandbox.writeFile("sdk-smoke.sh", script);
  assert.equal((await sandbox.readFile("sdk-smoke.sh")).toString(), script);
  const result = await sandbox.runCommand("/bin/sh", [
    "/run/ju-jail-files/workspace/sdk-smoke.sh",
  ]);
  assert.equal(result.exitCode, 7);
  assert.equal(result.stdout.toString(), "sdk stdout\n");
  assert.equal(result.stderr.toString(), "sdk stderr\n");
  console.log("Sandbox creation, small files and command execution passed");

  const expectedBytes = 30 * 1024 * 1024;
  const chunk = Buffer.alloc(64 * 1024);
  for (let i = 0; i < chunk.length; i++) chunk[i] = i % 251;
  const expectedHash = createHash("sha256");
  function* source() {
    for (let offset = 0; offset < expectedBytes; offset += chunk.length) {
      expectedHash.update(chunk);
      yield chunk;
    }
  }
  const uploadStarted = performance.now();
  await sandbox.upload(
    "proof.bin",
    Readable.from(source(), { objectMode: false }),
  );
  console.log(
    `30 MiB upload confirmed in ${Math.round(performance.now() - uploadStarted)} ms`,
  );
  const actualHash = createHash("sha256");
  let actualBytes = 0;
  const downloadStarted = performance.now();
  await sandbox.download(
    "proof.bin",
    new Writable({
      write(data, _encoding, done) {
        actualHash.update(data);
        actualBytes += data.length;
        done();
      },
    }),
  );
  assert.equal(actualBytes, expectedBytes);
  console.log(
    `30 MiB download completed in ${Math.round(performance.now() - downloadStarted)} ms`,
  );
  const digest = expectedHash.digest("hex");
  assert.equal(actualHash.digest("hex"), digest);
  const guestHash = await sandbox.runCommand("/usr/bin/sha256sum", [
    "/run/ju-jail-files/workspace/proof.bin",
  ]);
  assert.equal(guestHash.exitCode, 0);
  assert.equal(guestHash.stdout.toString().split(" ", 1)[0], digest);

  const controller = new AbortController();
  await assert.rejects(
    sandbox.download(
      "proof.bin",
      new Writable({
        write(_data, _encoding, done) {
          controller.abort();
          done();
        },
      }),
      { signal: controller.signal },
    ),
    (error) => error instanceof JuJailError && error.kind === "cancelled",
  );
  console.log(
    "SDK command, 30 MiB transfer, SHA-256 and cancellation verified",
  );
} finally {
  await sandbox.stop();
}

const replacement = await Sandbox.create(options);
try {
  assert.notEqual(replacement.id, sandbox.id);
  await assert.rejects(
    replacement.readFile("proof.bin"),
    (error) => error instanceof JuJailError && error.kind === "not_found",
  );
  if (remote) {
    // This deployment has two slots. Hold both to prove capacity was restored.
    const second = await Sandbox.create(options);
    await second.stop();
  }
  console.log("SDK admission slot reused and replacement workspace verified");
} finally {
  await replacement.stop();
}
