import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  generateTrip,
  generateAlternatives,
  AIRateLimitError,
  AIValidationError,
} from "@/lib/services/ai-generation.service";
import {
  validTripInput,
  validTripResponse,
  validTripEvent,
  VALID_EVENT_ID_2,
  VALID_EVENT_ID_3,
} from "@/__test__/fixtures";

const { mockGenerate } = vi.hoisted(() => ({
  mockGenerate: vi.fn(),
}));

vi.mock("@google/genai", () => ({
  GoogleGenAI: class GoogleGenAI {
    models = { generateContent: mockGenerate };
  },
}));

describe("ai-generation.service", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("generateTrip", () => {
    it("parses valid JSON response from Gemini", async () => {
      mockGenerate.mockResolvedValue({
        text: JSON.stringify(validTripResponse),
      });

      const result = await generateTrip(validTripInput);
      expect(result).toEqual(validTripResponse);
      expect(mockGenerate).toHaveBeenCalledTimes(1);
    });

    it("strips markdown code fences before parsing", async () => {
      mockGenerate.mockResolvedValue({
        text: "```json\n" + JSON.stringify(validTripResponse) + "\n```",
      });

      const result = await generateTrip(validTripInput);
      expect(result.trip.title).toBe("東京五日遊");
    });

    it("retries on Zod validation failure then succeeds", async () => {
      mockGenerate
        .mockResolvedValueOnce({
          text: JSON.stringify({ trip: { title: "" } }),
        })
        .mockResolvedValueOnce({
          text: JSON.stringify(validTripResponse),
        });

      const result = await generateTrip(validTripInput);
      expect(result).toEqual(validTripResponse);
      expect(mockGenerate).toHaveBeenCalledTimes(2);
    });

    it("throws AIValidationError after exhausting retries", async () => {
      mockGenerate.mockResolvedValue({
        text: JSON.stringify({ trip: { title: "" } }),
      });

      await expect(generateTrip(validTripInput)).rejects.toBeInstanceOf(
        AIValidationError
      );
      expect(mockGenerate).toHaveBeenCalledTimes(3);
    });

    it("throws AIRateLimitError on 429 status", async () => {
      mockGenerate.mockRejectedValue({ status: 429, message: "Rate limit" });
      await expect(generateTrip(validTripInput)).rejects.toBeInstanceOf(
        AIRateLimitError
      );
    });

    it("calls Gemini with a larger output budget and thinking disabled", async () => {
      mockGenerate.mockResolvedValue({
        text: JSON.stringify(validTripResponse),
      });

      await generateTrip(validTripInput);

      expect(mockGenerate).toHaveBeenCalledWith(
        expect.objectContaining({
          config: expect.objectContaining({
            responseMimeType: "application/json",
            maxOutputTokens: 32768,
            thinkingConfig: { thinkingBudget: 0 },
          }),
        })
      );
    });

    it("retries truncated output without format correction then succeeds", async () => {
      const truncatedJson = '{"trip":{"title":"東京","days":[{"events":[{"lat":35.';
      mockGenerate
        .mockResolvedValueOnce({
          text: truncatedJson,
          candidates: [{ finishReason: "MAX_TOKENS" }],
        })
        .mockResolvedValueOnce({
          text: JSON.stringify(validTripResponse),
        });

      const result = await generateTrip(validTripInput);
      expect(result).toEqual(validTripResponse);
      expect(mockGenerate).toHaveBeenCalledTimes(2);

      const retryPrompt = mockGenerate.mock.calls[1][0].contents as string;
      expect(retryPrompt).toContain("Previous Output Truncated");
      expect(retryPrompt).not.toContain("Format Correction Required");
      expect(retryPrompt).not.toContain(truncatedJson);
    });

    it("throws AIValidationError after truncated retries are exhausted", async () => {
      mockGenerate.mockResolvedValue({
        text: '{"trip":{"title":"東京","days":[{"events":[{"lat":35.',
        candidates: [{ finishReason: "MAX_TOKENS" }],
      });

      await expect(generateTrip(validTripInput)).rejects.toThrow(
        /MAX_TOKENS/
      );
      expect(mockGenerate).toHaveBeenCalledTimes(3);
    });
  });

  describe("generateAlternatives", () => {
    const alternatives = [
      validTripEvent,
      { ...validTripEvent, id: VALID_EVENT_ID_2, title: "晴空塔" },
      { ...validTripEvent, id: VALID_EVENT_ID_3, title: "上野公園" },
    ];

    it("returns exactly 3 validated alternatives", async () => {
      mockGenerate.mockResolvedValue({
        text: JSON.stringify(alternatives),
      });

      const result = await generateAlternatives(
        validTripEvent,
        [],
        "2026-04-01"
      );
      expect(result).toHaveLength(3);
      expect(result[0].title).toBe("淺草寺");
    });

    it("throws AIValidationError when alternatives are invalid", async () => {
      mockGenerate.mockResolvedValue({
        text: JSON.stringify([validTripEvent]),
      });

      await expect(
        generateAlternatives(validTripEvent, [], "2026-04-01")
      ).rejects.toBeInstanceOf(AIValidationError);
    });

    it("retries truncated alternatives without format correction then succeeds", async () => {
      const truncatedJson = '[{"id":"partial","lat":35.';
      mockGenerate
        .mockResolvedValueOnce({
          text: truncatedJson,
          candidates: [{ finishReason: "MAX_TOKENS" }],
        })
        .mockResolvedValueOnce({
          text: JSON.stringify(alternatives),
        });

      const result = await generateAlternatives(
        validTripEvent,
        [],
        "2026-04-01"
      );
      expect(result).toHaveLength(3);

      const retryPrompt = mockGenerate.mock.calls[1][0].contents as string;
      expect(retryPrompt).toContain("Previous Output Truncated");
      expect(retryPrompt).not.toContain("Format Correction Required");
      expect(retryPrompt).not.toContain(truncatedJson);
    });
  });
});
