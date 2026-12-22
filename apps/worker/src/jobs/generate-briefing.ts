import { DashboardConfigSchema, LAYOUT_VARIANTS, SECTION_TYPES } from "@signalos/shared";
import { writeBriefing, hasGeminiKey, type RecentlyCoveredStory } from "../ai/gemini";
import { env } from "../env";
import { supabase } from "../supabase";
import { withJobSpan } from "../telemetry";
import { degradedBriefingDetails, fallbackConfig } from "./briefing-utils";

async function getRecentlyCoveredStories(edition: string): Promise<RecentlyCoveredStory[]> {
  const { data: previousBriefings, error: briefingsError } = await supabase
    .from("daily_briefings")
    .select("edition_date, sections")
    .eq("status", "published")
    .lt("edition_date", edition)
    .order("edition_date", { ascending: false })
    .limit(3);

  if (briefingsError) {
    console.warn("[generateDailyBriefing] Error loading recent editions:", briefingsError.message);
    return [];
  }

  const editionByStoryId = new Map<string, string>();
  for (const briefing of previousBriefings ?? []) {
    if (!Array.isArray(briefing.sections)) continue;
    for (const section of briefing.sections) {
      if (!Array.isArray(section?.storyIds)) continue;
      for (const storyId of section.storyIds) {
        if (typeof storyId === "string" && !editionByStoryId.has(storyId)) {
          editionByStoryId.set(storyId, briefing.edition_date);
        }
      }
    }
  }

  const storyIds = [...editionByStoryId.keys()];
  if (storyIds.length === 0) return [];

  const { data: stories, error: storiesError } = await supabase
    .from("stories")
    .select("id, canonical_title, summary")
    .in("id", storyIds);

  if (storiesError) {
    console.warn("[generateDailyBriefing] Error loading recently covered stories:", storiesError.message);
    return [];
  }

  return (stories ?? []).map((story) => ({
    id: story.id,
    title: story.canonical_title,
    summary: story.summary ?? "",
    editionDate: editionByStoryId.get(story.id) ?? "",
  }));
}

