
import { z } from "zod";
import { decodeFit, unzipActivity } from "../../garmin/fit";
import {
  type ToolContext,
  READ_ONLY,
  date,
  dateRange,
  fetchInWindows,
  resolveRange,
} from "../context";
import { error, jsonResult, safely } from "../result";
import { activityTotals } from "../summaries";

const PAGE_SIZE = 100;
const MAX_GROUPED_ACTIVITIES = 1000;
const MAX_PAGE_OFFSET = 10_000;
const MAX_FILTER_LENGTH = 64;
const MAX_SEARCH_LENGTH = 200;
const MAX_FILTER_ITEMS = 20;
const MAX_DATA_DEPTH = 64;

type Activity = Record<string, unknown>;

/**
 * Identify personal, location, social
 * and device-identification fields.
 */
function isSensitiveKey(key: string): boolean {
  const normalized = key
    .replace(/[^a-zA-Z0-9]/g, "")
    .toLowerCase();

  return (
    normalized === "proto" ||
    normalized === "constructor" ||
    normalized === "prototype" ||
    normalized === "lat" ||
    normalized === "lon" ||
    normalized === "lng" ||
    normalized.endsWith("lat") ||
    normalized.endsWith("long") ||
    normalized.endsWith("lon") ||
    normalized.includes("latitude") ||
    normalized.includes("longitude") ||
    normalized.includes("coordinates") ||
    normalized.includes("location") ||
    normalized.includes("gpsposition") ||
    normalized.includes("polyline") ||
    normalized.includes("mapimage") ||
    normalized.includes("routepoints") ||
    normalized.includes("address") ||
    normalized.includes("email") ||
    normalized.includes("phone") ||
    normalized.includes("serialnumber") ||
    normalized.includes("deviceid") ||
    normalized.includes("userid") ||
    normalized.includes("profileid") ||
    normalized.includes("globalid") ||
    normalized.includes("macaddress") ||
    normalized.includes("bluetoothaddress") ||
    normalized.includes("antdevice") ||
    normalized.includes("displayname") ||
    normalized.includes("fullname") ||
    normalized.includes("profilename") ||
    normalized.includes("profileimage") ||
    normalized.startsWith("owner") ||
    normalized.startsWith("activitylike") ||
    normalized === "likedbyuser" ||
    normalized === "commentedbyuser" ||
    normalized === "requestorrelationship" ||
    normalized === "numberofactivitylikes" ||
    normalized === "numberofactivitycomments" ||
    normalized === "activityname" ||
    normalized === "description" ||
    normalized === "notes"
  );
}

/**
 * Recursively remove unnecessary personal data.
 */
function sanitizeActivityData(
  value: unknown,
  depth = 0,
): unknown {
  if (depth > MAX_DATA_DEPTH) {
    return undefined;
  }

  if (Array.isArray(value)) {
    return value.map((item) =>
      sanitizeActivityData(item, depth + 1),
    );
  }

  if (
    value === null ||
    typeof value !== "object" ||
    value instanceof Date
  ) {
    return value;
  }

  const result: Activity = Object.create(null);

  for (const [key, item] of Object.entries(value)) {
    if (isSensitiveKey(key)) continue;

    result[key] = sanitizeActivityData(
      item,
      depth + 1,
    );
  }

  return result;
}

/** Validate Garmin filter keys. */
const filterKey = z
  .string()
  .min(1)
  .max(MAX_FILTER_LENGTH)
  .regex(/^[a-zA-Z0-9_]+$/);

const typeKey = (
  value: unknown,
): string | undefined => {
  if (typeof value === "string") {
    return value;
  }

  if (value && typeof value === "object") {
    const key = (value as Activity).typeKey;

    if (typeof key === "string") {
      return key;
    }
  }

  return undefined;
};

/**
 * Compact activity summary.
 * No activity names, locations or personal identifiers.
 */
function summarizeActivity(
  activity: Activity,
): Activity {
  const pick = (...keys: string[]) =>
    Object.fromEntries(
      keys.map((key) => [key, activity[key]]),
    );

  return {
    ...pick("activityId"),

    activityType: typeKey(activity.activityType),
    eventType: typeKey(activity.eventType),

    ...pick(
      "startTimeLocal",
      "distance",
      "duration",
      "movingDuration",
      "elapsedDuration",
      "elevationGain",
      "averageSpeed",
      "averageHR",
      "maxHR",
      "avgPower",
      "normPower",
      "calories",
      "activityTrainingLoad",
      "aerobicTrainingEffect",
      "anaerobicTrainingEffect",
      "trainingEffectLabel",
      "vO2MaxValue",
      "lapCount",
      "hrTimeInZone_1",
      "hrTimeInZone_2",
      "hrTimeInZone_3",
      "hrTimeInZone_4",
      "hrTimeInZone_5",
    ),
  };
}

