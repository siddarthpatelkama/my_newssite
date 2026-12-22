import type { DashboardConfig } from "@signalos/shared";

export function fallbackConfig(
  edition: string,
  stories: Array<{ id: string; canonical_title: string }>,
): DashboardConfig {
  return {
    edition,
    layout: "balanced",
    sections: [{
      type: "top_stories",
      title: "Available stories · fallback selection",
      storyIds: stories.map((story) => story.id),
    }],
  };
}

export function degradedBriefingDetails(edition: string) {
  return {
    title: `SignalOS · ${edition} · Fallback`,
    introduction:
      "AI editorial generation was unavailable or returned an invalid layout. This edition uses the deterministic fallback selection; story details remain available below.",
  };
}
