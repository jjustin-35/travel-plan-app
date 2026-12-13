import { randomUUID } from "crypto";

import { prisma } from "@/lib/db/prisma";
import { inngest } from "@/lib/inngest/client";
import {
  TRIP_GENERATION_EVENT,
  type TripGenerationEventData,
} from "@/lib/inngest/events";

type TripGenerationInput = TripGenerationEventData["input"];

export async function enqueueTripGeneration(
  tripId: string,
  userId: string,
  input: TripGenerationInput,
  options?: { bypassCache?: boolean }
): Promise<string> {
  const jobId = randomUUID();
  let jobCreated = false;

  try {
    await prisma.aIGenerationJob.create({
      data: {
        id: jobId,
        tripId,
        userId,
        status: "pending",
        promptInput: JSON.parse(JSON.stringify(input)),
      },
    });
    jobCreated = true;

    await inngest.send({
      id: jobId,
      name: TRIP_GENERATION_EVENT,
      data: {
        tripId,
        userId,
        input,
        jobId,
        bypassCache: options?.bypassCache,
      },
    });
    return jobId;
  } catch (err) {
    const errorMessage =
      err instanceof Error ? err.message : "Failed to enqueue generation job";
    await prisma.trip.update({
      where: { id: tripId },
      data: { status: "failed" },
    });
    if (jobCreated) {
      await prisma.aIGenerationJob.update({
        where: { id: jobId },
        data: { status: "failed", errorMessage },
      });
    }
    throw err;
  }
}
