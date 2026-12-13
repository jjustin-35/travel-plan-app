import { beforeEach, describe, expect, it, vi } from "vitest";

import { enqueueTripGeneration } from "@/lib/queue/enqueue";
import { validTripInput } from "@/__test__/fixtures";

const send = vi.fn();
const add = vi.fn();
const jobCreate = vi.fn();
const jobUpdate = vi.fn();
const tripUpdate = vi.fn();

vi.mock("@/lib/inngest/client", () => ({
  inngest: {
    send: (...args: unknown[]) => send(...args),
  },
}));

vi.mock("@/lib/queue/queue", () => ({
  getTripQueue: () => ({ add }),
}));

vi.mock("@/lib/db/prisma", () => ({
  prisma: {
    aIGenerationJob: {
      create: (...args: unknown[]) => jobCreate(...args),
      update: (...args: unknown[]) => jobUpdate(...args),
    },
    trip: {
      update: (...args: unknown[]) => tripUpdate(...args),
    },
  },
}));

describe("enqueueTripGeneration", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    jobCreate.mockImplementation(async (args: { data: { id: string } }) => ({
      id: args.data.id,
    }));
    send.mockResolvedValue(undefined);
    add.mockResolvedValue(undefined);
  });

  it("sends an Inngest event and skips cache when asked", async () => {
    const jobId = await enqueueTripGeneration("trip-1", "user-1", validTripInput, {
      bypassCache: true,
    });

    expect(jobId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
    );
    expect(add).not.toHaveBeenCalled();
    expect(jobCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ id: jobId }),
      })
    );
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        id: jobId,
        name: "trip/generate.requested",
        data: expect.objectContaining({
          tripId: "trip-1",
          userId: "user-1",
          input: validTripInput,
          jobId,
          bypassCache: true,
        }),
      })
    );
  });

  it("marks the trip and job failed when the send rejects", async () => {
    send.mockRejectedValue(new Error("inngest down"));

    await expect(
      enqueueTripGeneration("trip-1", "user-1", validTripInput)
    ).rejects.toThrow("inngest down");

    expect(tripUpdate).toHaveBeenCalledWith({
      where: { id: "trip-1" },
      data: { status: "failed" },
    });
    expect(jobUpdate).toHaveBeenCalledWith({
      where: { id: expect.any(String) },
      data: { status: "failed", errorMessage: "inngest down" },
    });
  });
});
