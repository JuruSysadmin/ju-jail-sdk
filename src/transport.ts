import { JuJailError, mediaType, problemError, retryAfter } from "./errors.js";

export interface ClientOptions {
  readonly baseUrl: string | URL;
  readonly cloudflareAccess?: {
    readonly clientId: string;
    readonly clientSecret: string;
  };
  readonly timeoutMs: number;
  readonly fetch?: typeof globalThis.fetch;
}

export interface RequestOptions {
  readonly signal?: AbortSignal;
}

interface Operation {
  readonly mutable?: boolean;
}

const responseLimit = 256 * 1024;

function apiBase(input: string | URL): URL {
  const url = new URL(input);
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  ) {
    throw new TypeError(
      "baseUrl must be an HTTPS origin, with no credentials or path",
    );
  }
  return url;
}

export class Transport {
  readonly base: URL;
  readonly #timeoutMs: number;
  readonly #fetch: typeof globalThis.fetch;
  readonly #cloudflareAccess: ClientOptions["cloudflareAccess"];

  constructor(opts: ClientOptions) {
    this.base = apiBase(opts.baseUrl);
    const access = opts.cloudflareAccess;
    if (access && (!access.clientId || !access.clientSecret)) {
      throw new TypeError(
        "Cloudflare Access requires a client ID and client secret",
      );
    }
    this.#cloudflareAccess = access;
    this.#timeoutMs = opts.timeoutMs;
    if (opts.fetch !== undefined) {
      this.#fetch = opts.fetch;
    } else {
      this.#fetch = globalThis.fetch;
    }
  }

  async run<T>(
    opts: RequestOptions,
    operation: Operation,
    request: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const timeout = AbortSignal.timeout(this.#timeoutMs);
    const signal = opts.signal
      ? AbortSignal.any([opts.signal, timeout])
      : timeout;
    try {
      signal.throwIfAborted();
      return await request(signal);
    } catch (cause) {
      if (cause instanceof JuJailError) throw cause;
      if (signal.aborted) {
        const timedOut = timeout.aborted && signal.reason === timeout.reason;
        throw new JuJailError(
          timedOut ? "timeout" : "cancelled",
          timedOut ? "HTTP deadline exceeded" : "Operation cancelled",
          { cause },
        );
      }
      throw new JuJailError("transport", "Connection to Ju-Jail failed", {
        cause,
        outcomeUnknown: operation.mutable === true,
      });
    }
  }

  async fetch(
    path: string,
    init: RequestInit,
    signal: AbortSignal,
  ): Promise<Response> {
    const headers = new Headers(init.headers);
    for (const [name, value] of Object.entries(this.accessHeaders())) {
      headers.set(name, value);
    }
    return this.#fetch(new URL(path, this.base), {
      ...init,
      headers,
      signal,
      redirect: "manual",
    });
  }

  accessHeaders(): Record<string, string> {
    if (!this.#cloudflareAccess) return {};
    return {
      "CF-Access-Client-Id": this.#cloudflareAccess.clientId,
      "CF-Access-Client-Secret": this.#cloudflareAccess.clientSecret,
    };
  }
}

export async function boundedBody(
  source: AsyncIterable<Uint8Array>,
): Promise<Buffer> {
  let bytes = 0;
  const chunks: Uint8Array[] = [];
  for await (const chunk of source) {
    bytes += chunk.byteLength;
    if (bytes > responseLimit) {
      throw new JuJailError(
        "protocol",
        "Ju-Jail response exceeded the buffered response limit",
      );
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, bytes);
}

export async function responseBytes(response: Response): Promise<Buffer> {
  return response.body ? boundedBody(response.body) : Buffer.alloc(0);
}

export async function expectStatus(
  response: Response,
  expected: number,
): Promise<void> {
  if (response.status === expected) return;
  if (response.status >= 200 && response.status < 300) {
    await response.body?.cancel();
    throw new JuJailError(
      "protocol",
      `Unexpected HTTP ${response.status} from Ju-Jail`,
      { status: response.status },
    );
  }
  throw problemError(
    response.status,
    mediaType(response.headers.get("content-type")),
    await responseBytes(response),
    response.headers.get("x-request-id"),
    retryAfter(response.headers.get("retry-after")),
  );
}

export async function expectMedia(
  response: Response,
  expected: string,
): Promise<void> {
  if (mediaType(response.headers.get("content-type")) === expected) return;
  await response.body?.cancel();
  throw new JuJailError("protocol", `Expected ${expected} from Ju-Jail`, {
    status: response.status,
  });
}
