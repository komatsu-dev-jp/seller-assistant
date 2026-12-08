import { readFileSync } from "node:fs";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as contracts from "@resale/contracts";
import * as domain from "@resale/domain";

type Element = {
  type: string | ((props: unknown) => Element);
  props: Record<string, unknown>;
  key?: string;
};
const source = readFileSync(new URL("./mercari-import-panel.tsx", import.meta.url), "utf8");
const workspaceId = "81111111-1111-4111-8111-111111111111";
const skuId = "82222222-2222-4222-8222-222222222222";
const fixture = [
  "商品名：青いシャツ",
  "価格：2,000円",
  "出品状況：出品中",
  "商品ID：m000000001",
  "補足：送信しない未解析行",
  "",
  "商品名：黒いパンツ",
  "価格：0円",
  "出品状況：出品中",
  "",
  "商品名：白いジャケット",
  "価格：3,500円",
  "出品状況：取引完了",
  "商品ID：m000000002",
].join("\n");

function mount(component: "panel" | "photos" = "panel") {
  const slots: unknown[] = [];
  let cursor = 0;
  const effects: Array<() => void | (() => void)> = [];
  const react = {
    useState(initial: unknown) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = typeof initial === "function" ? initial() : initial;
      return [
        slots[index],
        (value: unknown) => {
          slots[index] = typeof value === "function" ? value(slots[index]) : value;
        },
      ];
    },
    useRef(initial: unknown) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = { current: initial };
      return slots[index];
    },
    useEffect(effect: () => void | (() => void), deps: unknown[]) {
      const index = cursor++;
      if (JSON.stringify(slots[index]) !== JSON.stringify(deps)) {
        slots[index] = deps;
        effects.push(effect);
      }
    },
  };
  const jsx = (type: Element["type"], props: Element["props"], key?: string) => ({
    type,
    props,
    key,
  });
  const exports: {
    MercariImportPanel?: (props: unknown) => Element;
    ListingPhotos?: (props: unknown) => Element;
    fingerprintInput?: (input: string) => string;
    statusText?: (status: "unknown" | "unavailable", confirmed: boolean, raw: string) => string;
  } = {};
  const compiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.ReactJSX,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;
  new Function("require", "exports", compiled)((name: string) => {
    if (name === "react") return react;
    if (name === "react/jsx-runtime") return { jsx, jsxs: jsx, Fragment: "fragment" };
    if (name === "@resale/contracts") return contracts;
    if (name === "@resale/domain") return domain;
    if (name === "../lib/workflow-item-selection") return { workflowItemHref: () => "/workflow" };
    if (name.endsWith(".css")) return { default: {} };
    throw new Error(name);
  }, exports);
  return {
    fingerprintInput: exports.fingerprintInput!,
    statusText: exports.statusText!,
    render() {
      cursor = 0;
      const result =
        component === "panel"
          ? exports.MercariImportPanel!({ workspaceId })
          : exports.ListingPhotos!({ workspaceId, skuId });
      for (const effect of effects.splice(0)) effect();
      return result;
    },
  };
}
function elements(tree: unknown): Element[] {
  if (!tree || typeof tree !== "object") return [];
  if (Array.isArray(tree)) return tree.flatMap(elements);
  const node = tree as Element;
  return [node, ...elements(node.props?.children)];
}
function text(tree: unknown): string {
  if (typeof tree === "string" || typeof tree === "number") return String(tree);
  if (Array.isArray(tree)) return tree.map(text).join("");
  return tree && typeof tree === "object" ? text((tree as Element).props?.children) : "";
}
function button(tree: Element, value: string): Element {
  const result = elements(tree).find(
    (item) => item.type === "button" && text(item).includes(value),
  );
  if (!result) throw new Error(`Missing button: ${value}`);
  return result;
}
function checkbox(tree: Element, value: string): Element {
  const label = elements(tree).find((item) => item.type === "label" && text(item).includes(value));
  const result = elements(label).find(
    (item) => item.type === "input" && item.props.type === "checkbox",
  );
  if (!result) throw new Error(`Missing checkbox: ${value}`);
  return result;
}
function click(node: Element) {
  (node.props.onClick as () => void)();
}
function change(node: Element, value: unknown) {
  (node.props.onChange as (event: unknown) => void)({ target: value });
}
async function flush() {
  for (let i = 0; i < 35; i++) await Promise.resolve();
}
const response = (payload: unknown, status = 200) => ({
  ok: status < 400,
  status,
  json: async () => payload,
});
const matches = [
  {
    exists: false,
    skuId,
    hasPhoto: false,
    previousPriceYen: 1000,
    previousCondition: null,
    previousStatus: "active",
    previousRawStatus: "出品中",
    previousCompletedOwnListingConfirmed: null,
    previousPriceSource: "sales_check",
    previousPriceCheckedOn: "2026-12-01",
    revision: "a".repeat(64),
  },
  {
    exists: false,
    skuId: null,
    hasPhoto: null,
    previousPriceYen: null,
    previousCondition: null,
    previousStatus: null,
    previousRawStatus: null,
    previousCompletedOwnListingConfirmed: null,
    previousPriceSource: null,
    previousPriceCheckedOn: null,
    revision: "b".repeat(64),
  },
  {
    exists: false,
    skuId: null,
    hasPhoto: null,
    previousPriceYen: null,
    previousCondition: null,
    previousStatus: null,
    previousRawStatus: null,
    previousCompletedOwnListingConfirmed: null,
    previousPriceSource: null,
    previousPriceCheckedOn: null,
    revision: "c".repeat(64),
  },
];

