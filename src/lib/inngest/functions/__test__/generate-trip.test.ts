import { beforeEach, describe, expect, it, vi } from "vitest";

import { buildCacheKey } from "@/lib/cache-key";
import { validTripInput, validTripResponse } from "@/__test__/fixtures";
import {
  AIRateLimitError,
  AIValidationError,
} from "@/lib/services/ai-generation.service";

const generateTrip = vi.fn();
const getCachedTrip = vi.fn();
const setCachedTrip = vi.fn();
const replaceTripFromAi = vi.fn();
const jobUpdate = vi.fn();
const tripUpdate = vi.fn();

vi.mock("@/lib/services/ai-generation.service", () => ({
  generateTrip: (...args: unknown[]) => generateTrip(...args),
  AIRateLimitError: class AIRateLimitError extends Error {
    constructor(message: string) {
      super(message);
      this.name = "AIRateLimitError";
    }
  },
  AIValidationError: class AIValidationError extends Error {
    constructor(message: string) {
      super(message);
      this.name = "AIValidationError";
    }
  },
}));

vi.mock("@/lib/services/cache.service", () => ({
  getCachedTrip: (...args: unknown[]) => getCachedTrip(...args),
  setCachedTrip: (...args: unknown[]) => setCachedTrip(...args),
}));

vi.mock("@/lib/db/trip.repository", () => ({
  replaceTripFromAi: (...args: unknown[]) => replaceTripFromAi(...args),
}));

vi.mock("@/lib/db/prisma", () => ({
  prisma: {
    aIGenerationJob: {
      update: (...args: unknown[]) => jobUpdate(...args),
    },
    trip: {
      update: (...args: unknown[]) => tripUpdate(...args),
    },
  },
}));

type StepCall = { id: string };
type StepRunner = {
  run: <T>(id: string, fn: () => Promise<T> | T) => Promise<T>;
};

function recordingStep(calls: StepCall[]): StepRunner {
  return {
    run: async (id, fn) => {
      calls.push({ id });
      return fn();
    },
  };
}

const eventData = {
  tripId: "trip-1",
  userId: "user-1",
  input: validTripInput,
  jobId: "job-1",
};

describe("runTripGeneration", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    vi.stubEnv("TRIP_REDIS_STORAGE_REDIS_URL", "redis://localhost:6379");
    generateTrip.mockResolvedValue(validTripResponse);
    getCachedTrip.mockResolvedValue(null);
    setCachedTrip.mockResolvedValue(undefined);
    replaceTripFromAi.mockResolvedValue(undefined);
    jobUpdate.mockResolvedValue(undefined);
    tripUpdate.mockResolvedValue(undefined);
  });

  it("uses a cache hit and skips Gemini", async () => {
    getCachedTrip.mockResolvedValue(validTripResponse);
    const calls: StepCall[] = [];

    const { runTripGeneration } = await import(
      "@/lib/inngest/functions/generate-trip"
    );
    await runTripGeneration(eventData, recordingStep(calls));

    expect(getCachedTrip).toHaveBeenCalledWith(
      buildCacheKey("user-1", validTripInput)
    );
    expect(generateTrip).not.toHaveBeenCalled();
    expect(setCachedTrip).not.toHaveBeenCalled();
    expect(replaceTripFromAi).toHaveBeenCalledWith("trip-1", validTripResponse);
    expect(jobUpdate).toHaveBeenNthCalledWith(1, {
      where: { id: "job-1" },
      data: { status: "processing" },
    });
    expect(jobUpdate).toHaveBeenLastCalledWith({
      where: { id: "job-1" },
      data: { status: "done", completedAt: expect.any(Date) },
    });
    expect(calls.map((call) => call.id)).toEqual([
      "mark-processing",
      "read-cache",
      "save-trip",
      "mark-done",
    ]);
  });

  it("generates and stores a cache miss", async () => {
    const calls: StepCall[] = [];
    const { runTripGeneration } = await import(
      "@/lib/inngest/functions/generate-trip"
    );

    await runTripGeneration(eventData, recordingStep(calls));

    expect(generateTrip).toHaveBeenCalledWith(validTripInput);
    expect(setCachedTrip).toHaveBeenCalledWith(
      buildCacheKey("user-1", validTripInput),
      validTripResponse
    );
    expect(calls.map((call) => call.id)).toEqual([
      "mark-processing",
      "read-cache",
      "generate",
      "write-cache",
      "save-trip",
      "mark-done",
    ]);
  });

  it("still calls Gemini when bypassCache is set and refreshes the cache", async () => {
    getCachedTrip.mockResolvedValue(validTripResponse);
    const { runTripGeneration } = await import(
      "@/lib/inngest/functions/generate-trip"
    );

    await runTripGeneration(
      { ...eventData, bypassCache: true },
      recordingStep([])
    );

    expect(getCachedTrip).not.toHaveBeenCalled();
    expect(generateTrip).toHaveBeenCalledWith(validTripInput);
    expect(setCachedTrip).toHaveBeenCalled();
    expect(replaceTripFromAi).toHaveBeenCalledWith("trip-1", validTripResponse);
  });

  it("skips cache reads and writes when Redis is not configured", async () => {
    vi.stubEnv("TRIP_REDIS_STORAGE_REDIS_URL", "");
    const calls: StepCall[] = [];
    const { runTripGeneration } = await import(
      "@/lib/inngest/functions/generate-trip"
    );

    await runTripGeneration(eventData, recordingStep(calls));

    expect(getCachedTrip).not.toHaveBeenCalled();
    expect(setCachedTrip).not.toHaveBeenCalled();
    expect(generateTrip).toHaveBeenCalledWith(validTripInput);
    expect(calls.map((call) => call.id)).not.toContain("read-cache");
    expect(calls.map((call) => call.id)).not.toContain("write-cache");
  });

  it("wraps validation errors so Inngest does not retry the whole run", async () => {
    generateTrip.mockRejectedValue(new AIValidationError("bad json"));
    const calls: StepCall[] = [];
    const { runTripGeneration } = await import(
      "@/lib/inngest/functions/generate-trip"
    );

    await expect(
      runTripGeneration(eventData, recordingStep(calls))
    ).rejects.toMatchObject({
      name: "NonRetriableError",
      message: expect.stringContaining("bad json"),
    });
    expect(replaceTripFromAi).not.toHaveBeenCalled();
    expect(calls.map((call) => call.id)).not.toContain("save-trip");
  });

  it("rethrows rate limit errors for Inngest retries", async () => {
    const rateLimit = new AIRateLimitError("slow down");
    generateTrip.mockRejectedValue(rateLimit);
    const { runTripGeneration } = await import(
      "@/lib/inngest/functions/generate-trip"
    );

    await expect(runTripGeneration(eventData, recordingStep([]))).rejects.toBe(
      rateLimit
    );
  });
});

describe("markTripGenerationFailed", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    jobUpdate.mockResolvedValue(undefined);
    tripUpdate.mockResolvedValue(undefined);
  });

  it("marks the trip and job failed", async () => {
    const { markTripGenerationFailed } = await import(
      "@/lib/inngest/functions/generate-trip"
    );

    await markTripGenerationFailed(
      { tripId: "trip-1", jobId: "job-1" },
      "boom"
    );

    expect(tripUpdate).toHaveBeenCalledWith({
      where: { id: "trip-1" },
      data: { status: "failed" },
    });
    expect(jobUpdate).toHaveBeenCalledWith({
      where: { id: "job-1" },
      data: { status: "failed", errorMessage: "boom" },
    });
  });
});
