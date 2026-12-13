import IORedis from "ioredis";

let connection: IORedis | null = null;

export function getRedisConnection(): IORedis {
  const url = process.env.TRIP_REDIS_STORAGE_REDIS_URL?.trim();
  if (!url) {
    throw new Error("TRIP_REDIS_STORAGE_REDIS_URL is not set");
  }
  if (!connection) {
    connection = new IORedis(url, { maxRetriesPerRequest: null });
  }
  return connection;
}
