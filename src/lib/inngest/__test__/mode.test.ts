import { afterEach, describe, expect, it, vi } from "vitest";

import { isAsyncGenerationEnabled } from "@/lib/inngest/mode";

describe("isAsyncGenerationEnabled", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("is true when INNGEST_EVENT_KEY is set", () => {
    vi.stubEnv("INNGEST_EVENT_KEY", "event-key");
    vi.stubEnv("INNGEST_DEV", "");
    expect(isAsyncGenerationEnabled()).toBe(true);
  });

  it("is true when INNGEST_DEV is 1", () => {
    vi.stubEnv("INNGEST_EVENT_KEY", "");
    vi.stubEnv("INNGEST_DEV", "1");
    expect(isAsyncGenerationEnabled()).toBe(true);
  });

  it("is true when INNGEST_DEV is true", () => {
    vi.stubEnv("INNGEST_EVENT_KEY", "");
    vi.stubEnv("INNGEST_DEV", "true");
    expect(isAsyncGenerationEnabled()).toBe(true);
  });

  it("is false when the event key and dev flag are empty", () => {
    vi.stubEnv("INNGEST_EVENT_KEY", "");
    vi.stubEnv("INNGEST_DEV", "");
    expect(isAsyncGenerationEnabled()).toBe(false);
  });
});
