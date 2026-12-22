import React from "react";

type StoryNarrativeProps = {
  summary: string | null;
  whyItMatters: string | null;
  summaryClassName?: string;
  whyContainerClassName?: string;
  whyClassName?: string;
  whyLabel?: string;
  whyLabelClassName?: string;
};

export function StoryNarrative({
  summary,
  whyItMatters,
  summaryClassName,
  whyContainerClassName,
  whyClassName,
  whyLabel,
  whyLabelClassName,
}: StoryNarrativeProps) {
  return (
    <div data-story-narrative>
      <p data-story-paragraph="summary" className={summaryClassName}>
        {summary}
      </p>
      <div className={whyContainerClassName}>
        {whyLabel ? <h2 className={whyLabelClassName}>{whyLabel}</h2> : null}
        <p data-story-paragraph="why-it-matters" className={whyClassName}>
          {whyItMatters}
        </p>
      </div>
    </div>
  );
}
