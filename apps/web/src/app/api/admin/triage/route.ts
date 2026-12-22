import { NextResponse } from "next/server";
import { GoogleGenAI } from "@google/genai";
import { createHash } from "node:crypto";
import { normalizeStoryParagraph, splitTextIntoChunks, STORY_CATEGORIES } from "@signalos/shared";
import { createAdminSupabase } from "@/lib/supabase/admin";

export const maxDuration = 60; // Allow sufficient time for batch Gemini triage

function isDeterministicTimeWaster(subject: string, content: string): { isWaste: boolean; reason: string } {
  const combined = `${subject} ${content.slice(0, 3000)}`.toLowerCase();
  if (
    /\b(security code|verification code|one-time code|one-time password|otp|confirm your email|confirm the following action|security alert|password reset|login alert|verify your account|use this code|reveal environment variable|authorization code|confirm login)\b/i.test(
      combined,
    )
  ) {
    return {
      isWaste: true,
      reason: "Automated verification / security alert / OTP notification with zero educational or tech value.",
    };
  }

  if (
    /\b(payment receipt|invoice paid|subscription renewed|order confirmation|payment succeeded|billing statement|payment confirmation)\b/i.test(
      combined,
    )
  ) {
    return {
      isWaste: true,
      reason: "Transactional receipt or billing notification.",
    };
  }

  return { isWaste: false, reason: "" };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

export async function GET() {
  try {
    const supabase = createAdminSupabase();
    if (!supabase) {
      return NextResponse.json({ error: "Supabase connection unavailable." }, { status: 503 });
    }

    const { data: emails, error } = await supabase
      .from("emails")
      .select("id, processing_status");

    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    const counts = {
      total: emails?.length ?? 0,
      failed: 0,
      pending: 0,
      processing: 0,
      processed: 0,
      ignored: 0,
    };

    for (const e of emails ?? []) {
      const status = e.processing_status as keyof typeof counts;
      if (counts[status] !== undefined) {
        counts[status] += 1;
      }
    }

    return NextResponse.json({ success: true, counts });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

export async function POST() {
  try {
    const supabase = createAdminSupabase();
    if (!supabase) {
      return NextResponse.json({ error: "Supabase connection unavailable." }, { status: 503 });
    }

    // 1. Fetch failed emails in batches of 10 to comfortably stay within serverless execution limits
    const { data: failedEmails, error: fetchErr } = await supabase
      .from("emails")
      .select("id, subject, body_text, body_html, newsletter_id, error_message, newsletters(sender_name, sender_email)")
      .eq("processing_status", "failed")
      .limit(10);

    if (fetchErr) {
      return NextResponse.json({ error: fetchErr.message }, { status: 500 });
    }

    if (!failedEmails || failedEmails.length === 0) {
      return NextResponse.json({
        success: true,
        message: "No failed emails found in database. All emails are already resolved.",
        triaged: 0,
        approved: 0,
        ignored: 0,
        deferred: 0,
        remainingFailed: 0,
      });
    }

    // 2. Discover Gemini key
    const rawKeys =
      process.env.GEMINI_API_KEYS ||
      process.env.GEMINI_API_KEY ||
      process.env.GEMINI_API_KEY_1 ||
      "";
    const apiKey = rawKeys
      .split(/[\r\n,;]+/)
      .map((k) => k.replace(/["'`;]/g, "").trim())
      .find((k) => k.length >= 15);

    let approvedCount = 0;
    let ignoredCount = 0;
    let deferredCount = 0;

    for (const email of failedEmails) {
      const emailContent = email.body_text || email.body_html || "";
      const sender = Array.isArray(email.newsletters) ? email.newsletters[0] : email.newsletters;
      const chunks = splitTextIntoChunks(emailContent);
      const segments = chunks.length > 0 ? chunks : [emailContent];

      // 1. Fast deterministic check
      const wasteCheck = isDeterministicTimeWaster(email.subject ?? "", emailContent);
      if (wasteCheck.isWaste) {
        await supabase
          .from("emails")
          .update({
            processing_status: "ignored",
            processing_started_at: null,
            next_retry_at: null,
            error_message: `Waste of time: ${wasteCheck.reason}`,
            body_html: null,
          })
          .eq("id", email.id);
        ignoredCount += 1;
        continue;
      }

      // 2. AI Triage if Gemini key available
      if (apiKey) {
        try {
          const ai = new GoogleGenAI({ apiKey });
          const stories: Array<{
            title: string;
            summary: string;
            whyItMatters: string;
            category: string;
            keyPoints: string[];
            sourceClaims: Array<{ claim: string; supportingExcerpt: string }>;
            contentText: string;
          }> = [];
          const reasons: string[] = [];

          for (let index = 0; index < segments.length; index += 1) {
            const chunk = segments[index]!;
            const prompt = `You are SignalOS's source-grounded editorial triager.
This email previously failed processing. Review segment ${index + 1} of ${segments.length}; adjacent segments overlap.
Extract every materially useful, distinct story from this segment. Do not select only one story. Combine duplicate coverage but keep independent developments separate.
For each story, write exactly two concise prose paragraphs: summary describes what happened and essential facts; whyItMatters explains practical relevance to an Indian student and AI builder, including limitations, availability, cost, or next steps only when supported by the source.
Ground every claim in this segment, preserve attribution and uncertainty, distinguish proposals from enacted changes, and keep each title, summary, and key point about the same story. Include exact sourceClaims excerpts. Do not invent personal details or hype. If important details cannot fit, flag the omission.
If the segment has no useful stories, set approved false. Do not mark the entire email noise just because this segment has none.

Subject: ${email.subject ?? "Untitled"}
Sender: ${sender?.sender_email ?? "unknown"}
Error context: ${email.error_message || "None"}
Segment:
${chunk}

Return JSON:
{
  "approved": boolean,
  "reason": "Clear explanation",
  "stories": [
    {
      "title": "Clean story title",
      "summary": "One paragraph explaining what happened and the essential facts",
      "whyItMatters": "One paragraph explaining practical relevance",
      "category": "ai-research",
      "keyPoints": ["source-supported point"],
      "sourceClaims": [{"claim": "Source-supported claim", "supportingExcerpt": "Exact quote from this segment"}]
    }
  ],
  "title": "Legacy single-story title, same as the first stories[] title",
  "summary": "Legacy single-story summary, same as the first stories[] summary",
  "whyItMatters": "Legacy single-story importance, same as the first stories[] whyItMatters",
  "category": "ai-research",
  "keyPoints": ["legacy point"]
}`;

            const res = await ai.models.generateContent({
              model: "gemini-2.5-flash",
              contents: prompt,
              config: {
                temperature: 0.2,
                responseMimeType: "application/json",
              },
            });
            const parsed = asRecord(JSON.parse(res.text || "{}")) ?? {};
            const reason = typeof parsed.reason === "string" ? parsed.reason : "";
            if (reason) reasons.push(reason);
            if (parsed.approved !== true) continue;

            const candidates: unknown[] = Array.isArray(parsed.stories) && parsed.stories.length > 0
              ? parsed.stories
              : [parsed];
            for (const rawCandidate of candidates) {
              const candidate = asRecord(rawCandidate);
              if (!candidate) continue;
              const rawCategory = typeof candidate.category === "string" ? candidate.category.toLowerCase() : "other";
              const sourceClaims = Array.isArray(candidate.sourceClaims)
                ? candidate.sourceClaims.map((rawClaim) => {
                    const claim = asRecord(rawClaim);
                    if (!claim) throw new Error("Triage returned a malformed source claim.");
                    const supportingExcerpt = String(claim.supportingExcerpt || claim.supporting_excerpt || "");
                    if (!supportingExcerpt || !chunk.includes(supportingExcerpt)) {
                      throw new Error("Triage returned a source claim without an exact supporting excerpt.");
                    }
                    return { claim: String(claim.claim || ""), supportingExcerpt };
                  })
                : [];
              const story = {
                title: String(candidate.title || email.subject || "Newsletter Story"),
                summary: normalizeStoryParagraph(String(candidate.summary || "")),
                whyItMatters: normalizeStoryParagraph(String(
                  candidate.whyItMatters || "The practical relevance is not established by the supplied source.",
                )),
                category: (STORY_CATEGORIES as readonly string[]).includes(rawCategory) ? rawCategory : "other",
                keyPoints: Array.isArray(candidate.keyPoints) ? candidate.keyPoints.map(String) : [],
                sourceClaims,
                contentText: chunk,
              };
              if (!story.summary) continue;
              const duplicate = stories.some(
                (existing) =>
                  existing.title.toLowerCase() === story.title.toLowerCase() &&
                  existing.summary.toLowerCase() === story.summary.toLowerCase(),
              );
              if (!duplicate) stories.push(story);
            }
          }

          if (stories.length > 0) {
            for (let index = 0; index < stories.length; index += 1) {
              const story = stories[index]!;
              const contentHash = createHash("sha256")
                .update(`${email.id}\n${story.title}\n${story.contentText}`)
                .digest("hex");
              const { data: article, error: articleError } = await supabase
                .from("articles")
                .insert({
                  email_id: email.id,
                  title: story.title,
                  source_name: sender?.sender_name ?? sender?.sender_email ?? null,
                  content_text: story.contentText,
                  content_hash: contentHash,
                })
                .select("id")
                .single();
              if (articleError) throw articleError;

              const { data: createdStory, error: storyError } = await supabase
                .from("stories")
                .insert({
                  canonical_title: story.title,
                  summary: story.summary,
                  why_it_matters: story.whyItMatters,
                  category: story.category,
                  key_points: story.keyPoints,
                  entities: [],
                  source_claims: story.sourceClaims,
                  novelty_score: 0.7,
                  quality_score: 0.7,
                })
                .select("id")
                .single();
              if (storyError) throw storyError;

              const { error: sourceError } = await supabase.from("story_sources").upsert({
                story_id: createdStory.id,
                article_id: article.id,
              });
              if (sourceError) throw sourceError;
            }

            const { error: updateError } = await supabase
              .from("emails")
              .update({
                processing_status: "processed",
                processing_started_at: null,
                next_retry_at: null,
                error_message: null,
                body_html: null,
              })
              .eq("id", email.id);
            if (updateError) throw updateError;
            approvedCount += 1;
            continue;
          }

          const { error: ignoredUpdateError } = await supabase
            .from("emails")
            .update({
              processing_status: "ignored",
              processing_started_at: null,
              next_retry_at: null,
              error_message: `AI triage found no useful stories: ${reasons.join("; ").slice(0, 400) || "No substantive content"}`,
              body_html: null,
            })
            .eq("id", email.id);
          if (ignoredUpdateError) throw ignoredUpdateError;
          ignoredCount += 1;
          continue;
        } catch (geminiErr: unknown) {
          console.warn("[Admin Triage] Gemini evaluation error:", geminiErr);
        }
      }

      // Keep the source and retry later rather than treating an unavailable model as a negative editorial decision.
      const { error: deferError } = await supabase
        .from("emails")
        .update({
          processing_status: "pending",
          processing_started_at: null,
          next_retry_at: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
          error_message: "AI triage deferred: Gemini is unavailable or returned an error.",
        })
        .eq("id", email.id);
      if (deferError) throw deferError;
      deferredCount += 1;
    }

    // Verify remaining failed
    const { count: remainingFailed } = await supabase
      .from("emails")
      .select("*", { count: "exact", head: true })
      .eq("processing_status", "failed");

    return NextResponse.json({
      success: true,
      message: `Triage checked ${failedEmails.length} failed emails; ${deferredCount} deferred for retry.`,
      triaged: failedEmails.length,
      approved: approvedCount,
      ignored: ignoredCount,
      deferred: deferredCount,
      remainingFailed: remainingFailed ?? 0,
    });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
