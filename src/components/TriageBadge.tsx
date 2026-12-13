import { useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { clampToViewport } from "../lib/viewport";
import type { ArticleTriageMeta } from "../types";

interface Props {
  triage: ArticleTriageMeta | null | undefined;
  variant: "row" | "reader";
  onRescue?: () => void;
}

function fmt(n: number | null): string {
  return n == null ? "—" : n.toFixed(1);
}

export default function TriageBadge({ triage, variant, onRescue }: Props) {
  const { t } = useTranslation();
  const id = useId();
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const anchor = useRef<HTMLSpanElement | null>(null);

  if (!triage || triage.status === "failed" || triage.finalScore == null) return null;
  const star = triage.status === "high" || triage.status === "rescued" ? "✦ " : "";

  if (variant === "reader") {
    if (triage.status === "low") {
      return (
        <div className="triage-low-banner" role="status">
          <div className="triage-low-banner-text">
            <strong>
              {t("triage.lowBannerText", { score: fmt(triage.finalScore) })}
            </strong>
            {triage.reason && (
              <span className="triage-low-reason">{triage.reason}</span>
            )}
            {triage.aiTags.length > 0 && (
              <span className="triage-tag-list">
                {triage.aiTags.map((tag) => (
                  <span className="triage-tag" key={tag}>
                    #{tag}
                  </span>
                ))}
              </span>
            )}
          </div>
          {onRescue && (
            <button className="triage-rescue-btn primary" onClick={onRescue}>
              {t("triage.rescueFull")}
            </button>
          )}
        </div>
      );
    }
    return (
      <div className={`triage-reader-chip ${triage.status}`}>
        <span className="triage-score">{star}{fmt(triage.finalScore)}</span>
        {triage.reason && <span>{triage.reason}</span>}
        {triage.aiTags.map((tag) => (
          <span className="triage-tag" key={tag}>#{tag}</span>
        ))}
      </div>
    );
  }

  const show = () => {
    window.clearTimeout(timer.current);
    const rect = anchor.current?.getBoundingClientRect();
    if (!rect) return;
    const width = 260;
    const height = 120;
    const clamped = clampToViewport({
      x: rect.left,
      y: rect.bottom + 6,
      width,
      height,
      margin: 8,
    });
    setPos({ left: clamped.left, top: clamped.top });
    timer.current = window.setTimeout(() => setOpen(true), 350);
  };
  const hide = () => {
    window.clearTimeout(timer.current);
    setOpen(false);
  };

  return (
    <>
      <span
        ref={anchor}
        className={`triage-badge ${triage.status}`}
        data-no-hover-preview
        tabIndex={0}
        aria-describedby={open ? id : undefined}
        onMouseEnter={show}
        onMouseLeave={hide}
        onFocus={show}
        onBlur={hide}
      >
        {star}{fmt(triage.finalScore)}
      </span>
      {open && pos && (
        <span
          id={id}
          role="tooltip"
          className="triage-tooltip"
          style={{ left: pos.left, top: pos.top }}
        >
          <span className="triage-tooltip-score">
            {t("triage.tooltipScore", {
              score: fmt(triage.finalScore),
              base: fmt(triage.baseScore),
              interest: `${triage.interestDelta >= 0 ? "+" : ""}${triage.interestDelta.toFixed(1)}`,
            })}
          </span>
          {triage.reason && (
            <span className="triage-tooltip-row">
              {t("triage.tooltipReason", { reason: triage.reason })}
            </span>
          )}
          {triage.aiTags.length > 0 && (
            <span className="triage-tooltip-row">
              {t("triage.tooltipTags", {
                tags: triage.aiTags.map((tag) => `#${tag}`).join(" "),
              })}
            </span>
          )}
        </span>
      )}
    </>
  );
}