const activityId = z
  .number()
  .int()
  .positive()
  .max(Number.MAX_SAFE_INTEGER)
  .describe(
    "Garmin activity ID, from garmin_search_activities.",
  );

export function registerActivityTools({
  server,
  garmin,
  today,
}: ToolContext) {
  server.registerTool(
    "garmin_search_activities",
    {
      title: "Search activities",

      description:
        "Search recorded activities with filters, newest first by default. " +
        "Use groupBy for weekly, monthly or total training summaries. " +
        "The server processes up to 1000 activities and returns totals per sport and period. " +
        "Metrics include distance, duration, moving time, ascent, calories, training load and average heart rate. " +
        "Summary results include activity type, start time, distance in metres, duration in seconds, speed in m/s, heart rate, power, elevation, training effect and time in HR zones. " +
        "detail=full returns extended activity records with personal and location fields removed. " +
        "Use activityId with garmin_get_activity or garmin_get_activity_fit for details.",

      inputSchema: z.object({
        startDate: date(
          "Earliest local start date, inclusive",
        ).optional(),

        endDate: date(
          "Latest local start date, inclusive",
        ).optional(),

        activityType: filterKey
          .optional()
          .describe(
            "Parent activity type, such as running, cycling, swimming or walking.",
          ),

        activitySubType: filterKey
          .optional()
          .describe(
            "Subtype such as trail_running or treadmill_running.",
          ),

        excludedActivitySubTypes: z
          .array(filterKey)
          .max(MAX_FILTER_ITEMS)
          .optional()
          .describe("Subtype keys to exclude."),

        eventType: z
          .enum([
            "race",
            "training",
            "recreation",
            "fitness",
            "specialEvent",
            "uncategorized",
          ])
          .optional(),

        search: z
          .string()
          .max(MAX_SEARCH_LENGTH)
          .optional()
          .describe(
            "Text to find in activity names and descriptions.",
          ),

        favoritesOnly: z.boolean().optional(),

        minDistanceMeters: z
          .number()
          .int()
          .nonnegative()
          .optional(),

        maxDistanceMeters: z
          .number()
          .int()
          .nonnegative()
          .optional(),

        minDurationSeconds: z
          .number()
          .int()
          .nonnegative()
          .optional(),

        maxDurationSeconds: z
          .number()
          .int()
          .nonnegative()
          .optional(),

        minElapsedSeconds: z
          .number()
          .int()
          .nonnegative()
          .optional(),

        maxElapsedSeconds: z
          .number()
          .int()
          .nonnegative()
          .optional(),

        minElevationGainMeters: z
          .number()
          .int()
          .nonnegative()
          .optional(),

        maxElevationGainMeters: z
          .number()
          .int()
          .nonnegative()
          .optional(),

        minAvgPowerWatts: z
          .number()
          .int()
          .nonnegative()
          .optional(),

        boundingBox: z
          .object({
            north: z.number().min(-90).max(90),
            south: z.number().min(-90).max(90),
            east: z.number().min(-180).max(180),
            west: z.number().min(-180).max(180),
          })
          .optional()
          .describe(
            "Filter activities by start area. Coordinates are not returned.",
          ),

        dive: z
          .object({
            minMaxDepthCm: z
              .number()
              .int()
              .nonnegative()
              .optional(),

            maxMaxDepthCm: z
              .number()
              .int()
              .nonnegative()
              .optional(),

            minBottomTimeSeconds: z
              .number()
              .int()
              .nonnegative()
              .optional(),

            maxBottomTimeSeconds: z
              .number()
              .int()
              .nonnegative()
              .optional(),

            decompression: z.boolean().optional(),
          })
          .optional(),

        requiredFields: z
          .array(filterKey)
          .max(MAX_FILTER_ITEMS)
          .optional(),

        includeChildren: z
          .boolean()
          .default(false),

        sortBy: filterKey.optional(),

        sortOrder: z
          .enum(["asc", "desc"])
          .default("desc"),

        start: z
          .number()
          .int()
          .nonnegative()
          .max(MAX_PAGE_OFFSET)
          .default(0),

        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .default(20),

        detail: z
          .enum(["summary", "full"])
          .default("summary")
          .describe(
            "summary: compact rows. full: extended records with personal and location fields removed.",
          ),

        groupBy: z
          .enum(["week", "month", "total"])
          .optional()
          .describe(
            "Return training totals instead of individual activities.",
          ),
      }),

      annotations: {
        title: "Search activities",
        ...READ_ONLY,
      },
    },

    (input) =>
      safely(async () => {
        if (
          input.startDate &&
          input.endDate &&
          input.startDate > input.endDate
        ) {
          return error(
            "startDate must not be after endDate.",
          );
        }

        if (
          input.boundingBox &&
          input.boundingBox.north <
            input.boundingBox.south
        ) {
          return error(
            "Invalid geographic bounding box.",
          );
        }

        const ranges = [
          [
            input.minDistanceMeters,
            input.maxDistanceMeters,
          ],
          [
            input.minDurationSeconds,
            input.maxDurationSeconds,
          ],
          [
            input.minElapsedSeconds,
            input.maxElapsedSeconds,
          ],
          [
            input.minElevationGainMeters,
            input.maxElevationGainMeters,
          ],
          [
            input.dive?.minMaxDepthCm,
            input.dive?.maxMaxDepthCm,
          ],
          [
            input.dive?.minBottomTimeSeconds,
            input.dive?.maxBottomTimeSeconds,
          ],
        ];

        for (const [min, max] of ranges) {
          if (
            min !== undefined &&
            max !== undefined &&
            min > max
          ) {
            return error(
              "A minimum filter value exceeds its maximum.",
            );
          }
        }

        const search = (
          start: number,
          limit: number,
        ) =>
          garmin.getJson<Activity[]>(
            "/activitylist-service/activities/search/activities",
            {
              start,
              limit,

              startDate: input.startDate,
              endDate: input.endDate,

              activityType: input.activityType,
              activitySubType:
                input.activitySubType,

              excludedActivitySubType:
                input.excludedActivitySubTypes,

              eventType: input.eventType,
              search: input.search,

              favorite:
                input.favoritesOnly === undefined
                  ? undefined
                  : input.favoritesOnly
                    ? 1
                    : 0,

              minDistance:
                input.minDistanceMeters,

              maxDistance:
                input.maxDistanceMeters,

              minDuration:
                input.minDurationSeconds,

              maxDuration:
                input.maxDurationSeconds,

              minElapsedDuration:
                input.minElapsedSeconds,

              maxElapsedDuration:
                input.maxElapsedSeconds,

              minElevation:
                input.minElevationGainMeters,

              maxElevation:
                input.maxElevationGainMeters,

              minAvgPower:
                input.minAvgPowerWatts,

              upperLatitude:
                input.boundingBox?.north,

              lowerLatitude:
                input.boundingBox?.south,

              rightLongitude:
                input.boundingBox?.east,

              leftLongitude:
                input.boundingBox?.west,

              lowerMaxDepth:
                input.dive?.minMaxDepthCm,

              upperMaxDepth:
                input.dive?.maxMaxDepthCm,

              minBottomTime:
                input.dive?.minBottomTimeSeconds,

              maxBottomTime:
                input.dive?.maxBottomTimeSeconds,

              decoDive:
                input.dive?.decompression,

              requiredField:
                input.requiredFields,

              excludeChildren:
                !input.includeChildren,

              sortBy: input.sortBy,
              sortOrder: input.sortOrder,
            },
          );

        if (input.groupBy) {
          const all: Activity[] = [];

          for (
            let start = 0;
            start < MAX_GROUPED_ACTIVITIES;
            start += PAGE_SIZE
          ) {
            const page =
              (await search(start, PAGE_SIZE)) ??
              [];

            if (!Array.isArray(page)) {
              return error(
                "Garmin returned an unexpected activity response.",
              );
            }

            const remaining =
              MAX_GROUPED_ACTIVITIES -
              all.length;

            all.push(
              ...page
                .slice(0, remaining)
                .map(summarizeActivity),
            );

            if (
              page.length < PAGE_SIZE ||
              all.length >= MAX_GROUPED_ACTIVITIES
            ) {
              break;
            }
          }

          const totals = activityTotals(
            all,
            input.groupBy,
          );

          const grand = activityTotals(
            all,
            "total",
          ).find((row) => row.sport === "all");

          const capped =
            all.length >= MAX_GROUPED_ACTIVITIES;

          const note =
            `${all.length} activities processed: ` +
            `${grand?.distanceKm ?? 0} km, ` +
            `${grand?.durationHours ?? 0} h.` +
            " Periods without activities are not listed." +
            (
              capped
                ? ` Capped at ${MAX_GROUPED_ACTIVITIES} activities. Narrow the date range for complete totals.`
                : ""
            );

          return jsonResult(totals, { note });
        }

        const rows =
          (await search(
            input.start,
            input.limit,
          )) ?? [];

        if (!Array.isArray(rows)) {
          return error(
            "Garmin returned an unexpected activity response.",
          );
        }

        const boundedRows = rows.slice(
          0,
          input.limit,
        );

        const nextOffset =
          input.start + input.limit;

        const note =
          boundedRows.length === input.limit
            ? nextOffset <= MAX_PAGE_OFFSET
              ? `${boundedRows.length} activities. More may exist: call again with start=${nextOffset}.`
              : `${boundedRows.length} activities. Pagination limit reached; narrow the date range.`
            : `${boundedRows.length} activities; no more results.`;

        return input.detail === "full"
          ? jsonResult(
              sanitizeActivityData(boundedRows),
              { note },
            )
          : jsonResult(
              boundedRows.map(summarizeActivity),
              { note },
            );
      }),
  );

  server.registerTool(
    "garmin_get_activity",
    {
      title: "Get activity details",

      description:
        "Extended activity summary including training effect, load, power, running dynamics, temperature and split summaries. Personal identifiers and location fields are removed.",

      inputSchema: z.object({
        activityId,
      }),

      annotations: {
        title: "Get activity details",
        ...READ_ONLY,
      },
    },

    ({ activityId }) =>
      safely(async () => {
        const data = await garmin.getJson(
          `/activity-service/activity/${activityId}`,
        );

        return jsonResult(
          sanitizeActivityData(data),
        );
      }),
  );

  server.registerTool(
    "garmin_get_activity_workouts",
    {
      title: "Get activity workouts",

      description:
        "Structured workouts, planned steps and targets performed during an activity. Personal identifiers and location fields are removed.",

      inputSchema: z.object({
        activityId,
      }),

      annotations: {
        title: "Get activity workouts",
        ...READ_ONLY,
      },
    },

    ({ activityId }) =>
      safely(async () => {
        const data = await garmin.getJson(
          `/activity-service/activity/${activityId}/workouts`,
        );

        return jsonResult(
          sanitizeActivityData(data),
        );
      }),
  );

  server.registerTool(
    "garmin_get_activity_fit",
    {
      title: "Decode activity file",

      description:
        "Download and decode the original FIT activity file. " +
        "Returns sessions, laps, computed distance splits, pace, average heart rate, ascent, Garmin splits, time in zones and device information without unique identifiers. " +
        "Computed splits exclude record gaps longer than 30 seconds; they may differ from Garmin Connect. " +
        "The last split may be shorter. " +
        "FIT running cadence is per leg: double it for steps per minute. " +
        "Set includeRecords for a downsampled timeline containing elapsed seconds, distance, speed, heart rate, cadence, power, altitude and temperature. " +
        "GPS coordinates and unique device identifiers are not intentionally included.",

      inputSchema: z.object({
        activityId,

        includeRecords: z
          .boolean()
          .default(false)
          .describe(
            "Include the training timeline as a table.",
          ),

        maxRecords: z
          .number()
          .int()
          .min(10)
          .max(1000)
          .default(200)
          .describe(
            "Maximum number of timeline rows.",
          ),

        splitDistanceMeters: z
          .number()
          .int()
          .min(100)
          .max(50_000)
          .default(1000)
          .describe(
            "Distance per split: 1000 for kilometres, 1609 for miles.",
          ),
      }),

      annotations: {
        title: "Decode activity file",
        ...READ_ONLY,
      },
    },

    ({
      activityId,
      includeRecords,
      maxRecords,
      splitDistanceMeters,
    }) =>
      safely(async () => {
        const archive = await garmin.getBytes(
          `/download-service/files/activity/${activityId}`,
        );

        const files = unzipActivity(archive)
          .filter(({ name }) =>
            /\.fit$/i.test(name),
          );

        if (files.length === 0) {
          return error(
            "The activity file contains no FIT data.",
          );
        }

        const decoded = files.map(
          ({ name, data }) =>
            decodeFit(name, data, {
              includeRecords,
              maxRecords,
              splitDistance:
                splitDistanceMeters,
            }),
        );

        return jsonResult(
          sanitizeActivityData(
            decoded.length === 1
              ? decoded[0]
              : decoded,
          ),
        );
      }),
  );

  server.registerTool(
    "garmin_get_wellness_activities",
    {
      title: "Get wellness activities",

      description:
        "Wellness activity summaries for a date range, including summary values and time in zones. Personal identifiers and location fields are removed.",

      inputSchema: z.object(dateRange),

      annotations: {
        title: "Get wellness activities",
        ...READ_ONLY,
      },
    },

    (input) =>
      safely(async () => {
        const range = resolveRange(
          today,
          input,
          { defaultDays: 30 },
        );

        if ("error" in range) {
          return error(range.error);
        }

        const items = await fetchInWindows(
          range.start,
          range.end,
          31,
          async (from, to) => {
            const data = await garmin.getJson<
              unknown[]
            >(
              `/wellnessactivity-service/activity/summary/range/${from}/${to}`,
            );

            if (data === null) return [];

            if (!Array.isArray(data)) {
              throw new Error(
                "Invalid wellness response.",
              );
            }

            return data.map((item) =>
              sanitizeActivityData(item),
            );
          },
        );

        return jsonResult(items);
      }),
  );
}
