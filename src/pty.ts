import { type ErrorDetails, isRecord, JuJailError } from "./errors.js";
import type { RequestOptions, Transport } from "./transport.js";

export interface PtyCreateOptions extends RequestOptions {
  readonly cols: number;
  readonly rows: number;
  readonly onData: (data: Uint8Array) => void | Promise<void>;
  readonly onExit?: (exitCode: number) => void | Promise<void>;
  readonly webSocket?: typeof WebSocket;
}

export interface PtyHandle {
  readonly exitCode: number | undefined;
  send(data: Uint8Array | string): void;
  resize(cols: number, rows: number): void;
  close(): Promise<void>;
}

/** Upstream PTY/WebSocket failure — never collapsed into a generic HTTP 502. */
export class UpstreamPtyError extends JuJailError {
  override readonly name = "UpstreamPtyError";

  constructor(message: string, details: ErrorDetails = {}) {
    super("transport", message, details);
  }
}

class LivePtyHandle implements PtyHandle {
  exitCode: number | undefined;
  readonly #socket: WebSocket;

  constructor(socket: WebSocket) {
    this.#socket = socket;
  }

  send(data: Uint8Array | string): void {
    if (typeof data === "string") {
      this.#socket.send(new TextEncoder().encode(data));
      return;
    }
    this.#socket.send(data);
  }

  resize(cols: number, rows: number): void {
    this.#socket.send(JSON.stringify({ type: "resize", cols, rows }));
  }

  close(): Promise<void> {
    return new Promise((resolve) => {
      this.#socket.addEventListener("close", () => resolve(), { once: true });
      this.#socket.close(1000);
    });
  }
}

function parseExitFrame(data: string): number {
  let value: unknown;
  try {
    value = JSON.parse(data);
  } catch (cause) {
    throw new UpstreamPtyError("PTY control frame is not valid JSON", {
      cause,
    });
  }
  if (!isRecord(value) || value.type !== "exit") {
    throw new UpstreamPtyError("PTY control frame failed validation");
  }
  const exitCode = value.exit_code;
  if (typeof exitCode !== "number" || !Number.isSafeInteger(exitCode)) {
    throw new UpstreamPtyError("PTY control frame failed validation");
  }
  return exitCode;
}

function binaryPayload(data: unknown): Uint8Array {
  if (data instanceof ArrayBuffer) {
    return new Uint8Array(data);
  }
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  throw new UpstreamPtyError("PTY binary frame had an unexpected payload type");
}

export async function openPty(
  transport: Transport,
  sandboxId: string,
  options: PtyCreateOptions,
): Promise<PtyHandle> {
  const url = new URL(
    `/v1/sandboxes/${encodeURIComponent(sandboxId)}/pty`,
    transport.base,
  );
  url.protocol = "wss:";
  url.searchParams.set("cols", String(options.cols));
  url.searchParams.set("rows", String(options.rows));

  const WebSocketCtor: typeof WebSocket =
    options.webSocket !== undefined ? options.webSocket : globalThis.WebSocket;
  const openTimeout = AbortSignal.timeout(30_000);
  const signal =
    options.signal !== undefined
      ? AbortSignal.any([options.signal, openTimeout])
      : openTimeout;

  const socket: WebSocket = new WebSocketCtor(url, {
    headers: transport.accessHeaders(),
  } as WebSocketInit & { headers?: Record<string, string> });
  socket.binaryType = "arraybuffer";

  const handle = new LivePtyHandle(socket);

  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      socket.close();
      reject(
        new JuJailError(
          openTimeout.aborted ? "timeout" : "cancelled",
          "PTY open aborted",
        ),
      );
    };
    signal.addEventListener("abort", onAbort, { once: true });
    socket.addEventListener(
      "open",
      () => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      },
      { once: true },
    );
    socket.addEventListener(
      "error",
      () => {
        signal.removeEventListener("abort", onAbort);
        reject(new UpstreamPtyError("PTY WebSocket failed to open"));
      },
      { once: true },
    );
  });

  socket.addEventListener("message", (event: MessageEvent) => {
    if (typeof event.data === "string") {
      const exitCode = parseExitFrame(event.data);
      handle.exitCode = exitCode;
      if (options.onExit !== undefined) {
        void options.onExit(exitCode);
      }
      return;
    }
    void options.onData(binaryPayload(event.data));
  });

  if (options.signal !== undefined) {
    options.signal.addEventListener("abort", () => void handle.close(), {
      once: true,
    });
  }

  return handle;
}
