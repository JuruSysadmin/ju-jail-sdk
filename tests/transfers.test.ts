import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import test from "node:test";
import { JuJailError, Sandbox } from "../src/index.js";

test("remote SDK separates data credentials, verifies 30 MiB, cancels in flight and preserves the old destination", async (t) => {
  const id = `j${"a".repeat(26)}`;
  const transferID = `j${"b".repeat(26)}`;
  const url = `https://${"a".repeat(32)}.r2.cloudflarestorage.com/private/key?signature=hidden`;
  const chunk = Buffer.alloc(64 * 1024, 37);
  const blocks = 480;
  const size = chunk.length * blocks;
  const digest = createHash("sha256");
  for (let index = 0; index < blocks; index++) digest.update(chunk);
  const expected = digest.digest("hex");
  let uploadAccepted = false;
  let complete = false;
  let released = 0;
  let invalid = false;
  let loseConfirmation = false;
  let hanging: AbortController | undefined;

  const objects = createServer(async (req, res) => {
    assert.equal(req.headers["cf-access-client-id"], undefined);
    assert.equal(req.headers["cf-access-client-secret"], undefined);
    if (req.method === "PUT") {
      assert.equal(req.headers["content-length"], String(size));
      assert.equal(req.headers["if-none-match"], "*");
      const hash = createHash("sha256");
      for await (const data of req) hash.update(data);
      assert.equal(hash.digest("hex"), expected);
      uploadAccepted = true;
      res.writeHead(200).end();
      return;
    }
    const rangeHeader = req.headers.range;
    assert(typeof rangeHeader === "string");
    const range = /^bytes=(\d+)-(\d+)$/.exec(rangeHeader);
    assert(range);
    const offset = Number(range[1]);
    const end = Number(range[2]);
    assert(offset >= 0 && end < size && end >= offset);
    res.writeHead(206, {
      "Content-Range": `bytes ${offset}-${end}/${size}`,
      "Content-Length": end - offset + 1,
    });
    if (hanging) {
      res.write(chunk);
      hanging.abort();
      return;
    }
    for (let index = offset; index <= end; index += chunk.length) {
      if (!res.write(chunk)) await once(res, "drain");
    }
    res.end();
  });
  objects.listen(0, "127.0.0.1");
  await once(objects, "listening");
  t.after(() => {
    objects.closeAllConnections();
    objects.close();
  });
  const address = objects.address();
  assert(address && typeof address !== "string");
  t.mock.method(https, "request", (target: URL, options: object) => {
    assert.equal(String(target), url);
    return httpRequest(`http://127.0.0.1:${address.port}/object`, options);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });

  const control: typeof fetch = async (input, init) => {
    const req = new Request(input, init);
    assert.equal(req.headers.get("cf-access-client-id"), "test-id");
    if (req.method === "GET") {
      return Response.json({
        id,
        state: "ready",
        expires_at: "2035-01-01T00:00:00Z",
      });
    }
    assert.match(req.url, /\/files\/transfers(?:\/j[b]+)?$/);
    if (req.method === "PUT") {
      assert(uploadAccepted);
      if (loseConfirmation) throw new Error("control response lost");
      complete = true;
      return new Response(null, { status: 204 });
    }
    if (req.method === "DELETE") {
      released++;
      return new Response(null, { status: 204 });
    }
    const inputBody = await req.json();
    assert(
      inputBody && typeof inputBody === "object" && "direction" in inputBody,
    );
    if (inputBody.direction === "upload") {
      assert("size" in inputBody && "sha256" in inputBody);
      assert.equal(inputBody.size, size);
      assert.equal(inputBody.sha256, expected);
    }
    return Response.json(
      {
        id: transferID,
        url,
        size,
        sha256: invalid ? "0".repeat(64) : expected,
        expires_at: "2035-01-01T00:00:00Z",
      },
      { status: 201 },
    );
  };
  const sandbox = await Sandbox.get(id, {
    baseUrl: "https://sandbox.example",
    timeoutMs: 15000,
    fetch: control,
    cloudflareAccess: { clientId: "test-id", clientSecret: "test-secret" },
  });
  function* source() {
    for (let index = 0; index < blocks; index++) yield chunk;
  }
  await sandbox.upload("test.bin", Readable.from(source()));
  assert(complete);

  const consumer = createHash("sha256");
  await sandbox.download(
    "test.bin",
    new Writable({
      write(bytes, _encoding, next) {
        consumer.update(bytes);
        next();
      },
    }),
  );
  assert.equal(consumer.digest("hex"), expected);
  assert.equal(released, 1);

  const directory = await mkdtemp(join(tmpdir(), "ju-jail-transfer-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const destination = join(directory, "test.bin");
  await writeFile(destination, "prior");
  invalid = true;
  await assert.rejects(
    sandbox.download("test.bin", destination),
    (err) => err instanceof JuJailError && err.kind === "protocol",
  );
  assert.equal(await readFile(destination, "utf8"), "prior");

  invalid = false;
  const controller = new AbortController();
  hanging = controller;
  await assert.rejects(
    sandbox.download("test.bin", destination, { signal: controller.signal }),
    (err) => err instanceof JuJailError && err.kind === "cancelled",
  );
  assert.equal(await readFile(destination, "utf8"), "prior");
  assert.equal(released, 3);

  loseConfirmation = true;
  await assert.rejects(
    sandbox.upload("test.bin", Readable.from(source())),
    (err) =>
      err instanceof JuJailError &&
      err.kind === "indeterminate" &&
      err.outcomeUnknown,
  );
  assert.equal(released, 4);
});
