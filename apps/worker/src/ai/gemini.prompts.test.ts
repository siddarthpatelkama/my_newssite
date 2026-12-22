import assert from "node:assert/strict";
import test from "node:test";
import {
  buildBriefingPrompt,
  buildClusterTitlePrompt,
  buildExtractEmailArticlesPrompt,
  buildSynthesizeStoryPrompt,
  buildTriageFailedEmailPrompt,
  mergeExtractedEmailResults,
  normalizeStoryParagraph,
  normalizeSynthesizedStory,
  normalizeTriagedStory,
} from "./gemini";
import { splitTextIntoChunks } from "@signalos/shared";
import { extractArticlesFromHtml } from "../gmail/parser";
import { degradedBriefingDetails, fallbackConfig } from "../jobs/briefing-utils";

test("newsletter selection includes all supplied text and treats regression topics as examples only", () => {
  const suppliedText = [
    "Nano Banana has a newly announced image-editing feature.",
    "A separate report covers a Qwen model release.",
    "The source says the Shopify rewrite is only a proposal.",
  ].join("\n");
  const prompt = buildExtractEmailArticlesPrompt({
    subject: "Distinct developments",
    sender: "Example source",
    text: suppliedText,
  });

  assert.ok(prompt.includes(suppliedText));
  assert.match(prompt, /every materially useful, distinct story/);
  assert.match(prompt, /not mandatory topics/);
  assert.match(prompt, /proposals, plans, and predictions from completed events/);
  assert.match(prompt, /Combine duplicate reports of the same development/);
});

test("chunking reaches late newsletter material and extraction merging preserves distinct stories", () => {
  const text = Array.from({ length: 60 }, (_, index) => `Paragraph ${index}: ${"detail ".repeat(80)}`).join("\n");
  const chunks = splitTextIntoChunks(text, 1800, 250);
  assert.ok(chunks.length > 1);
  for (const index of [0, 20, 59]) {
    assert.ok(chunks.some((chunk) => chunk.includes(`Paragraph ${index}:`)), `missing paragraph ${index}`);
  }

  const merged = mergeExtractedEmailResults([
    {
      keep: true,
      reason: "Useful stories found",
      articles: [
        { title: "Model launch", contentText: "Model launched with a limited beta.", canonicalUrl: "https://example.test/model" },
        { title: "Funding news", contentText: "A separate company raised funding." },
      ],
    },
    {
      keep: true,
      reason: "More useful stories found",
      articles: [
        { title: "Model launch", contentText: "Model launched with a limited beta.", canonicalUrl: "https://example.test/model" },
        { title: "Model update", contentText: "The same company later added speech support." },
      ],
    },
  ]);
  assert.equal(merged.keep, true);
  assert.equal(merged.articles.length, 3);
  assert.ok(merged.articles.some((article) => article.title === "Model update"));
});

test("heuristic extraction retains every link and full-text fallback content", () => {
  const links = Array.from({ length: 25 }, (_, index) =>
    `<a href="https://example.test/story-${index}">Developer story number ${index}</a>`,
  ).join("");
  const articles = extractArticlesFromHtml(links, "");
  assert.equal(articles.length, 25);
  assert.ok(articles.some((article) => article.title === "Developer story number 24"));

  const longText = "Full newsletter content ".repeat(600);
  assert.equal(extractArticlesFromHtml("", longText)[0]?.contentText, longText);
});

test("story synthesis requests exactly two factual, single-paragraph prose fields", () => {
  const excerpt = "The source reports a limited beta, available to select users at no charge.";
  const prompt = buildSynthesizeStoryPrompt({
    title: "Limited beta announced",
    content: excerpt,
    sourceName: "Example Research",
  });

  assert.ok(prompt.includes(excerpt));
  assert.ok(prompt.includes("Source/publication: Example Research"));
  assert.match(prompt, /exactly two concise, substantive prose paragraphs/);
  assert.match(prompt, /summary is paragraph one and whyItMatters is paragraph two/);
  assert.match(prompt, /one paragraph only, with no line breaks or extra paragraphs/);
  assert.match(prompt, /availability, costs, eligibility, or next steps only when the source supports them/);
  assert.match(prompt, /Keep the title, summary, whyItMatters, and every keyPoint about this same development/);
  assert.match(prompt, /explicitly flag what was omitted/);
});

