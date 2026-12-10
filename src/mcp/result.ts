
import type { CallToolResult } from "@modelcontextprotocol/server";
import { GarminApiError } from "../garmin/client";

/**
 * Upper bound for one tool result, in characters.
 */
export const MAX_RESULT_CHARS = 100_000;

/** Maximum depth of processed data structures. */
const MAX_DATA_DEPTH = 64;

export interface JsonResultOptions {
  /** Optional explanatory note for the model. */
  note?: string;

  /** Keys to remove from response objects. */
  omit?: readonly string[];
}

/**
 * Serialize data compactly with bounded output size.
 */
export function jsonResult(
  data: unknown,
  options: JsonResultOptions = {},
): CallToolResult {
  if (data === null || data === undefined) {
    return text(
      "Garmin returned no data for this request: the feature may not be in use, the watch was not worn, or the data has not synced yet.",
    );
  }

  const cleaned = clean(
    data,
    new Set(options.omit ?? []),
    0,
  );

  const notes = options.note
    ? [options.note]
    : [];

  let body = JSON.stringify(cleaned);

  if (body === undefined) {
    return error(
      "Garmin returned an unsupported data format.",
    );
  }

  if (body.length > MAX_RESULT_CHARS) {
    if (!Array.isArray(cleaned)) {
      return error(
        `The result is ${body.length.toLocaleString("en")} characters, above the ${MAX_RESULT_CHARS.toLocaleString("en")} limit. Request a shorter date range, a lower limit, or leave sample/detail options off.`,
      );
    }

    const kept = fitArray(cleaned);

    body = JSON.stringify(kept);

    notes.push(
      `Truncated: showing the first ${kept.length} of ${cleaned.length} items to stay within the size limit. Request the rest separately, or use a summary or aggregated option.`,
    );
  }

  return {
    content: [
      ...notes.map((note) => ({
        type: "text" as const,
        text: note,
      })),
      {
        type: "text",
        text: body,
      },
    ],
  };
}

export function text(
  message: string,
): CallToolResult {
  return {
    content: [
      {
        type: "text",
        text: message,
      },
    ],
  };
}

/** Return a controlled tool-level error. */
export function error(
  message: string,
): CallToolResult {
  return {
    content: [
      {
        type: "text",
        text: message,
      },
    ],
    isError: true,
  };
}

/**
 * Run a tool and convert failures into sanitized errors.
 * Never log raw exceptions, tokens or upstream responses.
 */
export async function safely(
  run: () => Promise<CallToolResult>,
): Promise<CallToolResult> {
  try {
    return await run();
  } catch (cause) {
    if (cause instanceof GarminApiError) {
      const status = cause.status;

      console.warn(
        JSON.stringify({
          message: "Garmin API request failed",
          status,
        }),
      );

      return error(safeApiMessage(status));
    }

    console.error(
      JSON.stringify({
        message: "Garmin MCP tool failed",
        category: "unexpected_error",
      }),
    );

    return error(
      "Unexpected error while processing Garmin data. Retry the request or use a smaller date range.",
    );
  }
}

/**
 * Controlled messages based on HTTP status.
 * Never forward the original exception message.
 */
function safeApiMessage(status: number): string {
  const messages: Record<number, string> = {
    400: "Invalid Garmin request. Check dates, ranges, activity IDs and filters.",

    401: "Garmin authentication failed. Verify the Personal API key.",

    403: "Access to this Garmin resource is not permitted.",

    404: "The requested Garmin resource was not found.",

    429: "Garmin is rate limiting requests. Wait and retry later.",

    500: "The Garmin integration encountered a configuration or server error.",

    502: "Garmin returned an invalid, oversized or unavailable response. Try a smaller request or retry later.",

    503: "The Garmin service is temporarily unavailable.",

    504: "The Garmin request could not be completed within the permitted time or due to a network error.",
  };

  return (
    messages[status] ??
    "The Garmin request could not be completed."
  );
}

/**
 * Clean response data while limiting recursive processing.
 */
function clean(
  value: unknown,
  omit: Set<string>,
  depth: number,
): unknown {
  if (depth > MAX_DATA_DEPTH) {
    throw new GarminApiError(
      "Garmin response exceeds the permitted nesting depth.",
      502,
    );
  }

  if (Array.isArray(value)) {
    return value.map((item) =>
      clean(item, omit, depth + 1),
    );
  }

  // Remove unnecessary floating-point precision.
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return null;

    if (!Number.isInteger(value)) {
      return Number(value.toPrecision(7));
    }

    return value;
  }

  if (
    value === null ||
    typeof value !== "object" ||
    value instanceof Date
  ) {
    return value;
  }

  // Null-prototype object prevents prototype manipulation.
  const result: Record<string, unknown> =
    Object.create(null);

  for (const [key, item] of Object.entries(value)) {
    if (
      key === "__proto__" ||
      key === "constructor" ||
      key === "prototype"
    ) {
      continue;
    }

    if (item === null || item === undefined) {
      continue;
    }

    // Preserve existing omission behavior.
    if (depth <= 2 && omit.has(key)) {
      continue;
    }

    result[key] =
      typeof item === "number"
        ? readableTimestamp(key, item)
        : clean(item, omit, depth + 1);
  }

  return result;
}

/** Smaller numbers are not treated as epoch milliseconds. */
const MIN_EPOCH_MS = 1e12;

/** Maximum supported JavaScript Date timestamp. */
const MAX_EPOCH_MS = 8.64e15;

/**
 * Convert Garmin epoch timestamps into readable dates.
 */
function readableTimestamp(
  key: string,
  value: number,
): unknown {
  if (!Number.isFinite(value)) {
    return null;
  }

  if (
    value < MIN_EPOCH_MS ||
    value > MAX_EPOCH_MS ||
    !Number.isInteger(value)
  ) {
    return clean(value, new Set(), 0);
  }

  const isUtc =
    /(GMT|Gmt)$/.test(key) ||
    key === "beginTimestamp";

  const isLocal = /Local$/.test(key);

  if (!isUtc && !isLocal) {
    return value;
  }

  const date = new Date(value);

  if (Number.isNaN(date.getTime())) {
    return value;
  }

  const iso = date.toISOString();

  return isUtc
    ? iso
    : iso.slice(0, -1);
}

/**
 * Keep only the array items that fit the output limit.
 */
function fitArray(
  items: unknown[],
): unknown[] {
  const kept: unknown[] = [];

  let size = 2;

  for (const item of items) {
    const serialized =
      JSON.stringify(item) ?? "null";

    const itemSize =
      serialized.length +
      (kept.length > 0 ? 1 : 0);

    if (size + itemSize > MAX_RESULT_CHARS) {
      break;
    }

    size += itemSize;

    kept.push(item);
  }

  return kept;
}
