/**
 * Trip generation queue/cache Redis URL.
 * Prefer TRIP_REDIS_STORAGE_REDIS_URL; fall back to legacy REDIS_URL so worker
 * and API routes stay aligned during env migrations.
 */
function firstNonEmptyUrl(
  ...candidates: Array<string | undefined>
): string | undefined {
  for (const value of candidates) {
    if (value !== undefined && value !== "") {
      return value;
    }
  }
  return undefined;
}

export function resolveTripRedisUrl(): string | undefined {
  return firstNonEmptyUrl(
    process.env.TRIP_REDIS_STORAGE_REDIS_URL,
    process.env.REDIS_URL
  );
}

export function isTripQueueEnabled(): boolean {
  return resolveTripRedisUrl() !== undefined;
}