test("model story responses normalize to the existing two-paragraph story shape", () => {
  const story = normalizeSynthesizedStory({
    title: "Limited beta announced",
    summary: "The model launched.\n\nThe beta is limited.",
    whyItMatters: "Builders can test it.\nAccess is invite-only.",
    category: "ai-research",
    keyPoints: ["The beta is invite-only."],
    entities: ["Example Labs"],
    novelty: 0.8,
    sourceClaims: [{ claim: "The beta is invite-only.", supportingExcerpt: "The beta is invite-only." }],
  }, {
    title: "Limited beta announced",
    content: "The beta is invite-only.",
  });

  assert.equal(story.summary, "The model launched. The beta is limited.");
  assert.equal(story.whyItMatters, "Builders can test it. Access is invite-only.");
  assert.deepEqual(Object.keys(story).sort(), [
    "category", "entities", "keyPoints", "novelty", "sourceClaims", "summary", "title", "whyItMatters",
  ].sort());
  assert.throws(() => normalizeSynthesizedStory({
    title: "Limited beta announced",
    summary: "The model launched.",
    whyItMatters: "Builders can test it.",
    category: "ai-research",
    keyPoints: [],
    entities: [],
    novelty: 0.8,
    sourceClaims: [{ claim: "Unsupported", supportingExcerpt: "This quote is absent." }],
  }, {
    title: "Limited beta announced",
    content: "The beta is invite-only.",
  }), /exact supporting excerpt/);
});

test("triage fallback keeps the same editorial format and paragraph normalization", () => {
  const prompt = buildTriageFailedEmailPrompt({
    subject: "A model announcement",
    sender: "Example source",
    text: "The source describes the announcement.",
  });

  assert.match(prompt, /exactly two concise, substantive prose paragraphs/);
  assert.match(prompt, /distinguish proposals, plans, and predictions from completed or enacted events/);
  assert.match(prompt, /availability, costs, eligibility, or next steps only when supported by the source/);
  assert.match(prompt, /Extract every materially useful, distinct story/);
  assert.match(prompt, /"stories": \[/);
  assert.equal(normalizeStoryParagraph("First fact.\n\nSecond fact.\r\nThird fact."), "First fact. Second fact. Third fact.");

  const story = normalizeTriagedStory({
    title: "A model launch",
    summary: "It launched.\n\nThe beta is limited.",
    whyItMatters: "Builders can test it.\nAccess is invite-only.",
    category: "ai-research",
    keyPoints: ["The beta is limited."],
    entities: ["Example Labs"],
    novelty: 0.8,
  }, "Fallback title", "Source excerpt");
  assert.equal(story.summary, "It launched. The beta is limited.");
  assert.equal(story.whyItMatters, "Builders can test it. Access is invite-only.");
  assert.equal(story.keyPoints[0], "The beta is limited.");
});

test("story clustering merges duplicate coverage but preserves distinct developments", () => {
  const existing = [
    "Company launches its speech model",
    "Company raises a new funding round",
    ...Array.from({ length: 43 }, (_, index) => `Unrelated story ${index}`),
  ];
  const prompt = buildClusterTitlePrompt("Company launches its speech model", existing);

  assert.match(prompt, /exact same underlying development/);
  assert.match(prompt, /Shared company, product, topic, or technology is not enough/);
  assert.match(prompt, /Keep separate developments separate/);
  assert.match(prompt, /Otherwise return null/);
  assert.ok(prompt.includes("Unrelated story 42"));
});

test("edition prompt evaluates every supplied story and uses prior editions for repeat checks", () => {
  const stories = Array.from({ length: 16 }, (_, index) => ({
    id: `story-${index}`,
    title: `Development ${index}`,
    summary: `Source-supported summary ${index}`,
    category: index % 2 === 0 ? "engineering" : "ai-research",
    keyPoints: [`Fact from development ${index}`],
    sourceClaims: [{ claim: `Claim ${index}`, supportingExcerpt: `Quote ${index}` }],
  }));
  const prompt = buildBriefingPrompt(stories, {
    editionDate: "2026-12-23",
    tasteContext: "Reader design preference context",
    recentlyCoveredStories: [{
      id: "previous-story",
      title: "Previously covered model",
      summary: "Earlier edition source summary",
      editionDate: "2026-12-22",
    }],
  });

  for (const story of stories) {
    assert.ok(prompt.includes(story.title), `missing candidate ${story.id}`);
    assert.ok(prompt.includes(story.sourceClaims[0]?.supportingExcerpt ?? ""), `missing source claim ${story.id}`);
  }
  assert.ok(prompt.includes("Previously covered model"));
  assert.match(prompt, /Consider every supplied story before selecting/);
  assert.match(prompt, /Do not repeat a previously covered story unless the current supplied record establishes a material new development/);
  assert.match(prompt, /Keep each selected ID's headline, summary, category, and keyPoints internally consistent/);
  assert.match(prompt, /Ground every factual statement in the supplied records\/sourceClaims/);
});

test("deterministic briefing fallback keeps all stories and is visibly marked degraded", () => {
  const stories = Array.from({ length: 15 }, (_, index) => ({
    id: `story-${index}`,
    canonical_title: `Story ${index}`,
  }));
  const fallback = fallbackConfig("2026-12-23", stories);
  assert.deepEqual(fallback.sections.flatMap((section) => section.storyIds), stories.map((story) => story.id));
  assert.match(degradedBriefingDetails("2026-12-23").title, /Fallback/);
  assert.match(degradedBriefingDetails("2026-12-23").introduction, /AI editorial generation was unavailable/);
});
