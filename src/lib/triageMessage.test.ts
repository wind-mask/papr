import { createInstance } from "i18next";
import { beforeAll, describe, expect, it } from "vitest";
import zh from "../locales/zh.json";
import type { TriageCounts, TriageRequest } from "../types";
import { emptyTriageMessage } from "./triageMessage";

const i18n = createInstance();
beforeAll(async () => {
  await i18n.init({ lng: "zh", resources: { zh: { translation: zh } } });
});

const none = { total: 0, scored: 0, pending: 0, failed: 0 };
const counts: TriageCounts = {
  read: none, unread: none, allVisible: 0, pick: 0, untriaged: 0, lowReview: 0, failed: 0,
};
const job: TriageRequest = { query: { kind: "folder", value: 1 }, unreadOnly: true, mode: "batch" };

describe("empty triage notices", () => {
  it("distinguishes an empty folder from a completed one, including hidden low scores", () => {
    expect(emptyTriageMessage(i18n.t, counts, job)).toBe(zh.triage.emptyScope);
    const scored = { ...none, total: 5, scored: 5 };
    const all = { ...counts, read: scored, unread: scored, lowReview: 10 };
    expect(emptyTriageMessage(i18n.t, all, { ...job, unreadOnly: false })).toContain("10 篇文章均已分诊");
    expect(emptyTriageMessage(i18n.t, all, job)).toContain("5 篇未读文章均已分诊");
  });

  it("distinguishes failed articles, a retry with no failures, and failures hidden by the read filter", () => {
    const failures = { ...none, total: 2, failed: 2 };
    expect(emptyTriageMessage(i18n.t, { ...counts, unread: failures }, job)).toContain("2 篇曾失败");
    const retry = { ...job, mode: "retry" } as const;
    expect(emptyTriageMessage(i18n.t, { ...counts, read: failures }, retry)).toContain("2 篇失败文章已读");
    const unread = { ...none, total: 1, pending: 1 };
    expect(emptyTriageMessage(i18n.t, { ...counts, unread }, retry)).toBe(zh.triage.noFailures);
  });

  it("explains when the library-wide unread run is empty and directs users to a library-wide action", () => {
    const read = { ...none, total: 4, pending: 4 };
    const message = emptyTriageMessage(i18n.t, { ...counts, read }, {
      query: { kind: "all" }, mode: "all", unreadOnly: true,
    });
    expect(message).toContain(zh.triage.noUnread);
    expect(message).toContain("4 篇已读文章");
    expect(message).toContain(zh.triage.runAll);
    expect(message).not.toContain("按 V");
  });
});
