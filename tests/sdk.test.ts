import assert from "node:assert/strict";
import test from "node:test";
import type { ErrorKind } from "../src/index.js";
import { JuJailError, Sandbox } from "../src/index.js";

const id = `j${"a".repeat(26)}`;
const instance = `/v1/sandboxes/${id}`;
const snapshot = { id, state: "ready", expires_at: "2035-11-12T08:00:00Z" };
const local = {
  baseUrl: "https://127.0.0.1:8080",
  timeoutMs: 135_000,
} as const;

function json(data: object, status = 200): Response {
  return Response.json(data, { status });
}

function problem(code: string, status: number): Response {
  return new Response(
    JSON.stringify({
      type: `urn:ju-jail:problem:${code}`,
      title: code,
      status,
      code,
      request_id: "request-1",
    }),
    { status, headers: { "Content-Type": "application/problem+json" } },
  );
}

function hasKind(kind: ErrorKind, detail?: string) {
  return (error: unknown): boolean =>
    error instanceof JuJailError &&
    error.kind === kind &&
    (detail === undefined || error.code === detail);
}

test("creates with an explicit or generated key, queries and never replays a mutation", async () => {
  const seen: Request[] = [];
  const fake: typeof fetch = async (input, init) => {
    const req = new Request(input, init);
    seen.push(req);
    return json(snapshot, req.method === "POST" ? 201 : 200);
  };
  const created = await Sandbox.create({
    templateId: "base",
    fetch: fake,
    baseUrl: "https://sandbox-api.example",
    cloudflareAccess: { clientId: "client-id", clientSecret: "client-secret" },
    ttlSeconds: 40,
    idempotencyKey: "same-request",
    timeoutMs: local.timeoutMs,
  });
  const inspected = await Sandbox.get(id, { ...local, fetch: fake });
  await Sandbox.create({ ...local, templateId: "base", fetch: fake });
  assert.equal(created.id, id);
  assert.equal(created.expiresAt, snapshot.expires_at);
  assert.equal(inspected.state, "ready");
  const [post, get, automatic] = seen;
  assert(post && get && automatic);
  assert.deepEqual(await post.json(), { template_id: "base", ttl_seconds: 40 });
  assert.equal(post.headers.get("Idempotency-Key"), "same-request");
  assert.equal(post.headers.get("CF-Access-Client-Id"), "client-id");
  assert.equal(post.headers.get("CF-Access-Client-Secret"), "client-secret");
  assert.equal(post.url, "https://sandbox-api.example/v1/sandboxes");
  assert.equal(get.url, `https://127.0.0.1:8080${instance}`);
  const generatedKey = automatic.headers.get("Idempotency-Key");
  assert(generatedKey !== null);
  assert.match(generatedKey, /^[0-9a-f-]{36}$/);
  assert.equal(seen.length, 3);
});

test("decodes confirmed nonzero exit status, stdout and stderr without inserting a shell", async () => {
  const signal = new AbortController();
  const fake: typeof fetch = async (input, init) => {
    const req = new Request(input, init);
    if (req.method === "GET") return json(snapshot);
    assert.equal(new URL(req.url).pathname, `${instance}/exec`);
    assert.equal(req.method, "POST");
    assert.deepEqual(await req.json(), {
      path: "/bin/program",
      args: ["x; y"],
      dir: "/workspace",
      env: [{ name: "LANG", value: "C" }],
      timeout_ns: 250_000_000,
    });
    return json({
      exit_code: 17,
      stdout: Buffer.from([0x00, 0xff, 0x61]).toString("base64"),
      stderr: Buffer.from("warning").toString("base64"),
    });
  };
  const sandbox = await Sandbox.get(id, { ...local, fetch: fake });
  const result = await sandbox.runCommand("/bin/program", ["x; y"], {
    cwd: "/workspace",
    timeoutMs: 250,
    env: [{ name: "LANG", value: "C" }],
    signal: signal.signal,
  });
  assert.deepEqual(result, {
    exitCode: 17,
    stdout: Buffer.from([0, 255, 97]),
    stderr: Buffer.from("warning"),
  });
});

test("writes text and reads exact binary bytes; a pending stop requires an explicit repeat", async () => {
  let stops = 0;
  const fake: typeof fetch = async (input, init) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    if (url.pathname === instance && req.method === "GET")
      return json(snapshot);
    if (req.method === "DELETE") {
      stops++;
      return stops === 1
        ? new Response(null, { status: 202, headers: { "Retry-After": "1" } })
        : new Response(null, { status: 204 });
    }
    assert.equal(url.pathname, `${instance}/files`);
    assert.equal(url.searchParams.get("path"), "data/a + b.bin");
    if (req.method === "PUT") {
      assert.equal(req.headers.get("Content-Type"), "application/octet-stream");
      assert.equal(await req.text(), "ação");
      return new Response(null, { status: 204 });
    }
    return new Response(Buffer.from([0, 255, 3]), {
      headers: { "Content-Type": "application/octet-stream" },
    });
  };
  const sandbox = await Sandbox.get(id, { ...local, fetch: fake });
  await sandbox.writeFile("data/a + b.bin", "ação");
  assert.deepEqual(
    await sandbox.readFile("data/a + b.bin"),
    Buffer.from([0, 255, 3]),
  );
  await assert.rejects(
    sandbox.stop(),
    (error) =>
      error instanceof JuJailError &&
      error.kind === "cleanup_pending" &&
      error.retryAfterSeconds === 1,
  );
  assert.equal(stops, 1);
  await sandbox.stop();
  assert.equal(stops, 2);
});

