
import { GarminClient, GarminApiError } from "../garmin/client";
import { authenticate } from "./auth";

const HEADERS = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
};

function json(data: unknown, status = 200): Response {
  return Response.json(data, {
    status,
    headers: HEADERS,
  });
}

function validDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false;
  }

  const date = new Date(`${value}T00:00:00Z`);

  return (
    Number.isFinite(date.getTime()) &&
    date.toISOString().slice(0, 10) === value
  );
}

const ACTIVITY_FIELDS = [
  "activityId",
  "activityType",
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
  "lapCount",
  "hrTimeInZone_1",
  "hrTimeInZone_2",
  "hrTimeInZone_3",
  "hrTimeInZone_4",
  "hrTimeInZone_5",
];

function summarizeActivity(
  activity: Record<string, unknown>,
): Record<string, unknown> {
  const result = Object.fromEntries(
    ACTIVITY_FIELDS
      .filter((key) => key in activity)
      .map((key) => [key, activity[key]]),
  );

  const type = activity.activityType;

  result.activityType =
    typeof type === "object" && type !== null
      ? (type as { typeKey?: string }).typeKey
      : type;

  return result;
}

export async function handleRest(
  request: Request,
  env: Env,
): Promise<Response> {
  const unauthorized = await authenticate(request, env);

  if (unauthorized) {
    return unauthorized;
  }

  if (request.method !== "GET") {
    return json({ error: "Method not allowed" }, 405);
  }

  const url = new URL(request.url);

  if (url.pathname === "/api/health") {
    return json({
      status: "ok",
      service: "garmin-connect-gpt",
      version: "0.1.0",
      timezone: env.TIMEZONE || "Europe/Prague",
    });
  }

  try {
    const garmin = new GarminClient({
      apiKey: env.GARMIN_API_KEY,
      region: env.GARMIN_REGION,
      kv: env.OAUTH_KV,
    });

    if (url.pathname === "/api/activities") {
      const startDate =
        url.searchParams.get("startDate") || undefined;

      const endDate =
        url.searchParams.get("endDate") || undefined;

      const activityType =
        url.searchParams.get("activityType") || undefined;

      const limit = Number(
        url.searchParams.get("limit") ?? "20",
      );

      const start = Number(
        url.searchParams.get("start") ?? "0",
      );

      if (
        (startDate && !validDate(startDate)) ||
        (endDate && !validDate(endDate)) ||
        (startDate && endDate && startDate > endDate)
      ) {
        return json({ error: "Invalid date range" }, 400);
      }

      if (
        !Number.isInteger(limit) ||
        limit < 1 ||
        limit > 100 ||
        !Number.isSafeInteger(start) ||
        start < 0 ||
        start > 10000
      ) {
        return json(
          { error: "Invalid pagination parameters" },
          400,
        );
      }

      if (
        activityType &&
        !/^[a-zA-Z0-9_]{1,64}$/.test(activityType)
      ) {
        return json({ error: "Invalid activity type" }, 400);
      }

      const activities = await garmin.getJson<
        Record<string, unknown>[]
      >(
        "/activitylist-service/activities/search/activities",
        {
          start,
          limit,
          startDate,
          endDate,
          activityType,
          excludeChildren: true,
          sortOrder: "desc",
        },
      );

      const rows = (activities ?? []).map(
        summarizeActivity,
      );

      return json({
        count: rows.length,
        start,
        limit,
        hasMore: rows.length === limit,
        units: {
          distance: "m",
          duration: "s",
          speed: "m/s",
          heartRate: "bpm",
          power: "W",
          elevation: "m",
        },
        activities: rows,
      });
    }

    return json({ error: "Endpoint not found" }, 404);

  } catch (error) {
    if (error instanceof GarminApiError) {
      return json(
        {
          error: "Garmin API request failed",
          garminStatus: error.status,
        },
        error.status === 429 ? 429 : 502,
      );
    }

    return json(
      { error: "Internal server error" },
      500,
    );
  }
}
