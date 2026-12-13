import { useTranslation } from "react-i18next";
import type { TriageCounts } from "../types";

export function TriageStats({ counts, error }: { counts?: TriageCounts; error: boolean }) {
  const { t } = useTranslation();
  if (error || !counts) {
    return <div className="triage-stats">{t(error ? "common.loadFailed" : "common.loading")}</div>;
  }
  const { read, unread } = counts;
  const columns = ["total", "scored", "pending", "failed"] as const;
  return (
    <table className="triage-stats">
      <caption>{t("triage.statsCaption")}</caption>
      <thead>
        <tr>
          <th scope="col">{t("triage.readState")}</th>
          {columns.map((key) => <th scope="col" key={key}>{t(`triage.${key}`)}</th>)}
        </tr>
      </thead>
      <tbody>
        {(["unread", "read", "combined"] as const).map((state) => (
          <tr key={state}>
            <th scope="row">{t(`triage.${state}`)}</th>
            {columns.map((key) => (
              <td key={key}>{state === "combined" ? read[key] + unread[key] : counts[state][key]}</td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  );
}
