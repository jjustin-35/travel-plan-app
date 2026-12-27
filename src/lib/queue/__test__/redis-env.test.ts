import { afterEach, describe, expect, it, vi } from "vitest";

import { isTripQueueEnabled, resolveTripRedisUrl } from "@/lib/queue/redis-env";

describe("redis-env", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("prefers TRIP_REDIS_STORAGE_REDIS_URL over legacy REDIS_URL", () => {
    vi.stubEnv("TRIP_REDIS_STORAGE_REDIS_URL", "redis://primary:6379");
    vi.stubEnv("REDIS_URL", "redis://legacy:6379");

    expect(resolveTripRedisUrl()).toBe("redis://primary:6379");
    expect(isTripQueueEnabled()).toBe(true);
  });

  it("falls back to REDIS_URL when trip storage URL is unset", () => {
    vi.stubEnv("TRIP_REDIS_STORAGE_REDIS_URL", "");
    vi.stubEnv("REDIS_URL", "rediss://upstash.example:6379");

    expect(resolveTripRedisUrl()).toBe("rediss://upstash.example:6379");
    expect(isTripQueueEnabled()).toBe(true);
  });

  it("treats empty strings as disabled", () => {
    vi.stubEnv("TRIP_REDIS_STORAGE_REDIS_URL", "");
    vi.stubEnv("REDIS_URL", "");

    expect(resolveTripRedisUrl()).toBeUndefined();
    expect(isTripQueueEnabled()).toBe(false);
  });
});