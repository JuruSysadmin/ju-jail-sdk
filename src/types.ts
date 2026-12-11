import type { Readable, Writable } from "node:stream";
import type { ReadableStream, WritableStream } from "node:stream/web";

export type FileContents = string | Uint8Array;
export type UploadSource = FileContents | Readable | ReadableStream<Uint8Array>;
export type DownloadDestination = Writable | WritableStream<Uint8Array>;
