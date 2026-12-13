// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import RsshubMarketplaceDialog from "./RsshubMarketplaceDialog";
import i18n from "../i18n";
import type { RsshubCatalog, RsshubRouteRow } from "../types";
import { flushVirtualizerTimers } from "../test/virtualizerTeardown";

vi.hoisted(() => {
  if (
    typeof globalThis.localStorage === "undefined" ||
    typeof globalThis.localStorage?.getItem !== "function"
  ) {
    const store = new Map<string, string>();
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => void store.set(k, String(v)),
        removeItem: (k: string) => void store.delete(k),
        clear: () => store.clear(),
      },
    });
  }
});

const SAMPLE_CATALOG: RsshubCatalog = {
  generatedAt: "2026-01-01T00:00:00Z",
  namespaces: {
    bilibili: {
      name: "哔哩哔哩",
      url: "https://www.bilibili.com",
      categories: ["social-media"],
      heat: 500,
      routes: {
        "/bilibili/user/video/:id": {
          path: "user/video/:id",
          name: "UP 主投稿",
          example: "/bilibili/user/video/2267573",
          parameters: { id: "UID" },
          features: {
            requireConfig: false,
            requirePuppeteer: false,
            antiCrawler: false,
            supportBT: false,
            supportPodcast: false,
            supportScihub: false,
          },
        },
        "/bilibili/hot/search": {
          path: "hot/search",
          name: "热搜",
          features: {
            requireConfig: false,
            requirePuppeteer: true,
            antiCrawler: false,
            supportBT: false,
            supportPodcast: false,
            supportScihub: false,
          },
        },
      },
    },
  },
};

const INSTALLED_ROWS: RsshubRouteRow[] = [
  {
    routePath: "/bilibili/user/video/:id",
    enabled: true,
    envJson: "{}",
    installedAt: "2026-12-10T00:00:00Z",
  },
];

const h = vi.hoisted(() => ({
  rsshubMarketplaceCatalog: vi.fn(async () => SAMPLE_CATALOG),
  rsshubRoutesInstalled: vi.fn(async () => INSTALLED_ROWS),
  engineStatus: vi.fn(async () => ({
    installed: true,
    info: { flavor: "standard" },
    browser: null as { path: string } | null,
  })),
  listFeeds: vi.fn(async () => []),
}));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    rsshubMarketplaceCatalog: h.rsshubMarketplaceCatalog,
    rsshubRoutesInstalled: h.rsshubRoutesInstalled,
    engineStatus: h.engineStatus,
    listFeeds: h.listFeeds,
  };
});

let realGetBoundingClientRect: PropertyDescriptor | undefined;
let realOffsetHeight: PropertyDescriptor | undefined;

beforeEach(async () => {
  await i18n.changeLanguage("en");
  realGetBoundingClientRect = Object.getOwnPropertyDescriptor(
    window.HTMLElement.prototype,
    "getBoundingClientRect",
  );
  realOffsetHeight = Object.getOwnPropertyDescriptor(
    window.HTMLElement.prototype,
    "offsetHeight",
  );
  Object.defineProperty(window.HTMLElement.prototype, "offsetHeight", {
    configurable: true,
    get: () => 58,
  });
  Object.defineProperty(window.HTMLElement.prototype, "getBoundingClientRect", {
    configurable: true,
    value: () => ({
      width: 600,
      height: 500,
      top: 0,
      left: 0,
      bottom: 500,
      right: 600,
      x: 0,
      y: 0,
      toJSON: () => {},
    }),
  });
});

afterEach(async () => {
  if (realGetBoundingClientRect) {
    Object.defineProperty(
      window.HTMLElement.prototype,
      "getBoundingClientRect",
      realGetBoundingClientRect,
    );
  }
  if (realOffsetHeight) {
    Object.defineProperty(
      window.HTMLElement.prototype,
      "offsetHeight",
      realOffsetHeight,
    );
  }
  cleanup();
  await flushVirtualizerTimers();
});

const renderDialog = () => {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <RsshubMarketplaceDialog
        onClose={() => {}}
        onToast={() => {}}
        onOpenEngineSettings={() => {}}
      />
    </QueryClientProvider>,
  );
};

describe("RsshubMarketplaceDialog", () => {
  it("places tabs below the header with installed count badge and groups routes by site", async () => {
    const { container } = renderDialog();

    const header = container.querySelector(".explore-header")!;
    const tabs = container.querySelector(".rsshub-tabs")!;
    expect(header.querySelector(".rsshub-tabs")).toBeNull();
    expect(header.nextElementSibling).toBe(tabs);

    await waitFor(() => {
      expect(tabs.querySelector(".rsshub-tab-count")?.textContent).toBe("1");
    });

    await waitFor(() => {
      expect(container.querySelector(".rsshub-group-header")).toBeTruthy();
    });

    const group = container.querySelector(".rsshub-group-header")!;
    expect(group.querySelector(".rsshub-group-name")?.textContent).toBe("哔哩哔哩");
    expect(group.querySelector(".rsshub-group-domain")?.textContent).toBe("bilibili.com");
    expect(group.querySelector(".rsshub-group-count")?.textContent).toBe("2 routes");

    const rows = container.querySelectorAll(".rsshub-row");
    expect(rows.length).toBe(2);
    expect(rows[0].querySelector(".rsshub-ns")?.textContent).toBe("哔哩哔哩");

    fireEvent.click(rows[0]);
    const detail = container.querySelector(".rsshub-detail")!;
    expect(detail.querySelector(".rsshub-ns")?.textContent).toBe("哔哩哔哩");
    expect(detail.querySelector(".rsshub-detail-domain")?.textContent).toBe("bilibili.com");
  });

  it.each([true, false])("gates browser routes on verified availability (%s)", async (available) => {
    h.engineStatus.mockResolvedValueOnce({
      installed: true,
      info: { flavor: "standard" },
      browser: available ? { path: "/usr/bin/chromium" } : null,
    });
    const { container, findByText } = renderDialog();
    fireEvent.click(await findByText("热搜"));
    await waitFor(() => {
      const buttons = container.querySelectorAll<HTMLButtonElement>(".rsshub-actions button");
      expect(buttons.length).toBe(3);
      expect(Array.from(buttons).every((button) => button.disabled === !available)).toBe(true);
    });
  });

  it("resolves human-readable site name and route name in the Installed tab", async () => {
    const { container, getByRole } = renderDialog();
    const installedTab = getByRole("tab", { name: /Installed/ });
    fireEvent.click(installedTab);

    await waitFor(() => {
      const row = container.querySelector(".rsshub-installed .rsshub-row");
      expect(row).toBeTruthy();
      expect(row!.querySelector(".rsshub-row-title")?.textContent).toBe("UP 主投稿");
      expect(row!.querySelector(".rsshub-row-path")?.textContent).toContain("/bilibili/user/video/:id");
      expect(row!.querySelector(".rsshub-ns")?.textContent).toBe("哔哩哔哩");
    });
  });
});