afterEach(() => vi.unstubAllGlobals());

describe("Mercari import panel", () => {
  it("does not display ambiguous sold wording as a confirmed sale", () => {
    const { statusText } = mount();
    expect(statusText("unknown", false, "売却済みです")).not.toContain("売却済み");
    expect(statusText("unavailable", false, "販売されていない（売却済み）")).toBe(
      "販売されていない（取引完了は未確認）",
    );
    expect(statusText("unavailable", false, "取引中")).toBe("取引中（取引完了は未確認）");
    expect(statusText("unavailable", false, "出品停止")).toBe("出品停止（取引完了は未確認）");
  });
  it("distinguishes other unparsed lines, normalizes line endings, and rejects private fields", () => {
    const { fingerprintInput } = mount();
    expect(fingerprintInput("商品名：同じ服\r\n価格：100円\r\n")).toBe(
      fingerprintInput("商品名：同じ服\n価格：100円"),
    );
    expect(fingerprintInput("商品名：同じ服\n説明外：A")).not.toBe(
      fingerprintInput("商品名：同じ服\n説明外：B"),
    );
    expect(() => fingerprintInput("商品名：同じ服\n住所：含めない")).toThrow("取り除いてから");
    expect(() => fingerprintInput("商品名\t価格\t購入者名\n青い服\t2000\t架空の名前")).toThrow(
      "取り除いてから",
    );
  });

  it("shows an unparsed private line but never fingerprints or sends it", async () => {
    const digest = vi.fn();
    const fetch = vi.fn();
    vi.stubGlobal("crypto", { subtle: { digest } });
    vi.stubGlobal("fetch", fetch);
    const host = mount();
    change(
      elements(host.render()).find((item) => item.type === "textarea")!,
      {
        value: `${fixture}\n住所：含めない`,
      },
    );
    click(button(host.render(), "候補を読み取る"));
    await flush();
    expect(text(host.render())).toContain("解析できなかった行：2件");
    expect(text(host.render())).toContain("取り除いてから読み取ってください");
    expect(digest).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("parses three candidates locally, excludes unparsed text, and saves only explicitly confirmed changes", async () => {
    vi.stubGlobal("crypto", { subtle: { digest: async () => new Uint8Array(32).fill(5).buffer } });
    const saved = {
      productId: "m000000002",
      productUrl: null,
      title: "白いジャケット",
      priceYen: 3500,
      condition: null,
      status: "transaction_completed",
      rawStatus: "取引完了",
      description: null,
      photoUrls: [],
      completedOwnListingConfirmed: true,
    };
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(response({ rows: matches }))
      .mockResolvedValueOnce(response({ saved: 3 }))
      .mockResolvedValueOnce(response({ drafts: [saved] }))
      .mockResolvedValueOnce(response({ rows: matches }));
    vi.stubGlobal("fetch", fetch);
    const host = mount();
    const textarea = elements(host.render()).find((item) => item.type === "textarea")!;
    change(textarea, { value: fixture });
    change(checkbox(host.render(), "自分の出品一覧"), { checked: true });
    click(button(host.render(), "候補を読み取る"));
    await flush();
    expect(text(host.render())).toContain("取り込み候補：3件");
    expect(text(host.render())).toContain("解析できなかった行：1件");
    expect(text(host.render())).toContain("取引完了（未確認）");
    expect(text(host.render())).toContain("重複未判定");
    expect(text(host.render())).toContain("0円");
    expect(fetch).not.toHaveBeenCalled();

    click(button(host.render(), "保存前に照合"));
    await flush();
    const previewBody = JSON.parse(fetch.mock.calls[0]![1].body as string);
    expect(previewBody.positions).toEqual([0, 1, 2]);
    expect(JSON.stringify(previewBody)).not.toContain("住所");
    expect(JSON.stringify(previewBody)).not.toContain("送信しない未解析行");
    expect(text(host.render())).toContain("登録済み");
    expect(text(host.render())).toContain("販売状況の本人確認");
    expect(text(host.render())).toContain("2026-12-01");
    expect(checkbox(host.render(), "価格：1,000円").props.checked).toBe(false);
    change(checkbox(host.render(), "価格：1,000円"), { checked: true });
    change(checkbox(host.render(), "この商品の取引完了を確認"), { checked: true });
    click(button(host.render(), "下書きと選んだ変更を保存"));
    await flush();
    const saveBody = JSON.parse(fetch.mock.calls[1]![1].body as string);
    expect(saveBody.expectations[0]).toMatchObject({
      confirmPrice: true,
      confirmCondition: false,
      confirmStatus: false,
    });
    expect(saveBody.expectations[2]).toMatchObject({
      confirmStatus: true,
      confirmOwnCompleted: true,
    });
    expect(text(host.render())).toContain("3件の取り込み情報を保存");
    expect(text(host.render())).toContain("売却済み");
  });

  it("shows a registered product's confirmed sale again after saving and comparing", async () => {
    vi.stubGlobal("crypto", { subtle: { digest: async () => new Uint8Array(32).buffer } });
    const before = { ...matches[0], previousStatus: "active", previousRawStatus: "出品中" };
    const after = {
      ...before,
      previousStatus: "transaction_completed",
      previousRawStatus: "取引完了",
      previousCompletedOwnListingConfirmed: true,
      revision: "d".repeat(64),
    };
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(response({ rows: [before] }))
      .mockResolvedValueOnce(response({ saved: 1 }))
      .mockResolvedValueOnce(response({ drafts: [] }))
      .mockResolvedValueOnce(response({ rows: [after] }));
    vi.stubGlobal("fetch", fetch);
    const host = mount();
    change(
      elements(host.render()).find((item) => item.type === "textarea")!,
      { value: "商品名：架空の服\n商品ID：m000000001\n出品状況：取引完了" },
    );
    change(checkbox(host.render(), "自分の出品一覧"), { checked: true });
    click(button(host.render(), "候補を読み取る"));
    await flush();
    click(button(host.render(), "保存前に照合"));
    await flush();
    change(checkbox(host.render(), "この商品の取引完了を確認"), { checked: true });
    click(button(host.render(), "下書きと選んだ変更を保存"));
    await flush();
    expect(text(host.render())).toContain("保存済みの出品状況：売却済み");
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it("requires renewed owner confirmation when pasted text changes", async () => {
    vi.stubGlobal("crypto", { subtle: { digest: async () => new Uint8Array(32).buffer } });
    vi.stubGlobal("fetch", vi.fn());
    const host = mount();
    change(
      elements(host.render()).find((item) => item.type === "textarea")!,
      { value: fixture },
    );
    change(checkbox(host.render(), "自分の出品一覧"), { checked: true });
    expect(checkbox(host.render(), "自分の出品一覧").props.checked).toBe(true);
    change(
      elements(host.render()).find((item) => item.type === "textarea")!,
      { value: `${fixture}\n新しい行` },
    );
    expect(checkbox(host.render(), "自分の出品一覧").props.checked).toBe(false);
  });

  it("adds a private photo for the matched SKU and retries a lost response with the same ID", async () => {
    const assetId = "83333333-3333-4333-8333-333333333333";
    vi.stubGlobal("crypto", { randomUUID: () => assetId });
    const first = { workspaceId, skuId, photos: [], missingRoles: ["front", "back"] };
    const stored = {
      assetId,
      workspaceId,
      skuId,
      role: "front",
      mimeType: "image/png",
      sizeBytes: 10,
      width: 100,
      height: 100,
      createdAt: "2026-12-08T00:00:00.000Z",
    };
    const after = {
      workspaceId,
      skuId,
      photos: [stored],
      missingRoles: ["back"],
    };
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(response(first))
      .mockResolvedValueOnce(response(null, 503))
      .mockResolvedValueOnce(response(stored, 201))
      .mockResolvedValueOnce(response(after));
    vi.stubGlobal("fetch", fetch);
    const host = mount("photos");
    host.render();
    await flush();
    expect(text(host.render())).toContain("正面・背面");
    const file = new File(["fake image"], "photo.png", { type: "image/png" });
    const input = elements(host.render()).find(
      (item) => item.type === "input" && item.props.type === "file",
    )!;
    change(input, { files: [file] });
    click(button(host.render(), "選んだ写真を追加"));
    await flush();
    expect(text(host.render())).toContain("同じ写真で再試行");
    click(button(host.render(), "選んだ写真を追加"));
    await flush();
    expect(fetch.mock.calls[1]![0]).toBe(fetch.mock.calls[2]![0]);
    expect(fetch.mock.calls[1]![0]).toContain(`assetId=${assetId}`);
    expect(fetch.mock.calls[1]![1].body).toBe(file);
    expect(text(host.render())).toContain("追加写真を保存しました");
    expect(text(host.render())).toContain("不足している写真：背面");
  });
});
