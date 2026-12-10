
/**
 * Secure activity file decoding.
 *
 * Garmin activity downloads may contain ZIP archives
 * or standalone FIT files.
 */

import { Decoder, Stream } from "@garmin/fitsdk";
import { Unzip, UnzipInflate } from "fflate";
import { GarminApiError } from "./client";

const MAX_RECORD_GAP_S = 30;

// Security limits.
const MAX_INPUT_BYTES = 10 * 1024 * 1024;
const MAX_UNZIPPED_BYTES = 30 * 1024 * 1024;
const MAX_ARCHIVE_FILES = 10;
const MAX_FIT_RECORDS = 200_000;
const MAX_DISTANCE_SPLITS = 5_000;
const MAX_OUTPUT_RECORDS = 1_000;

const MIN_SPLIT_DISTANCE = 100;
const MAX_SPLIT_DISTANCE = 50_000;

const ZIP_CHUNK_BYTES = 4096;

export interface FitDecodeOptions {
  includeRecords: boolean;
  maxRecords: number;
  splitDistance: number;
}

export interface DecodedFitFile {
  fileName: string;
  errors?: string[];
  fileId?: unknown;
  activity?: unknown;
  sessions?: unknown[];
  laps?: unknown[];
  distanceSplits?: DistanceSplit[];
  splits?: unknown[];
  splitSummaries?: unknown[];
  timeInZone?: unknown[];
  devices?: unknown[];
  events?: unknown[];
  recordCount: number;
  records?: RecordTable;
}

export interface DistanceSplit {
  split: number;
  distanceMeters: number;
  seconds: number;
  pacePerKm: string;
  avgHeartRate?: number;
  ascentMeters?: number;
}

export interface RecordTable {
  columns: string[];
  rows: unknown[][];
}

type Message = Record<string, unknown>;

/**
 * Extract activity files with bounded decompression.
 */
export function unzipActivity(
  bytes: Uint8Array,
): Array<{ name: string; data: Uint8Array }> {
  if (
    bytes.byteLength === 0 ||
    bytes.byteLength > MAX_INPUT_BYTES
  ) {
    throw new GarminApiError(
      "Activity download exceeds the permitted size or is empty.",
      502,
    );
  }

  if (!isZip(bytes)) {
    return [
      {
        name: "activity.fit",
        data: bytes,
      },
    ];
  }

  const files: Array<{
    name: string;
    data: Uint8Array;
  }> = [];

  let totalBytes = 0;
  let fileCount = 0;
  let completedFiles = 0;

  const unzip = new Unzip((file) => {
    fileCount++;

    if (fileCount > MAX_ARCHIVE_FILES) {
      throw new GarminApiError(
        "Activity archive contains too many files.",
        502,
      );
    }

    if (
      typeof file.originalSize === "number" &&
      file.originalSize >
        MAX_UNZIPPED_BYTES - totalBytes
    ) {
      throw new GarminApiError(
        "Activity archive exceeds the permitted decompressed size.",
        502,
      );
    }

    const chunks: Uint8Array[] = [];
    let fileBytes = 0;

    const keepFile =
      file.name.toLowerCase().endsWith(".fit");

    file.ondata = (err, data, final) => {
      if (err) {
        throw new GarminApiError(
          "Activity archive could not be decoded.",
          502,
        );
      }

      totalBytes += data.byteLength;
      fileBytes += data.byteLength;

      if (totalBytes > MAX_UNZIPPED_BYTES) {
        throw new GarminApiError(
          "Activity archive exceeds the permitted decompressed size.",
          502,
        );
      }

      if (keepFile && data.byteLength > 0) {
        chunks.push(data);
      }

      if (final) {
        completedFiles++;

        if (!keepFile) return;

        const output = new Uint8Array(fileBytes);

        let offset = 0;

        for (const chunk of chunks) {
          output.set(chunk, offset);
          offset += chunk.byteLength;
        }

        files.push({
          name: `activity-${files.length + 1}.fit`,
          data: output,
        });
      }
    };

    file.start();
  });

  unzip.register(UnzipInflate);

  try {
    for (
      let offset = 0;
      offset < bytes.byteLength;
      offset += ZIP_CHUNK_BYTES
    ) {
      const end = Math.min(
        offset + ZIP_CHUNK_BYTES,
        bytes.byteLength,
      );

      unzip.push(
        bytes.subarray(offset, end),
        end === bytes.byteLength,
      );
    }
  } catch (cause) {
    if (cause instanceof GarminApiError) {
      throw cause;
    }

    throw new GarminApiError(
      "Activity archive is invalid or unsupported.",
      502,
    );
  }

  if (completedFiles !== fileCount) {
    throw new GarminApiError(
      "Activity archive is incomplete.",
      502,
    );
  }

  if (files.length === 0) {
    throw new GarminApiError(
      "Activity archive contains no FIT files.",
      502,
    );
  }

  return files;
}

