import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import type { ClientRequest, IncomingMessage } from "node:http";
import { request } from "node:https";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Readable, Transform, Writable } from "node:stream";
import { finished, pipeline } from "node:stream/promises";
import { isRecord, JuJailError, parseJSON } from "./errors.js";
import type { operations } from "./generated/openapi.js";
import {
  expectMedia,
  expectStatus,
  responseBytes,
  type Transport,
} from "./transport.js";
import type { DownloadDestination, UploadSource } from "./types.js";

type Lease =
  operations["startFileTransfer"]["responses"][201]["content"]["application/json"];
const maxBytes = 40 * 1024 * 1024;
const rangeBytes = 4 * 1024 * 1024;

type ByteRange = { offset: number; length: number };

async function scratch(
  base: string,
  prefix: string,
  operation: (file: string) => Promise<void>,
): Promise<void> {
  const dir = await mkdtemp(join(base, prefix));
  const remove = () => rm(dir, { recursive: true, force: true });
  try {
    await operation(join(dir, "data"));
  } catch (error) {
    try {
      await remove();
    } catch (cleanup) {
      const cause = new AggregateError(
        [error, cleanup],
        "Transfer and local cleanup failed",
      );
      if (error instanceof JuJailError) throw error.with({ cause });
      throw cause;
    }
    throw error;
  }
  try {
    await remove();
  } catch (cause) {
    throw new JuJailError(
      "cleanup_pending",
      "Transfer completed but local cleanup failed",
      { cause },
    );
  }
}

export async function atomicDownload(
  path: string,
  signal: AbortSignal,
  download: (writer: Writable) => Promise<void>,
): Promise<void> {
  const destination = resolve(path);
  await scratch(dirname(destination), ".ju-jail-", async (staged) => {
    const writer = createWriteStream(staged, { mode: 0o600 });
    const closed = finished(writer).catch(() => undefined);
    try {
      await download(writer);
      signal.throwIfAborted();
      await rename(staged, destination);
    } finally {
      writer.destroy();
      await closed;
    }
  });
}

function protocol(message: string): JuJailError {
  return new JuJailError("protocol", message);
}

function isLease(value: unknown): value is Lease {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    /^j[a-z2-7]{26}$/.test(value.id) &&
    Number.isSafeInteger(value.size) &&
    typeof value.size === "number" &&
    value.size >= 0 &&
    value.size <= maxBytes &&
    typeof value.sha256 === "string" &&
    /^[a-f0-9]{64}$/.test(value.sha256) &&
    typeof value.expires_at === "string" &&
    (value.url === undefined || typeof value.url === "string")
  );
}

async function reserve(
  transport: Transport,
  route: string,
  body: operations["startFileTransfer"]["requestBody"]["content"]["application/json"],
  signal: AbortSignal,
): Promise<Lease> {
  const response = await transport.fetch(
    route,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "idempotency-key": randomUUID(),
      },
      body: JSON.stringify(body),
    },
    signal,
  );
  await expectStatus(response, 201);
  await expectMedia(response, "application/json");
  let value: unknown;
  try {
    value = parseJSON(await responseBytes(response));
  } catch {
    throw protocol("Invalid Ju-Jail transfer response");
  }
  if (!isLease(value)) throw protocol("Invalid Ju-Jail transfer metadata");
  return value;
}

function objectURL(value: string | undefined): URL {
  if (value === undefined || value.length === 0) {
    throw protocol("Temporary object URL is missing");
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw protocol("Invalid temporary object URL");
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.port ||
    !/^[0-9a-f]{32}\.r2\.cloudflarestorage\.com$/.test(url.hostname)
  ) {
    throw protocol("Unexpected temporary object origin");
  }
  return url;
}

function meter(limit: number): {
  stream: Transform;
  result: () => { size: number; sha256: string };
} {
  const digest = createHash("sha256");
  let size = 0;
  return {
    stream: new Transform({
      transform(chunk: Buffer, _encoding, done) {
        size += chunk.length;
        if (size > limit) {
          done(new JuJailError("limit", "Transfer exceeded its byte limit"));
          return;
        }
        digest.update(chunk);
        done(null, chunk);
      },
    }),
    result: () => ({ size, sha256: digest.digest("hex") }),
  };
}

