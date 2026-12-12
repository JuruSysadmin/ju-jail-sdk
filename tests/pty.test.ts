import assert from "node:assert/strict";
import test from "node:test";
import { Sandbox, UpstreamPtyError } from "../src/index.js";

const id = `j${"a".repeat(26)}`;
const snapshot = { id, state: "ready", expires_at: "2035-11-12T08:00:00Z" };

type SocketListener = (event: { data?: unknown }) => void;

class FakeSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  binaryType = "arraybuffer";
  readyState = FakeSocket.CONNECTING;
  sent: Array<string | ArrayBuffer | Uint8Array> = [];
  #listeners = new Map<string, Set<SocketListener>>();

  addEventListener(type: string, fn: SocketListener) {
    const existing = this.#listeners.get(type);
    const set: Set<SocketListener> =
      existing !== undefined ? existing : new Set<SocketListener>();
    set.add(fn);
    this.#listeners.set(type, set);
  }

  emit(type: string, event: { data?: unknown } = {}) {
    const listeners = this.#listeners.get(type);
    if (listeners === undefined) {
      return;
    }
    for (const fn of listeners) fn(event);
  }

  send(data: string | ArrayBuffer | Uint8Array) {
    this.sent.push(data);
  }

  close() {
    this.readyState = FakeSocket.CLOSED;
    this.emit("close");
  }
}

class FakeWebSocket extends FakeSocket {
  static readonly CONNECTING = FakeSocket.CONNECTING;
  static readonly OPEN = FakeSocket.OPEN;
  static readonly CLOSING = FakeSocket.CLOSING;
  static readonly CLOSED = FakeSocket.CLOSED;
  static readonly opened: FakeWebSocket[] = [];

  constructor(url: URL) {
    super();
    FakeWebSocket.opened.push(this);
    assert.match(String(url), /\/v1\/sandboxes\/ja+\/pty\?cols=80&rows=24/);
    queueMicrotask(() => {
      this.readyState = FakeWebSocket.OPEN;
      this.emit("open");
      queueMicrotask(() => {
        this.emit("message", {
          data: new TextEncoder().encode("hi").buffer,
        });
        this.emit("message", {
          data: JSON.stringify({ type: "exit", exit_code: 0 }),
        });
      });
    });
  }
}

class FailingWebSocket extends FakeSocket {
  static readonly CONNECTING = FakeSocket.CONNECTING;
  static readonly OPEN = FakeSocket.OPEN;
  static readonly CLOSING = FakeSocket.CLOSING;
  static readonly CLOSED = FakeSocket.CLOSED;

  constructor() {
    super();
    queueMicrotask(() => this.emit("error"));
  }
}

test("pty.create sends input resize and surfaces exit", async () => {
  const fakeFetch: typeof fetch = async () =>
    Response.json(snapshot, { status: 200 });
  const sandbox = await Sandbox.get(id, {
    baseUrl: "https://127.0.0.1:8080",
    timeoutMs: 135_000,
    fetch: fakeFetch,
  });

  const chunks: string[] = [];
  let exitCode: number | undefined;
  FakeWebSocket.opened.length = 0;

  const handle = await sandbox.pty.create({
    cols: 80,
    rows: 24,
    webSocket: FakeWebSocket as unknown as typeof WebSocket,
    onData: (data) => {
      chunks.push(Buffer.from(data).toString("utf8"));
    },
    onExit: (code) => {
      exitCode = code;
    },
  });

  handle.send("echo hi\n");
  handle.resize(100, 30);
  await handle.close();

  assert.deepEqual(chunks, ["hi"]);
  assert.equal(exitCode, 0);
  assert.equal(handle.exitCode, 0);
  assert.equal(FakeWebSocket.opened.length, 1);
  const [socket] = FakeWebSocket.opened;
  if (socket === undefined) {
    assert.fail("expected FakeWebSocket instance");
  }
  assert.deepEqual(socket.sent[0], new TextEncoder().encode("echo hi\n"));
  assert.equal(
    socket.sent[1],
    JSON.stringify({ type: "resize", cols: 100, rows: 30 }),
  );
});

test("pty.create maps open failure as UpstreamPtyError", async () => {
  const fakeFetch: typeof fetch = async () =>
    Response.json(snapshot, { status: 200 });
  const sandbox = await Sandbox.get(id, {
    baseUrl: "https://127.0.0.1:8080",
    timeoutMs: 135_000,
    fetch: fakeFetch,
  });

  await assert.rejects(
    () =>
      sandbox.pty.create({
        cols: 80,
        rows: 24,
        webSocket: FailingWebSocket as unknown as typeof WebSocket,
        onData: () => {},
      }),
    (error: unknown) =>
      error instanceof UpstreamPtyError && error.kind === "transport",
  );
});
