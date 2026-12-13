import { useIsMutating, useMutation, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import * as api from "../api";
import { reportError, toast } from "../toast";
import type { ArticleTriageMeta } from "../types";
import TriageBadge from "./TriageBadge";

interface Props {
  articleId: number;
  triage?: ArticleTriageMeta | null;
  onRescue: () => void;
}

export default function ArticleTriage({ articleId, triage, onRescue }: Props) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const busy = useIsMutating({ mutationKey: ["triage-one"] }) > 0;
  const run = useMutation({
    mutationKey: ["triage-one", articleId],
    mutationFn: api.triageRunOne,
    onError: reportError,
    onSuccess: (result, id) => {
      if (result.budgetPaused) return toast.error(t("triage.oneBudget"));
      if (!result.done) return toast.error(t("triage.oneMissing"));
      if (result.failed) return toast.error(t("triage.oneFailed"));
      toast.show(t("triage.oneDone") + (result.textFallback ? " " + t("triage.textFallback")
        : result.imagesSent ? t("triage.imagesSent", { count: result.imagesSent }) : ""));
      void qc.invalidateQueries({ queryKey: ["article-topics", id] });
      for (const key of ["topics", "topic-articles", "topic-timeline", "triage-low", "triage-interest-signals"]) {
        void qc.invalidateQueries({ queryKey: [key] });
      }
    },
    onSettled: (_data, _error, id) => {
      void qc.invalidateQueries({ queryKey: ["article", id] });
      void qc.invalidateQueries({ queryKey: ["articles"] });
      void qc.invalidateQueries({ queryKey: ["triage-counts"] });
    },
  });
  const action = triage?.status === "failed" ? "triage.retryOne" : triage ? "triage.forceOne" : "triage.runOne";
  return (
    <div className="article-triage">
      <TriageBadge triage={triage} variant="reader" onRescue={onRescue} />
      <button type="button" className="triage-one" disabled={busy}
        onClick={() => run.mutate(articleId)} title={t("triage.oneHint")}>
        {run.isPending && run.variables === articleId ? t("triage.oneRunning") : t(action)}
      </button>
    </div>
  );
}
