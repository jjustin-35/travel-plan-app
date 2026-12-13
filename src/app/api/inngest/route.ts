import { serve } from "inngest/next";

import { inngest } from "@/lib/inngest/client";
import { generateTripFunction } from "@/lib/inngest/functions/generate-trip";

export const maxDuration = 60;

export const { GET, POST, PUT } = serve({
  client: inngest,
  functions: [generateTripFunction],
});
