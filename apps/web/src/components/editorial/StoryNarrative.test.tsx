import assert from "node:assert/strict";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import { StoryNarrative } from "./StoryNarrative";

test("story narrative renders the facts paragraph followed by the relevance paragraph", () => {
  const markup = renderToStaticMarkup(
    createElement(StoryNarrative, {
      summary: "The model launched in a limited beta.",
      whyItMatters: "Access is invite-only, so builders should check eligibility before planning a project.",
    }),
  );

  assert.match(markup, /data-story-paragraph="summary"/);
  assert.match(markup, /data-story-paragraph="why-it-matters"/);
  assert.ok(markup.indexOf("The model launched") < markup.indexOf("Access is invite-only"));
  assert.equal((markup.match(/<p\b/g) ?? []).length, 2);
});