async function dataPath(
  url: URL,
  signal: AbortSignal,
  file: string,
  expected: Lease,
  method: "PUT" | "GET",
  range?: ByteRange,
): Promise<void> {
  const last = range && range.offset + range.length - 1;
  const headers =
    method === "PUT"
      ? {
          "content-length": String(expected.size),
          "if-none-match": "*",
        }
      : range
        ? { range: `bytes=${range.offset}-${last}` }
        : {};
  let outgoing: ClientRequest;
  try {
    outgoing = request(url, { method, headers, signal, agent: false });
  } catch {
    signal.throwIfAborted();
    throw new JuJailError(
      "transport",
      "Temporary storage request could not start",
    );
  }
  const incoming = new Promise<IncomingMessage>((resolve, reject) => {
    outgoing.once("response", resolve);
    outgoing.on("error", reject);
  });
  const sent =
    method === "PUT"
      ? pipeline(createReadStream(file), outgoing, { signal }).then(
          () => undefined as unknown,
          (cause: unknown) => cause,
        )
      : undefined;
  if (method === "GET") outgoing.end();
  const expectedStatus = range !== undefined ? 206 : 200;
  const byteLimit = range !== undefined ? range.length : expected.size;
  try {
    const response: IncomingMessage = await incoming;
    const statusCode = response.statusCode;
    if (statusCode === undefined) {
      response.destroy();
      throw new JuJailError(
        "protocol",
        "Temporary storage omitted HTTP status",
      );
    }
    if (statusCode !== expectedStatus) {
      response.destroy();
      throw new JuJailError(
        "transport",
        "Temporary storage rejected the transfer",
        { status: statusCode },
      );
    }
    if (method === "PUT") {
      response.destroy();
      const failure = await sent;
      if (failure !== undefined) {
        signal.throwIfAborted();
        throw new JuJailError(
          "transport",
          "Temporary storage transfer failed",
          {
            cause: failure,
          },
        );
      }
      return;
    }
    if (range !== undefined) {
      const contentRange = response.headers["content-range"];
      if (contentRange !== `bytes ${range.offset}-${last}/${expected.size}`) {
        throw protocol("Temporary storage returned the wrong byte range");
      }
    }
    const measured = meter(byteLimit);
    await pipeline(
      response,
      measured.stream,
      createWriteStream(
        file,
        range !== undefined
          ? { flags: "r+", start: range.offset }
          : { mode: 0o600 },
      ),
      { signal },
    );
    const actual = measured.result();
    if (actual.size !== byteLimit) {
      throw protocol("Temporary object failed size or SHA-256 verification");
    }
    if (range === undefined && actual.sha256 !== expected.sha256) {
      throw protocol("Temporary object failed size or SHA-256 verification");
    }
  } catch (cause) {
    if (cause instanceof JuJailError) throw cause;
    signal.throwIfAborted();
    throw new JuJailError("transport", "Temporary storage transfer failed", {
      cause,
    });
  } finally {
    outgoing.destroy();
    await sent;
  }
}

async function downloadObject(
  url: URL,
  file: string,
  lease: Lease,
  signal: AbortSignal,
): Promise<void> {
  if (lease.size <= rangeBytes) {
    await dataPath(url, signal, file, lease, "GET");
    return;
  }
  await writeFile(file, "", { mode: 0o600, flag: "wx" });
  const stop = new AbortController();
  const active = AbortSignal.any([signal, stop.signal]);
  let next = 0;
  async function worker() {
    while (next < lease.size) {
      active.throwIfAborted();
      const offset = next;
      const length = Math.min(lease.size - offset, rangeBytes);
      next += length;
      await dataPath(url, active, file, lease, "GET", { offset, length });
    }
  }
  const pending = Array.from({ length: 4 }, worker);
  try {
    await Promise.all(pending);
  } catch (cause) {
    stop.abort();
    await Promise.allSettled(pending);
    throw cause;
  }
  const digest = createHash("sha256");
  let size = 0;
  const read = createReadStream(file, { signal });
  for await (const chunk of read) {
    digest.update(chunk);
    size += chunk.length;
  }
  if (size !== lease.size || digest.digest("hex") !== lease.sha256) {
    throw protocol("Temporary object failed size or SHA-256 verification");
  }
}

async function release(transport: Transport, route: string): Promise<void> {
  try {
    const response = await transport.fetch(
      route,
      { method: "DELETE" },
      AbortSignal.timeout(2000),
    );
    await response.body?.cancel();
  } catch {
    // Best-effort: the supervisor expires abandoned leases.
  }
}

export async function stagedUpload(
  transport: Transport,
  route: string,
  path: string,
  input: UploadSource,
  signal: AbortSignal,
): Promise<void> {
  await scratch(tmpdir(), "ju-jail-upload-", async (file) => {
    let leaseRoute: string | undefined;
    try {
      const source =
        typeof input === "string" || input instanceof Uint8Array
          ? Readable.from([input], { objectMode: false })
          : input instanceof Readable
            ? input
            : Readable.fromWeb(input);
      const measured = meter(maxBytes);
      await pipeline(
        source,
        measured.stream,
        createWriteStream(file, { mode: 0o600 }),
        { signal },
      );
      const expected = measured.result();
      const lease = await reserve(
        transport,
        route,
        { direction: "upload", path, ...expected },
        signal,
      );
      leaseRoute = `${route}/${lease.id}`;
      if (lease.size !== expected.size || lease.sha256 !== expected.sha256) {
        throw protocol("Ju-Jail did not confirm the upload metadata");
      }
      if (lease.size !== 0) {
        await dataPath(objectURL(lease.url), signal, file, lease, "PUT");
      }
      signal.throwIfAborted();
      try {
        const committed = await transport.fetch(
          leaseRoute,
          { method: "PUT" },
          signal,
        );
        await expectStatus(committed, 204);
      } catch (cause) {
        if (cause instanceof JuJailError && cause.code !== undefined)
          throw cause;
        throw new JuJailError("indeterminate", "Upload confirmation was lost");
      }
      leaseRoute = undefined;
    } finally {
      if (leaseRoute) await release(transport, leaseRoute);
    }
  });
}

export async function stagedDownload(
  transport: Transport,
  route: string,
  path: string,
  target: DownloadDestination,
  signal: AbortSignal,
): Promise<void> {
  await scratch(tmpdir(), "ju-jail-download-", async (file) => {
    let leaseRoute: string | undefined;
    try {
      const lease = await reserve(
        transport,
        route,
        { direction: "download", path },
        signal,
      );
      leaseRoute = `${route}/${lease.id}`;
      await downloadObject(objectURL(lease.url), file, lease, signal);
      const destination =
        target instanceof Writable ? target : Writable.fromWeb(target);
      await pipeline(createReadStream(file), destination, { signal });
    } finally {
      if (leaseRoute) await release(transport, leaseRoute);
    }
  });
}