/**
 * Decode a FIT file and remove unnecessary
 * location and device identifiers.
 */
export function decodeFit(
  fileName: string,
  data: Uint8Array,
  options: FitDecodeOptions,
): DecodedFitFile {
  if (
    data.byteLength === 0 ||
    data.byteLength > MAX_UNZIPPED_BYTES
  ) {
    throw new GarminApiError(
      "FIT file exceeds the permitted size or is empty.",
      502,
    );
  }

  validateOptions(options);

  const safeName =
    /^activity(?:-\d+)?\.fit$/i.test(fileName)
      ? fileName
      : "activity.fit";

  const stream = Stream.fromByteArray(data);

  if (!Decoder.isFIT(stream)) {
    return {
      fileName: safeName,
      errors: ["Not a valid FIT activity file."],
      recordCount: 0,
    };
  }

  const { messages, errors } =
    new Decoder(stream).read({
      includeUnknownData: false,
    });

  const rawRecords = messages.recordMesgs ?? [];

  if (rawRecords.length > MAX_FIT_RECORDS) {
    throw new GarminApiError(
      "FIT activity contains too many records.",
      502,
    );
  }

  const all = <T extends object>(
    list: T[] | undefined,
  ): Message[] | undefined =>
    list?.map((message) =>
      sanitizeMessage(message as Message),
    );

  const records = all(rawRecords) ?? [];

  return {
    fileName: safeName,

    ...(errors.length > 0 && {
      errors: [
        "FIT decoder reported one or more data errors. Some metrics may be incomplete.",
      ],
    }),

    fileId: messages.fileIdMesgs?.[0]
      ? sanitizeMessage(
          messages.fileIdMesgs[0] as Message,
        )
      : undefined,

    activity: messages.activityMesgs?.[0]
      ? sanitizeMessage(
          messages.activityMesgs[0] as Message,
        )
      : undefined,

    sessions: all(messages.sessionMesgs),

    laps: all(messages.lapMesgs),

    distanceSplits: distanceSplits(
      records,
      options.splitDistance,
    ),

    splits: all(messages.splitMesgs),

    splitSummaries: all(
      messages.splitSummaryMesgs,
    ),

    timeInZone: all(messages.timeInZoneMesgs),

    devices: uniqueDevices(
      messages.deviceInfoMesgs ?? [],
    ),

    events: all(
      messages.eventMesgs?.filter(
        (event) =>
          event.event !== "timer" ||
          event.eventType !== "start",
      ),
    ),

    recordCount: records.length,

    ...(options.includeRecords && {
      records: recordTable(
        downsample(
          records,
          options.maxRecords,
        ),
      ),
    }),
  };
}

/** Validate options independently of the MCP schema. */
function validateOptions(
  options: FitDecodeOptions,
): void {
  if (
    !Number.isInteger(options.maxRecords) ||
    options.maxRecords < 1 ||
    options.maxRecords > MAX_OUTPUT_RECORDS
  ) {
    throw new GarminApiError(
      "Invalid FIT record output limit.",
      400,
    );
  }

  if (
    !Number.isFinite(options.splitDistance) ||
    options.splitDistance < MIN_SPLIT_DISTANCE ||
    options.splitDistance > MAX_SPLIT_DISTANCE
  ) {
    throw new GarminApiError(
      "Invalid FIT split distance.",
      400,
    );
  }
}

function isZip(bytes: Uint8Array): boolean {
  return (
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    (
      (bytes[2] === 0x03 &&
        bytes[3] === 0x04) ||
      (bytes[2] === 0x05 &&
        bytes[3] === 0x06)
    )
  );
}

/**
 * Identify location and device identifiers
 * that are unnecessary for training analysis.
 */