test("preserves problem codes, correlation and indeterminate creation key", async () => {
  const cases = [
    ["capacity", 503, "capacity"],
    ["not_found", 404, "not_found"],
    ["deadline_exceeded", 504, "timeout"],
    ["canceled", 408, "cancelled"],
    ["size_limit", 413, "limit"],
    ["outcome_unknown", 502, "indeterminate"],
    ["guest_transport", 502, "transport"],
    ["file_integrity", 409, "protocol"],
    ["idempotency_conflict", 409, "http"],
    ["invalid_request", 400, "http"],
  ] as const;
  for (const [code, status, kind] of cases) {
    await assert.rejects(
      Sandbox.create({
        templateId: "base",
        ...local,
        fetch: async () => problem(code, status),
        idempotencyKey: "stable-key",
      }),
      (error) =>
        error instanceof JuJailError &&
        error.kind === kind &&
        error.code === code &&
        error.requestId === "request-1" &&
        error.status === status &&
        error.idempotencyKey === "stable-key" &&
        error.outcomeUnknown === (kind === "indeterminate"),
    );
  }
  let calls = 0;
  await assert.rejects(
    Sandbox.create({
      templateId: "base",
      ...local,
      fetch: async () => {
        calls++;
        throw new Error("socket closed");
      },
      idempotencyKey: "stable-key",
    }),
    (error) =>
      error instanceof JuJailError &&
      error.kind === "transport" &&
      error.outcomeUnknown &&
      error.idempotencyKey === "stable-key",
  );
  assert.equal(calls, 1);
});

test("rejects invalid statuses, bodies and non-HTTPS destinations", async () => {
  for (const baseUrl of [
    "http://127.0.0.1:8080",
    "http://example.org",
    "http://localhost:8080",
    "https://user@api.example",
    "https://api.example/base",
  ]) {
    await assert.rejects(
      Sandbox.get(id, { baseUrl, timeoutMs: local.timeoutMs }),
      TypeError,
    );
  }
  await assert.rejects(
    Sandbox.get(id, {
      ...local,
      fetch: async () => json({ ...snapshot, state: "invented" }),
    }),
    hasKind("protocol"),
  );
  await assert.rejects(
    Sandbox.create({
      templateId: "base",
      ...local,
      fetch: async () => json(snapshot, 202),
    }),
    hasKind("protocol"),
  );
  await assert.rejects(
    Sandbox.get(id, {
      ...local,
      fetch: async () => new Response("<html>", { status: 503 }),
    }),
    hasKind("protocol"),
  );
  await assert.rejects(
    Sandbox.get(id, {
      ...local,
      fetch: async () =>
        new Response("{oops", {
          headers: { "Content-Type": "application/json" },
        }),
    }),
    hasKind("protocol"),
  );
  const sandbox = await Sandbox.get(id, {
    ...local,
    fetch: async (input) =>
      String(input).endsWith("/exec")
        ? json({ exit_code: 0, stdout: "??" })
        : json(snapshot),
  });
  await assert.rejects(sandbox.runCommand("/bin/echo"), hasKind("protocol"));
});

test("pre-aborted mutation sends nothing and is not indeterminate", async () => {
  const stop = new AbortController();
  stop.abort();
  let sent = 0;
  await assert.rejects(
    Sandbox.create({
      templateId: "base",
      ...local,
      signal: stop.signal,
      fetch: async () => {
        sent++;
        return json(snapshot, 201);
      },
    }),
    (error) =>
      error instanceof JuJailError &&
      error.kind === "cancelled" &&
      !error.outcomeUnknown,
  );
  assert.equal(sent, 0);
});

test("requires complete Access credentials and refuses HTTP baseUrl", async () => {
  await assert.rejects(
    Sandbox.create({
      templateId: "base",
      baseUrl: "http://api.example",
      timeoutMs: local.timeoutMs,
      cloudflareAccess: { clientId: "client-id", clientSecret: "secret" },
    }),
    TypeError,
  );
  await assert.rejects(
    Sandbox.create({
      templateId: "base",
      baseUrl: "https://api.example",
      timeoutMs: local.timeoutMs,
      cloudflareAccess: { clientId: "client-id", clientSecret: "" },
    }),
    TypeError,
  );
});

test("does not follow redirects for requests carrying Access credentials", async () => {
  let calls = 0;
  let redirectMode: string | undefined;
  await assert.rejects(
    Sandbox.create({
      templateId: "base",
      baseUrl: "https://sandbox-api.example",
      timeoutMs: local.timeoutMs,
      cloudflareAccess: { clientId: "client-id", clientSecret: "secret" },
      fetch: async (_input, init) => {
        calls += 1;
        redirectMode = init?.redirect;
        return new Response(null, {
          status: 302,
          headers: { Location: "https://other.example/collect" },
        });
      },
    }),
    JuJailError,
  );
  assert.equal(calls, 1);
  assert.equal(redirectMode, "manual");
});

test("applies the HTTP deadline to a stalled response", async () => {
  const sandbox = await Sandbox.get(id, {
    ...local,
    timeoutMs: 50,
    fetch: async (input, init) => {
      if (String(input).includes("/files")) {
        await new Promise<void>((_, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(init.signal?.reason),
          );
        });
      }
      return json(snapshot);
    },
  });
  await assert.rejects(sandbox.readFile("stall"), hasKind("timeout"));
});
