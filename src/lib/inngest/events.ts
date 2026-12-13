import type { TripInput } from "@/lib/schemas/trip.schema";

export const TRIP_GENERATION_EVENT = "trip/generate.requested" as const;

export type TripGenerationEventData = {
  tripId: string;
  userId: string;
  input: TripInput;
  jobId: string;
  bypassCache?: boolean;
};
