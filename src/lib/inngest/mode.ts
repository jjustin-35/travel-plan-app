export function isAsyncGenerationEnabled(): boolean {
  const eventKey = process.env.INNGEST_EVENT_KEY?.trim() ?? "";
  const dev = process.env.INNGEST_DEV?.trim().toLowerCase() ?? "";
  return eventKey.length > 0 || dev === "1" || dev === "true";
}
