import type { TFunction } from "i18next";
import type { TriageCounts, TriageRequest } from "../types";

/** Called after a fresh count, since an earlier queued click may have scored the last article. */
export function emptyTriageMessage(t: TFunction, counts: TriageCounts, job: TriageRequest) {
  const { read, unread } = counts;
  const onlyUnread = job.unreadOnly || job.query.kind === "unread";
  if (job.query.kind === "topic") {
    return t(job.mode === "retry" ? "triage.noTopicFailures" : "triage.noTopicCandidates");
  }
  if (!read.total && !unread.total) return t("triage.emptyScope");
  if (job.mode === "retry") {
    if (onlyUnread && read.failed) return t("triage.hiddenFailures", { count: read.failed });
    return t("triage.noFailures");
  }
  const messages: string[] = [];
  const scored = unread.scored + (onlyUnread ? 0 : read.scored);
  const failed = unread.failed + (onlyUnread ? 0 : read.failed);
  if (onlyUnread && !unread.total) messages.push(t("triage.noUnread"));
  else if (failed) messages.push(t("triage.onlyFailures", { count: failed }));
  else if (scored) messages.push(t(onlyUnread ? "triage.unreadScored" : "triage.allScored", { count: scored }));
  if (onlyUnread && read.pending) {
    messages.push(t(job.mode === "all" ? "triage.bulkHidden" : "triage.hiddenPending", { count: read.pending }));
  }
  if (onlyUnread && read.failed) messages.push(t("triage.hiddenFailures", { count: read.failed }));
  return messages.join(" ") || t("triage.scopeChanged");
}
