/**
 * Ju-Jail problem responses use RFC 9457 (obsoletes RFC 7807)
 * `application/problem+json`, with Ju-Jail extensions `code` and `request_id`.
 * Programmatic handling uses `code`; `type`/`title`/`detail`/`instance` are
 * carried for correlation and human context.
 */

export type ErrorKind =
  | "capacity"
  | "not_found"
  | "timeout"
  | "cancelled"
  | "limit"
  | "indeterminate"
  | "transport"
  | "cleanup_pending"
  | "protocol"
  | "http";

export type ProblemCode =
  | "capacity"
  | "not_found"
  | "sandbox_closed"
  | "deadline_exceeded"
  | "canceled"
  | "size_limit"
  | "request_limit"
  | "storage_quota"
  | "output_limit"
  | "outcome_unknown"
  | "guest_transport"
  | "file_integrity"
  | "idempotency_conflict"
  | "invalid_request";

/** RFC 9457 members plus Ju-Jail extensions required by the API. */
export interface ProblemDetails {
  readonly type: string;
  readonly title: string;
  readonly status: number;
  readonly detail?: string;
  readonly instance?: string;
  readonly code: string;
  readonly request_id: string;
}

const kindByCode: Record<ProblemCode, ErrorKind> = {
  capacity: "capacity",
  not_found: "not_found",
  sandbox_closed: "not_found",
  deadline_exceeded: "timeout",
  canceled: "cancelled",
  size_limit: "limit",
  request_limit: "limit",
  storage_quota: "limit",
  output_limit: "limit",
  outcome_unknown: "indeterminate",
  guest_transport: "transport",
  file_integrity: "protocol",
  idempotency_conflict: "http",
  invalid_request: "http",
};

const messageByCode: Record<ProblemCode, string> = {
  capacity:
    "Ju-Jail refused the request: the service has no available capacity.",
  not_found: "Ju-Jail refused the request: the sandbox was not found.",
  sandbox_closed: "Ju-Jail refused the request: the sandbox is closed.",
  deadline_exceeded:
    "Ju-Jail refused the request: the operation deadline was exceeded.",
  canceled: "Ju-Jail refused the request: the operation was canceled.",
  size_limit: "Ju-Jail refused the request: a size limit was exceeded.",
  request_limit: "Ju-Jail refused the request: a request limit was exceeded.",
  storage_quota: "Ju-Jail refused the request: the storage quota was exceeded.",
  output_limit: "Ju-Jail refused the request: an output limit was exceeded.",
  outcome_unknown:
    "Ju-Jail reported an indeterminate outcome for this mutation.",
  guest_transport: "Ju-Jail refused the request: guest transport failed.",
  file_integrity:
    "Ju-Jail refused the request: file integrity verification failed.",
  idempotency_conflict:
    "Ju-Jail refused the request: idempotency key conflict.",
  invalid_request:
    "Ju-Jail refused the request: template, TTL or resources are invalid.",
};

export interface ErrorDetails {
  readonly code?: string;
  readonly status?: number;
  readonly requestId?: string;
  readonly type?: string;
  readonly title?: string;
  readonly detail?: string;
  readonly instance?: string;
  readonly retryAfterSeconds?: number;
  readonly idempotencyKey?: string;
  readonly outcomeUnknown?: boolean;
  readonly cause?: unknown;
}

export class JuJailError extends Error {
  override readonly name: string = "JuJailError";
  readonly kind: ErrorKind;
  readonly code: string | undefined;
  readonly status: number | undefined;
  readonly requestId: string | undefined;
  readonly type: string | undefined;
  readonly title: string | undefined;
  readonly detail: string | undefined;
  readonly instance: string | undefined;
  readonly retryAfterSeconds: number | undefined;
  readonly idempotencyKey: string | undefined;
  readonly outcomeUnknown: boolean;

  constructor(kind: ErrorKind, message: string, details: ErrorDetails = {}) {
    if (message.length === 0) {
      throw new TypeError("JuJailError requires a non-empty message");
    }
    super(message, { cause: details.cause });
    this.kind = kind;
    this.code = details.code;
    this.status = details.status;
    this.requestId = details.requestId;
    this.type = details.type;
    this.title = details.title;
    this.detail = details.detail;
    this.instance = details.instance;
    this.retryAfterSeconds = details.retryAfterSeconds;
    this.idempotencyKey = details.idempotencyKey;
    if (details.outcomeUnknown !== undefined) {
      this.outcomeUnknown = details.outcomeUnknown;
    } else {
      this.outcomeUnknown = kind === "indeterminate";
    }
  }

  with(details: ErrorDetails): JuJailError {
    const outcomeUnknown =
      details.outcomeUnknown !== undefined
        ? details.outcomeUnknown
        : this.outcomeUnknown;
    return new JuJailError(this.kind, this.message, {
      ...pickDefined({
        code: coalesce(details.code, this.code),
        status: coalesce(details.status, this.status),
        requestId: coalesce(details.requestId, this.requestId),
        type: coalesce(details.type, this.type),
        title: coalesce(details.title, this.title),
        detail: coalesce(details.detail, this.detail),
        instance: coalesce(details.instance, this.instance),
        retryAfterSeconds: coalesce(
          details.retryAfterSeconds,
          this.retryAfterSeconds,
        ),
        idempotencyKey: coalesce(details.idempotencyKey, this.idempotencyKey),
        cause: coalesce(details.cause, this.cause),
      }),
      outcomeUnknown,
    });
  }
}