export async function generateDailyBriefing(date = new Date()) {
  const edition = date.toISOString().slice(0, 10);
  const editionCutoff = date.toISOString();
  const since = new Date(date);
  since.setUTCDate(since.getUTCDate() - 2);

  let { data: stories, error } = await supabase
    .from("stories")
    .select("id, canonical_title, summary, why_it_matters, key_points, source_claims, category")
    .gte("last_updated_at", since.toISOString())
    .lt("last_updated_at", editionCutoff)
    .order("novelty_score", { ascending: false });

  if (error) {
    console.warn("[generateDailyBriefing] Error querying recent stories:", error.message);
  }

  if (!stories?.length && error) {
    const { data: fallbackStories, error: fallbackError } = await supabase
      .from("stories")
      .select("id, canonical_title, summary, why_it_matters, key_points, source_claims, category")
      .lt("last_updated_at", editionCutoff)
      .order("last_updated_at", { ascending: false })
      .limit(12);
    if (fallbackError) {
      console.warn("[generateDailyBriefing] Error querying fallback stories:", fallbackError.message);
    }
    stories = fallbackStories ?? [];
  }

  if (!stories?.length) {
    return { skipped: true, reason: "no stories" };
  }

  let config = fallbackConfig(edition, stories);
  let title = `SignalOS · ${edition}`;
  let introduction = "A curated view of developments across your newsletters.";
  const geminiAvailable = hasGeminiKey();
  let degraded = !geminiAvailable;

  if (geminiAvailable) {
    try {
      // Query recent user taste feedback with full design metadata to inform adaptive UI theming
      const { data: rawTasteRatings } = await supabase
        .from("ui_taste_feedback")
        .select("theme_id, score, sentiment, notes")
        .order("created_at", { ascending: false })
        .limit(15);

      const parsedTasteRatings = (rawTasteRatings || []).map((row) => {
        let meta: Record<string, any> = {};
        try {
          if (row.notes && row.notes.startsWith("{")) {
            meta = JSON.parse(row.notes);
          }
        } catch {
          // ignore
        }
        return {
          themeId: row.theme_id,
          themeName: meta.themeName || row.theme_id,
          score: row.score,
          sentiment: row.sentiment,
          keywords: meta.keywords || [],
          fontFamily: meta.fontFamily || null,
          colors: meta.colors || null,
          atmosphere: meta.atmosphere || null,
          layoutStyle: meta.layoutStyle || null,
        };
      });

      const generated = await withJobSpan(
        "gemini.generate_daily_briefing",
        { "gen_ai.operation.name": "generate_daily_briefing" },
        async () =>
          writeBriefing(
            stories.map((story) => ({
              id: story.id,
              title: story.canonical_title,
              summary: story.summary ?? "",
              category: story.category,
              whyItMatters: story.why_it_matters,
              keyPoints: Array.isArray(story.key_points) ? story.key_points : [],
              sourceClaims: Array.isArray(story.source_claims) ? story.source_claims : [],
            })),
            {
              editionDate: edition,
              tasteRatings: parsedTasteRatings,
              recentlyCoveredStories: await getRecentlyCoveredStories(edition),
            },
          ),
      );

      const validLayout = (LAYOUT_VARIANTS as readonly string[]).includes(generated?.layout)
        ? (generated.layout as (typeof LAYOUT_VARIANTS)[number])
        : "balanced";

      const validSections = (generated?.sections || [])
        .map((sec: any) => ({
          type: (SECTION_TYPES as readonly string[]).includes(sec?.type) ? sec.type : "top_stories",
          title: String(sec?.title || "Top Developments"),
          storyIds: Array.isArray(sec?.storyIds)
            ? sec.storyIds.filter((id: string) => stories.some((s) => s.id === id))
            : [],
        }))
        .filter((sec: any) => sec.storyIds.length > 0);

      const parsed = DashboardConfigSchema.safeParse({
        edition,
        layout: validLayout,
        sections: validSections.length > 0 ? validSections : fallbackConfig(edition, stories).sections,
        themeSpec: generated?.themeSpec,
      });
      if (parsed.success) config = parsed.data;
      degraded = !parsed.success || validSections.length === 0;
      title = generated.title || title;
      introduction = generated.introduction || introduction;
    } catch (e) {
      console.warn("[generateDailyBriefing] Error generating AI briefing, using fallback:", e);
      degraded = true;
    }
  }

  if (degraded) {
    const details = degradedBriefingDetails(edition);
    title = details.title;
    introduction = details.introduction;
  }

  const { data: briefing, error: briefingError } = await supabase
    .from("daily_briefings")
    .upsert(
      {
        edition_date: edition,
        title,
        introduction,
        sections: config.sections,
        status: "published",
        published_at: new Date().toISOString(),
      },
      { onConflict: "edition_date" },
    )
    .select("id")
    .maybeSingle();

  if (briefingError) {
    console.error("[generateDailyBriefing] Error upserting daily_briefings:", briefingError);
    return { skipped: true, reason: briefingError.message };
  }

  if (briefing?.id) {
    const { error: configError } = await supabase.from("dashboard_configs").upsert(
      {
        briefing_id: briefing.id,
        config,
      },
      { onConflict: "briefing_id" },
    );
    if (configError) {
      console.warn("[generateDailyBriefing] Warning upserting dashboard_configs:", configError.message);
    }
  }

  // Storage optimization: prune heavy raw HTML from ignored noise emails to conserve storage
  try {
    await supabase
      .from("emails")
      .update({ body_html: null })
      .eq("processing_status", "ignored")
      .not("body_html", "is", null);
  } catch (pruneErr) {
    console.warn("[Storage Pruner] Warning pruning ignored body_html:", pruneErr);
  }

  return { skipped: false, degraded, briefingId: briefing?.id, edition };
}