function isSensitiveKey(key: string): boolean {
  const normalized = key
    .replace(/[^a-zA-Z0-9]/g, "")
    .toLowerCase();

  return (
    normalized === "proto" ||
    normalized === "constructor" ||
    normalized === "prototype" ||
    normalized.endsWith("lat") ||
    normalized.endsWith("long") ||
    normalized.endsWith("lon") ||
    normalized.includes("latitude") ||
    normalized.includes("longitude") ||
    normalized.includes("serialnumber") ||
    normalized.includes("deviceid") ||
    normalized.includes("userid") ||
    normalized.includes("profileid") ||
    normalized.includes("globalid") ||
    normalized.includes("macaddress") ||
    normalized.includes("bluetoothaddress") ||
    normalized.includes("antdevice") ||
    normalized.includes("location") ||
    normalized.includes("gpsposition") ||
    normalized.includes("coordinates")
  );
}

/** Recursively remove sensitive fields. */
function sanitizeValue(
  value: unknown,
  depth = 0,
): unknown {
  if (depth > 32) return undefined;

  if (Array.isArray(value)) {
    return value.map((item) =>
      sanitizeValue(item, depth + 1),
    );
  }

  if (
    value === null ||
    typeof value !== "object" ||
    value instanceof Date
  ) {
    return value;
  }

  const result: Message = Object.create(null);

  for (const [key, item] of Object.entries(value)) {
    if (isSensitiveKey(key)) continue;

    result[key] = sanitizeValue(
      item,
      depth + 1,
    );
  }

  return result;
}

function sanitizeMessage(
  message: Message,
): Message {
  return sanitizeValue(message) as Message;
}

/**
 * Keep one device entry per device,
 * but do not expose its unique identifiers.
 */
function uniqueDevices(
  devices: readonly object[],
): unknown[] {
  const seen = new Map<string, Message>();

  for (const device of devices as Message[]) {
    const key = String(
      device.deviceIndex ??
      device.serialNumber ??
      seen.size,
    );

    const safeDevice = sanitizeMessage(device);

    delete safeDevice.timestamp;

    seen.set(key, {
      ...seen.get(key),
      ...safeDevice,
    });
  }

  return [...seen.values()];
}

const seconds = (
  value: unknown,
): number | undefined =>
  value instanceof Date &&
  Number.isFinite(value.getTime())
    ? value.getTime() / 1000
    : undefined;

const num = (
  value: unknown,
): number | undefined =>
  typeof value === "number" &&
  Number.isFinite(value)
    ? value
    : undefined;

/**
 * Training timeline without GPS coordinates.
 */
const RECORD_COLUMNS: Array<
  [
    string,
    (record: Message, start: number) => unknown,
  ]
> = [
  [
    "elapsedSeconds",
    (record, start) =>
      Math.round(
        (seconds(record.timestamp) ?? start) -
        start,
      ),
  ],
  ["distance", (record) => record.distance],
  [
    "speed",
    (record) =>
      record.enhancedSpeed ?? record.speed,
  ],
  ["heartRate", (record) => record.heartRate],
  ["cadence", (record) => record.cadence],
  ["power", (record) => record.power],
  [
    "altitude",
    (record) =>
      record.enhancedAltitude ??
      record.altitude,
  ],
  ["temperature", (record) => record.temperature],
];

function recordTable(
  records: Message[],
): RecordTable {
  const start =
    seconds(records[0]?.timestamp) ?? 0;

  const values = RECORD_COLUMNS.map(
    ([, read]) =>
      records.map(
        (record) => read(record, start) ?? null,
      ),
  );

  const used = RECORD_COLUMNS
    .map((_, index) => index)
    .filter((index) =>
      values[index]!.some(
        (value) => value !== null,
      ),
    );

  return {
    columns: used.map(
      (index) => RECORD_COLUMNS[index]![0],
    ),

    rows: records.map((_, row) =>
      used.map(
        (index) => values[index]![row],
      ),
    ),
  };
}

/**
 * Compute distance splits with bounded processing.
 */
