"use client";

import { REALTIME_SUBSCRIBE_STATES } from "@supabase/supabase-js";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { tripKeys } from "@/lib/api/trips";
import { createClient } from "@/lib/supabase/client";

export const TRIP_GENERATION_POLL_MS = 3000;
export const TRIP_REALTIME_CONNECT_FALLBACK_MS = 20_000;
export const TRIP_GENERATION_STALE_FALLBACK_MS = 45_000;

type UseTripGenerationSyncOptions = {
  tripId: string;
  enabled: boolean;
};

export function useTripGenerationSync({
  tripId,
  enabled,
}: UseTripGenerationSyncOptions) {
  const queryClient = useQueryClient();
  const [shouldPoll, setShouldPoll] = useState(false);

  useEffect(() => {
    if (!enabled) {
      setShouldPoll(false);
      return;
    }

    let cancelled = false;
    let subscribed = false;
    let staleFallback = false;
    const supabase = createClient();

    const refetchTrip = () => {
      void queryClient.invalidateQueries({ queryKey: tripKeys.detail(tripId) });
    };

    const enablePolling = () => {
      if (cancelled) return;
      setShouldPoll(true);
      refetchTrip();
    };

    const channel = supabase
      .channel(`trip:${tripId}`, {
        config: { postgres_changes_options: { wait: true } },
      })
      .on(
        "postgres_changes",
        {
          event: "UPDATE",
          schema: "public",
          table: "trips",
          filter: `id=eq.${tripId}`,
        },
        () => {
          refetchTrip();
        }
      )
      .subscribe((status) => {
        if (cancelled) return;

        if (status === REALTIME_SUBSCRIBE_STATES.SUBSCRIBED) {
          subscribed = true;
          if (!staleFallback) setShouldPoll(false);
          // Cover updates that landed before postgres_changes became active.
          refetchTrip();
          return;
        }

        if (
          status === REALTIME_SUBSCRIBE_STATES.CHANNEL_ERROR ||
          status === REALTIME_SUBSCRIBE_STATES.TIMED_OUT
        ) {
          enablePolling();
        }
      });

    const connectFallbackTimer = window.setTimeout(() => {
      if (!cancelled && !subscribed) enablePolling();
    }, TRIP_REALTIME_CONNECT_FALLBACK_MS);

    const staleFallbackTimer = window.setTimeout(() => {
      if (cancelled) return;
      staleFallback = true;
      enablePolling();
    }, TRIP_GENERATION_STALE_FALLBACK_MS);

    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") refetchTrip();
    };
    document.addEventListener("visibilitychange", onVisibilityChange);

    return () => {
      cancelled = true;
      window.clearTimeout(connectFallbackTimer);
      window.clearTimeout(staleFallbackTimer);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      void supabase.removeChannel(channel);
    };
  }, [enabled, queryClient, tripId]);

  return { shouldPoll: enabled && shouldPoll };
}
