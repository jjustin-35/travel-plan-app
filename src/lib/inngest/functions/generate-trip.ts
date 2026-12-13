import { NonRetriableError } from "inngest";

import { buildCacheKey } from "@/lib/cache-key";
import { prisma } from "@/lib/db/prisma";
import { replaceTripFromAi } from "@/lib/db/trip.repository";
import { inngest } from "@/lib/inngest/client";
import {
  TRIP_GENERATION_EVENT,
  type TripGenerationEventData,
} from "@/lib/inngest/events";
import {
  AIValidationError,
  generateTrip,
} from "@/lib/services/ai-generation.service";
import { getCachedTrip, setCachedTrip } from "@/lib/services/cache.service";
import type { TripResponse } from "@/lib/schemas/trip.schema";

export type StepRunner = {
  run<T>(id: string, fn: () => Promise<T>): Promise<T>;
};

function isCacheConfigured(): boolean {
  return Boolean(process.env.TRIP_REDIS_STORAGE_REDIS_URL?.trim());
}

export async function markTripGenerationFailed(
  data: { tripId: string; jobId: string },
  message: string
): Promise<void> {
  await prisma.trip.update({
    where: { id: data.tripId },
    data: { status: "failed" },
  });
  await prisma.aIGenerationJob.update({
    where: { id: data.jobId },
    data: { status: "failed", errorMessage: message },
  });
}

export async function runTripGeneration(
  data: TripGenerationEventData,
  step: StepRunner
): Promise<void> {
  await step.run("mark-processing", () =>
    prisma.aIGenerationJob.update({
      where: { id: data.jobId },
      data: { status: "processing" },
    })
  );

  let cached: TripResponse | null = null;
  if (!data.bypassCache && isCacheConfigured()) {
    cached = await step.run("read-cache", () =>
      getCachedTrip(buildCacheKey(data.userId, data.input))
    );
  }

  const result =
    cached ??
    (await step.run("generate", async () => {
      try {
        return await generateTrip(data.input);
      } catch (err) {
        if (err instanceof AIValidationError) {
          throw new NonRetriableError(err.message);
        }
        throw err;
      }
    }));

  if (!cached && isCacheConfigured()) {
    await step.run("write-cache", () =>
      setCachedTrip(buildCacheKey(data.userId, data.input), result)
    );
  }

  await step.run("save-trip", () => replaceTripFromAi(data.tripId, result));

  await step.run("mark-done", () =>
    prisma.aIGenerationJob.update({
      where: { id: data.jobId },
      data: { status: "done", completedAt: new Date() },
    })
  );
}

export const generateTripFunction = inngest.createFunction(
  {
    id: "generate-trip",
    retries: 2,
    concurrency: { limit: 3 },
    idempotency: "event.data.jobId",
    triggers: { event: TRIP_GENERATION_EVENT },
    onFailure: async ({ event, error }) => {
      const original = event.data.event.data as TripGenerationEventData;
      if (!original?.tripId || !original.jobId) return;
      await markTripGenerationFailed(
        { tripId: original.tripId, jobId: original.jobId },
        error.message
      );
    },
  },
  async ({ event, step }) => {
    await runTripGeneration(event.data as TripGenerationEventData, {
      run: (id, fn) => step.run(id, fn) as ReturnType<typeof fn>,
    });
  }
);