export function distanceSplits(
  records: Message[],
  splitMeters: number,
): DistanceSplit[] {
  if (
    !Number.isFinite(splitMeters) ||
    splitMeters < MIN_SPLIT_DISTANCE ||
    splitMeters > MAX_SPLIT_DISTANCE
  ) {
    throw new GarminApiError(
      "Invalid distance split parameter.",
      400,
    );
  }

  if (records.length > MAX_FIT_RECORDS) {
    throw new GarminApiError(
      "Too many FIT records for split calculation.",
      502,
    );
  }

  const points: Array<{
    t: number;
    d: number;
    hr?: number;
    alt?: number;
  }> = [];

  for (const record of records) {
    const t = seconds(record.timestamp);
    const d = num(record.distance);

    if (
      t === undefined ||
      d === undefined ||
      d < 0
    ) {
      continue;
    }

    if (
      d / splitMeters >
      MAX_DISTANCE_SPLITS
    ) {
      throw new GarminApiError(
        "Activity exceeds the permitted number of distance splits.",
        502,
      );
    }

    points.push({
      t,
      d,
      hr: num(record.heartRate),
      alt: num(
        record.enhancedAltitude ??
        record.altitude,
      ),
    });
  }

  const splits: DistanceSplit[] = [];

  let boundary = splitMeters;
  let boundaryCount = 0;

  let acc = {
    seconds: 0,
    hrSeconds: 0,
    hrSum: 0,
    ascent: 0,
  };

  const add = (
    time: number,
    hr: number | undefined,
  ) => {
    if (!Number.isFinite(time) || time < 0) {
      return;
    }

    acc.seconds += time;

    if (hr !== undefined && hr > 0) {
      acc.hrSum += hr * time;
      acc.hrSeconds += time;
    }
  };

  const close = (distance: number) => {
    if (
      distance > 0 &&
      acc.seconds > 0
    ) {
      if (splits.length >= MAX_DISTANCE_SPLITS) {
        throw new GarminApiError(
          "Maximum number of distance splits exceeded.",
          502,
        );
      }

      splits.push({
        split: splits.length + 1,

        distanceMeters: Math.round(distance),

        seconds: Math.round(acc.seconds),

        pacePerKm: formatPace(
          (acc.seconds / distance) * 1000,
        ),

        ...(acc.hrSeconds > 0 && {
          avgHeartRate: Math.round(
            acc.hrSum / acc.hrSeconds,
          ),
        }),

        ...(acc.ascent > 0 && {
          ascentMeters: Math.round(acc.ascent),
        }),
      });
    }

    acc = {
      seconds: 0,
      hrSeconds: 0,
      hrSum: 0,
      ascent: 0,
    };
  };

  for (
    let index = 1;
    index < points.length;
    index++
  ) {
    const a = points[index - 1]!;
    const b = points[index]!;

    const dt = b.t - a.t;

    if (dt <= 0) continue;

    const counted =
      dt <= MAX_RECORD_GAP_S
        ? dt
        : 0;

    const dd = b.d - a.d;

    if (dd < 0) continue;

    const hr = b.hr ?? a.hr;

    const ascent =
      a.alt !== undefined &&
      b.alt !== undefined &&
      b.alt > a.alt
        ? b.alt - a.alt
        : 0;

    let from = a.d;

    while (
      dd > 0 &&
      b.d >= boundary
    ) {
      boundaryCount++;

      if (boundaryCount > MAX_DISTANCE_SPLITS) {
        throw new GarminApiError(
          "Maximum number of split boundaries exceeded.",
          502,
        );
      }

      const fraction =
        Math.max(0, boundary - from) / dd;

      add(counted * fraction, hr);

      acc.ascent += ascent * fraction;

      close(splitMeters);

      from = Math.max(from, boundary);

      boundary += splitMeters;
    }

    if (dd > 0) {
      const fraction =
        Math.max(0, b.d - from) / dd;

      add(counted * fraction, hr);

      acc.ascent += ascent * fraction;
    } else {
      add(counted, hr);

      acc.ascent += ascent;
    }
  }

  const last = points.at(-1);

  if (last) {
    close(
      last.d - (boundary - splitMeters),
    );
  }

  return splits;
}

function formatPace(
  secondsPerKm: number,
): string {
  if (
    !Number.isFinite(secondsPerKm) ||
    secondsPerKm < 0
  ) {
    return "N/A";
  }

  const rounded = Math.round(secondsPerKm);

  return `${Math.floor(rounded / 60)}:${String(
    rounded % 60,
  ).padStart(2, "0")}`;
}

/**
 * Evenly spaced samples with a bounded
 * maximum output size.
 */
export function downsample<T>(
  items: T[],
  max: number,
): T[] {
  if (!Number.isFinite(max)) return [];

  const limit = Math.max(
    0,
    Math.min(
      Math.floor(max),
      MAX_OUTPUT_RECORDS,
    ),
  );

  if (items.length <= limit) return items;

  if (limit <= 1) {
    return items.slice(0, limit);
  }

  const step =
    (items.length - 1) / (limit - 1);

  return Array.from(
    { length: limit },
    (_, index) =>
      items[Math.round(index * step)] as T,
  );
}
