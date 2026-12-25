// Must be first: loads .env before any env-reading module (e.g. Prisma) is evaluated.
import "./load-env";

import { Worker, type ConnectionOptions } from "bullmq";
import { prisma } from "../src/lib/db/prisma";
import { GoogleGenAI } from "@google/genai";
import IORedis from "ioredis";
import { ZodError } from "zod";
import { TripResponseSchema } from "../src/lib/schemas/trip.schema";
import type { TripGenerationJobData } from "../src/lib/queue/queue";
import { buildCacheKey } from "../src/lib/cache-key";

const GEMINI_MODEL = process.env.GEMINI_MODEL ?? "gemini-2.5-flash";

let genai: GoogleGenAI | null = null;
function getGenAI(): GoogleGenAI {
  if (!genai) {
    genai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
  }
  return genai;
}

const redis = new IORedis(process.env.TRIP_REDIS_STORAGE_REDIS_URL ?? "redis://localhost:6379", {
  maxRetriesPerRequest: null,
});

type JobData = TripGenerationJobData;

const BASE_PROMPT_TEMPLATE = `You are an expert travel planner. Generate a complete day-by-day travel itinerary in JSON format.

Traveler Information:
- Destination: {{destination}}
- Duration: {{days}} days {{nights}} nights ({{startDate}} to {{endDate}})
- Travelers: {{peopleCount}} people
- Trip type: {{tripType}}
- Budget: {{budgetRange}}
- Preferred styles: {{preferredStyles}}
- Special requirements: {{specialRequirements}}

Generate 3-8 events per day. Include meals. All text in Traditional Chinese (繁體中文).

Respond ONLY with valid JSON:
{
  "trip": {
    "title": "string",
    "days": [
      {
        "day": 1,
        "date": "YYYY-MM-DD",
        "events": [
          {
            "id": "uuid-v4",
            "title": "string",
            "location": "string",
            "description": "string (繁體中文)",
            "category": "景點 | 餐廳 | 咖啡廳 | 交通 | 住宿 | 購物 | 其他",
            "event_time": "HH:MM",
            "duration_minutes": 90,
            "sort_order": 1,
            "lat": 0.0,
            "lng": 0.0
          }
        ]
      }
    ]
  }
}`;

const insertPlaceholders = <T extends Record<string, string | number | string[] | undefined>>(template: string, input: T) => {
  return Object.entries(input).reduce((acc, [key, value]) => {
    return acc.replace(`{{${key}}}`, String(value));
  }, template);
};

async function generateTrip(input: JobData["input"]) {
  const insertInput = {
    ...input,
    budgetRange: input.budgetRange ?? "Not specified",
    preferredStyles: input.preferredStyles?.join(", ") ?? "Not specified",
    specialRequirements: input.specialRequirements ?? "None",
  };
  const prompt = insertPlaceholders(BASE_PROMPT_TEMPLATE, insertInput);

  const MAX_RETRIES = 2;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    const response = await getGenAI().models.generateContent({
      model: GEMINI_MODEL,
      contents: prompt,
      config: {
        responseMimeType: "application/json",
        maxOutputTokens: 8192,
      },
    });

    const text = response.text ?? "";
    const cleaned = text.replace(/```json\n?/g, "").replace(/```\n?/g, "").trim();

    try {
      const parsed = JSON.parse(cleaned);
      return TripResponseSchema.parse(parsed);
    } catch (err) {
      if (err instanceof ZodError && attempt < MAX_RETRIES) continue;
      throw err;
    }
  }
  throw new Error("Failed to generate valid trip");
}

type AiTripResult = {
  trip: {
    title: string;
    days: Array<{
      day: number;
      date: string;
      events: Array<{
        id: string;
        title: string;
        location: string;
        description: string;
        category: string;
        event_time: string;
        duration_minutes: number;
        sort_order: number;
        lat: number;
        lng: number;
      }>;
    }>;
  };
};

/** Persist itinerary and mark the generation job done in one transaction so BullMQ retries cannot wipe user edits after a successful write. */
async function saveTripResult(
  tripId: string,
  idempotencyKey: string,
  aiResult: AiTripResult
) {
  await prisma.$transaction(async (tx) => {
    await tx.tripDay.deleteMany({ where: { tripId } });
    await tx.trip.update({
      where: { id: tripId },
      data: {
        title: aiResult.trip.title,
        status: "ready",
        version: { increment: 1 },
      },
    });

    for (const day of aiResult.trip.days) {
      const tripDay = await tx.tripDay.create({
        data: {
          tripId,
          dayNumber: day.day,
          date: new Date(day.date),
        },
      });
      await tx.tripEvent.createMany({
        data: day.events.map((e) => ({
          id: e.id,
          tripDayId: tripDay.id,
          title: e.title,
          location: e.location,
          description: e.description,
          category: e.category,
          eventTime: e.event_time,
          durationMinutes: e.duration_minutes,
          sortOrder: e.sort_order,
          lat: e.lat,
          lng: e.lng,
        })),
      });
    }

    await tx.aIGenerationJob.updateMany({
      where: { idempotencyKey },
      data: { status: "done", completedAt: new Date() },
    });
  });
}

const worker = new Worker<JobData>(
  "trip-generation",
  async (job) => {
    const { tripId, userId, input, idempotencyKey } = job.data;
    console.log(`[Worker] Processing job ${job.id} for trip ${tripId}`);

    const existingJob = await prisma.aIGenerationJob.findUnique({
      where: { idempotencyKey },
      select: { status: true },
    });
    if (existingJob?.status === "done") {
      console.log(`[Worker] Job ${job.id} already completed, skipping`);
      return;
    }

    const cacheKey = buildCacheKey(userId, input);

    if (!job.data.bypassCache) {
      const cached = await redis.get(cacheKey);
      if (cached) {
        console.log(`[Worker] Cache hit for trip ${tripId}`);
        const aiResult = TripResponseSchema.parse(JSON.parse(cached));
        await saveTripResult(tripId, idempotencyKey, aiResult);
        return;
      }
    }

    const aiResult = await generateTrip(input);

    await saveTripResult(tripId, idempotencyKey, aiResult);
    if (!job.data.bypassCache) {
      await redis.set(cacheKey, JSON.stringify(aiResult), "EX", 600);
    }

    console.log(`[Worker] Completed job ${job.id} for trip ${tripId}`);
  },
  {
    // The app's ioredis and bullmq's bundled ioredis are separate copies, so
    // the Redis instance must be cast to bullmq's expected connection type.
    connection: redis as unknown as ConnectionOptions,
    concurrency: 3,
  }
);

worker.on("failed", async (job, err) => {
  console.error(`[Worker] Job ${job?.id} failed:`, err.message);
  if (!job?.data.tripId) return;
  const attempts = job.opts.attempts ?? 1;
  if (job.attemptsMade < attempts) return;

  await prisma.trip.update({
    where: { id: job.data.tripId },
    data: { status: "failed" },
  });
  await prisma.aIGenerationJob.updateMany({
    where: { idempotencyKey: job.data.idempotencyKey },
    data: { status: "failed", errorMessage: err.message },
  });
});

worker.on("ready", () => {
  console.log("[Worker] BullMQ worker ready, listening for jobs...");
});

process.on("SIGTERM", async () => {
  console.log("[Worker] SIGTERM received, draining...");
  await worker.close();
  await redis.quit();
  await prisma.$disconnect();
  process.exit(0);
});
