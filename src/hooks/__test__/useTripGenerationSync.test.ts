import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { REALTIME_SUBSCRIBE_STATES } from "@supabase/supabase-js";
import { act, renderHook } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  TRIP_GENERATION_STALE_FALLBACK_MS,
  TRIP_REALTIME_CONNECT_FALLBACK_MS,
  useTripGenerationSync,
} from "@/hooks/useTripGenerationSync";
import { tripKeys } from "@/lib/api/trips";

const { createClient } = vi.hoisted(() => ({
  createClient: vi.fn(),
}));

vi.mock("@/lib/supabase/client", () => ({
  createClient,
}));

type SubscribeCallback = (status: string) => void;
type ChangeCallback = () => void;

function createWrapper(queryClient: QueryClient) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return createElement(QueryClientProvider, { client: queryClient }, children);
  };
}

describe("useTripGenerationSync", () => {
  let queryClient: QueryClient;
  let subscribeCallback: SubscribeCallback | undefined;
  let changeCallback: ChangeCallback | undefined;
  let removeChannel: ReturnType<typeof vi.fn>;
  let channel: {
    on: ReturnType<typeof vi.fn>;
    subscribe: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    vi.useFakeTimers();
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    subscribeCallback = undefined;
    changeCallback = undefined;
    removeChannel = vi.fn();
    channel = {
      on: vi.fn((_event, _filter, callback: ChangeCallback) => {
        changeCallback = callback;
        return channel;
      }),
      subscribe: vi.fn((callback: SubscribeCallback) => {
        subscribeCallback = callback;
        return channel;
      }),
    };
    createClient.mockReturnValue({
      channel: vi.fn(() => channel),
      removeChannel,
    });
  });

  afterEach(() => {
    queryClient.clear();
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it("does not subscribe when generation sync is disabled", () => {
    renderHook(
      () => useTripGenerationSync({ tripId: "trip-1", enabled: false }),
      { wrapper: createWrapper(queryClient) }
    );

    expect(createClient).not.toHaveBeenCalled();
  });

  it("subscribes with postgres_changes wait when the trip is generating", () => {
    const client = createClient();
    renderHook(
      () => useTripGenerationSync({ tripId: "trip-1", enabled: true }),
      { wrapper: createWrapper(queryClient) }
    );

    expect(client.channel).toHaveBeenCalledWith("trip:trip-1", {
      config: { postgres_changes_options: { wait: true } },
    });
    expect(channel.on).toHaveBeenCalledWith(
      "postgres_changes",
      {
        event: "UPDATE",
        schema: "public",
        table: "trips",
        filter: "id=eq.trip-1",
      },
      expect.any(Function)
    );
  });

  it("refetches the trip after the realtime channel is subscribed", () => {
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");
    renderHook(
      () => useTripGenerationSync({ tripId: "trip-1", enabled: true }),
      { wrapper: createWrapper(queryClient) }
    );

    act(() => {
      subscribeCallback?.(REALTIME_SUBSCRIBE_STATES.SUBSCRIBED);
    });

    expect(invalidate).toHaveBeenCalledWith({
      queryKey: tripKeys.detail("trip-1"),
    });
  });

  it("refetches the trip when realtime reports an update", () => {
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");
    renderHook(
      () => useTripGenerationSync({ tripId: "trip-1", enabled: true }),
      { wrapper: createWrapper(queryClient) }
    );

    act(() => {
      changeCallback?.();
    });

    expect(invalidate).toHaveBeenCalledWith({
      queryKey: tripKeys.detail("trip-1"),
    });
  });

  it("falls back to polling when the realtime channel errors", () => {
    const { result } = renderHook(
      () => useTripGenerationSync({ tripId: "trip-1", enabled: true }),
      { wrapper: createWrapper(queryClient) }
    );

    expect(result.current.shouldPoll).toBe(false);

    act(() => {
      subscribeCallback?.(REALTIME_SUBSCRIBE_STATES.CHANNEL_ERROR);
    });

    expect(result.current.shouldPoll).toBe(true);
  });

  it("falls back to polling when subscribe does not complete in time", () => {
    const { result } = renderHook(
      () => useTripGenerationSync({ tripId: "trip-1", enabled: true }),
      { wrapper: createWrapper(queryClient) }
    );

    act(() => {
      vi.advanceTimersByTime(TRIP_REALTIME_CONNECT_FALLBACK_MS);
    });

    expect(result.current.shouldPoll).toBe(true);
  });

  it("falls back to polling when generation stays silent past the stale timeout", () => {
    const { result } = renderHook(
      () => useTripGenerationSync({ tripId: "trip-1", enabled: true }),
      { wrapper: createWrapper(queryClient) }
    );

    act(() => {
      subscribeCallback?.(REALTIME_SUBSCRIBE_STATES.SUBSCRIBED);
    });
    expect(result.current.shouldPoll).toBe(false);

    act(() => {
      vi.advanceTimersByTime(TRIP_GENERATION_STALE_FALLBACK_MS);
    });

    expect(result.current.shouldPoll).toBe(true);
  });

  it("refetches the trip when the page becomes visible again", () => {
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");
    renderHook(
      () => useTripGenerationSync({ tripId: "trip-1", enabled: true }),
      { wrapper: createWrapper(queryClient) }
    );

    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });

    expect(invalidate).toHaveBeenCalledWith({
      queryKey: tripKeys.detail("trip-1"),
    });
  });

  it("unsubscribes when generation sync is turned off", () => {
    const { rerender } = renderHook(
      ({ enabled }) => useTripGenerationSync({ tripId: "trip-1", enabled }),
      {
        wrapper: createWrapper(queryClient),
        initialProps: { enabled: true },
      }
    );

    rerender({ enabled: false });

    expect(removeChannel).toHaveBeenCalledWith(channel);
  });
});
