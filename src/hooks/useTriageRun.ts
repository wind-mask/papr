import { useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import * as api from "../api";
import type { TriageProgress, TriageRequest } from "../types";
import { emptyTriageMessage } from "../lib/triageMessage";
import { reportError, useToasts } from "../toast";

type Notice = "budget" | "partial" | "paused" | "fallback";

export function useTriageRun(onToast: (message: string) => void) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const active = useRef<string | null>(null);
  const pending = useRef<TriageRequest[]>([]);
  const paused = useRef<TriageRequest[]>([]);
  const pausing = useRef(false);
  const [queued, setQueued] = useState(0);
  const [mode, setMode] = useState<TriageRequest["mode"] | null>(null);
  const [progress, setProgress] = useState<TriageProgress | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [retry, setRetry] = useState<{ job: TriageRequest; count: number } | null>(null);

  function refresh() {
    for (const key of ["triage-counts", "articles", "triage-low", "topic-articles", "topic-timeline"]) {
      void qc.invalidateQueries({ queryKey: [key] });
    }
  }

  async function drain() {
    pausing.current = false;
    paused.current = [];
    setNotice(null);
    setRetry(null);
    try {
      while (pending.current.length) {
        const job = pending.current.shift()!;
        const id = globalThis.crypto?.randomUUID?.() ?? `triage-${Date.now()}-${Math.random()}`;
        active.current = id;
        setMode(job.mode);
        setQueued(pending.current.length);
        setProgress(null);
        // Wait for the invocation to return (and release the backend guard)
        // before selecting candidates for the next click.
        const result = await api.triageRunBatch(id, job, (snapshot) => {
          if (active.current !== id) return;
          setProgress(snapshot);
          if (snapshot.done) refresh();
        });
        setProgress(result);
        const remaining = result.total - result.done;
        if (result.budgetPaused || result.cancelled || pausing.current) {
          paused.current = [
            ...(remaining > 0 ? [{ ...job, limit: remaining }] : []),
            ...pending.current,
          ];
          if (paused.current.length) {
            setNotice(result.budgetPaused ? "budget" : "paused");
            break;
          }
        }
        if (result.failed) {
          setRetry({ job: { query: job.query, unreadOnly: job.unreadOnly, mode: "retry" }, count: result.failed });
          setNotice("partial");
        } else if (result.textFallback) {
          setNotice((old) => old ?? "fallback");
        }
        if (result.done) {
          void qc.invalidateQueries({ queryKey: ["article"] });
          const message = t("triage.doneToast", { count: result.done - result.failed, high: result.high });
          onToast(result.imagesSent ? message + t("triage.imagesSent", { count: result.imagesSent }) : message);
        } else if (!pending.current.length) {
          const counts = await api.triageGetCounts(job.query, job.unreadOnly);
          onToast(emptyTriageMessage(t, counts, job));
        }
      }
    } catch (err) {
      if ((err as { code?: string })?.code === "noAiKey") {
        useToasts.getState().push({
          text: t("triage.noAiConfigured"),
          tone: "default",
          duration: 8000,
          action: {
            label: t("triage.openAiSettings"),
            run: () => window.dispatchEvent(new CustomEvent("papr:open-settings", { detail: "ai" })),
          },
        });
      } else {
        reportError(err);
      }
    } finally {
      pending.current = [];
      active.current = null;
      pausing.current = false;
      setQueued(0);
      setMode(null);
      refresh();
    }
  }

  function start(job: TriageRequest) {
    if (active.current && (pausing.current || job.mode !== "batch")) return;
    pending.current.push(job);
    if (active.current) setQueued(pending.current.length);
    else void drain();
  }

  function pause() {
    if (!active.current || pausing.current) return;
    pausing.current = true;
    void api.triageCancelRun(active.current).catch((err) => {
      pausing.current = false;
      reportError(err);
    });
  }

  function resume() {
    if (active.current || !paused.current.length) return;
    pending.current = paused.current;
    void drain();
  }

  return { start, pause, resume, retry, queued, progress, mode, notice,
    dismiss: () => setNotice(null), running: mode !== null };
}