function coalesce<T>(
  next: T | undefined,
  current: T | undefined,
): T | undefined {
  if (next !== undefined) {
    return next;
  }
  return current;
}

function pickDefined(
  values: Record<string, unknown>,
): ErrorDetails & { cause?: unknown } {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined) {
      out[key] = value;
    }
  }
  return out;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function safeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value);
}

/** RFC 9457: members with the wrong JSON type are ignored. */
function optionalMemberString(value: unknown): string | undefined {
  return nonEmptyString(value) ? value : undefined;
}

export function isProblemCode(code: string): code is ProblemCode {
  return Object.hasOwn(kindByCode, code);
}

function readProblem(
  value: Record<string, unknown>,
): ProblemDetails | undefined {
  const { type, title, status, code, request_id: requestId } = value;
  if (
    !nonEmptyString(type) ||
    !nonEmptyString(title) ||
    !safeInteger(status) ||
    !nonEmptyString(code) ||
    !nonEmptyString(requestId)
  ) {
    return undefined;
  }
  return {
    type,
    title,
    status,
    code,
    request_id: requestId,
    ...pickDefined({
      detail: optionalMemberString(value.detail),
      instance: optionalMemberString(value.instance),
    }),
  };
}

function problemDetails(problem: ProblemDetails): ErrorDetails {
  return pickDefined({
    code: problem.code,
    status: problem.status,
    requestId: problem.request_id,
    type: problem.type,
    title: problem.title,
    detail: problem.detail,
    instance: problem.instance,
  });
}

export function mediaType(value: string | null | undefined): string {
  if (value === null || value === undefined || value.length === 0) {
    return "";
  }
  const separator = value.indexOf(";");
  const rawType = separator === -1 ? value : value.slice(0, separator);
  return rawType.trim().toLowerCase();
}

export function parseJSON(data: Uint8Array): unknown {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(data).toString("utf8"));
    return parsed;
  } catch (cause) {
    throw new JuJailError(
      "protocol",
      "Ju-Jail returned a response body that is not valid JSON.",
      { cause },
    );
  }
}

export function retryAfter(
  value: string | null | undefined,
): number | undefined {
  if (value === null || value === undefined || value.length === 0) {
    return undefined;
  }
  if (!/^\d+$/.test(value)) {
    return undefined;
  }
  const seconds = Number(value);
  if (!Number.isSafeInteger(seconds)) {
    return undefined;
  }
  return seconds;
}

export function problemError(
  status: number,
  contentType: string,
  body: Uint8Array,
  requestId: string | null | undefined,
  retryAfterSeconds: number | undefined,
): JuJailError {
  const responseDetails = pickDefined({
    status,
    requestId:
      requestId != null && requestId.length > 0 ? requestId : undefined,
    retryAfterSeconds,
  });
  if (contentType !== "application/problem+json") {
    const observed =
      contentType.length > 0 ? contentType : "missing Content-Type";
    return new JuJailError(
      "protocol",
      `Ju-Jail returned HTTP ${status} without application/problem+json (${observed}).`,
      responseDetails,
    );
  }
  let value: unknown;
  try {
    value = parseJSON(body);
  } catch (cause) {
    if (cause instanceof JuJailError) {
      return cause.with(responseDetails);
    }
    return new JuJailError(
      "protocol",
      "Ju-Jail returned application/problem+json that is not valid JSON.",
      {
        ...responseDetails,
        cause,
      },
    );
  }
  if (!isRecord(value)) {
    return new JuJailError(
      "protocol",
      "Ju-Jail problem response failed schema validation.",
      responseDetails,
    );
  }
  const problem = readProblem(value);
  if (problem === undefined) {
    return new JuJailError(
      "protocol",
      "Ju-Jail problem response failed schema validation.",
      responseDetails,
    );
  }
  if (problem.status !== status) {
    return new JuJailError(
      "protocol",
      `Ju-Jail problem status ${problem.status} does not match HTTP ${status}.`,
      {
        ...responseDetails,
        ...problemDetails(problem),
      },
    );
  }
  if (!isProblemCode(problem.code)) {
    return new JuJailError(
      "protocol",
      `Ju-Jail returned an unrecognized problem code (${problem.code}).`,
      {
        ...responseDetails,
        ...problemDetails(problem),
      },
    );
  }
  return new JuJailError(
    kindByCode[problem.code],
    messageByCode[problem.code],
    {
      ...responseDetails,
      ...problemDetails(problem),
    },
  );
}

export function kindForCode(code: string): ErrorKind {
  if (!isProblemCode(code)) {
    throw new JuJailError(
      "protocol",
      `Ju-Jail returned an unrecognized problem code (${code}).`,
      { code },
    );
  }
  return kindByCode[code];
}
