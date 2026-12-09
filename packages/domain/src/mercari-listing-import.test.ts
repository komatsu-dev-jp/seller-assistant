import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  isMercariProductId,
  mercariListingPasteMaxCandidates,
  mercariListingPasteMaxLength,
  mercariProductIdFromUrl,
  parseMercariListingPaste,
} from "./mercari-listing-import.js";

const anonymousList = readFileSync(
  new URL("../test-fixtures/mercari-listing-anonymous.txt", import.meta.url),
  "utf8",
);

describe("Mercari pasted listing candidates", () => {
  it("extracts three anonymous items without pretending missing fields were provided", () => {
    const result = parseMercariListingPaste(anonymousList);
    expect(result.unparsedLines).toEqual([]);
    expect(result.candidates).toHaveLength(3);
    expect(result.candidates[0]).toEqual({
      sourceIndex: 0,
      title: "青いシャツ",
      priceYen: 2000,
      condition: "目立つ傷や汚れなし",
      listingStatus: "active",
      rawListingStatus: "出品中",
      productId: "m000000001",
      productUrl: null,
      description: null,
      photoUrls: [],
      warnings: [],
      canSave: true,
    });
    expect(result.candidates[1]).toMatchObject({
      sourceIndex: 1,
      title: "黒いパンツ",
      priceYen: 1800,
      productId: null,
      productUrl: null,
      listingStatus: "active",
      canSave: true,
    });
    expect(result.candidates[2]).toMatchObject({
      sourceIndex: 2,
      title: "白いジャケット",
      priceYen: 3500,
      condition: null,
      listingStatus: "transaction_completed",
      productId: "m000000002",
      canSave: true,
    });
  });

  it("keeps identical ID-less lines distinct, including when pasted again", () => {
    const text = "商品名: 同じ服\n価格: 0円\n\n商品名: 同じ服\n価格: 0円";
    const first = parseMercariListingPaste(text);
    const replay = parseMercariListingPaste(text);
    expect(
      first.candidates.map(({ sourceIndex, priceYen, productId }) => ({
        sourceIndex,
        priceYen,
        productId,
      })),
    ).toEqual([
      { sourceIndex: 0, priceYen: 0, productId: null },
      { sourceIndex: 1, priceYen: 0, productId: null },
    ]);
    expect(replay).toEqual(first);
  });

  it("shows unknown lines with original line numbers and contents", () => {
    const result = parseMercariListingPaste(
      "商品名: 架空の服\n特別な見出し\n価格: 2,000円\n\n 未対応です ",
    );
    expect(result.candidates).toHaveLength(1);
    expect(result.candidates[0]?.priceYen).toBe(2000);
    expect(result.unparsedLines).toEqual([
      { lineNumber: 2, text: "特別な見出し" },
      { lineNumber: 5, text: " 未対応です " },
    ]);
  });

  it("does not treat inherited object keys as supported labels", () => {
    const result = parseMercariListingPaste("__proto__: 値\nconstructor: 値");
    expect(result.candidates).toEqual([]);
    expect(result.unparsedLines).toEqual([
      { lineNumber: 1, text: "__proto__: 値" },
      { lineNumber: 2, text: "constructor: 値" },
    ]);
  });

  it.each(["販売されていない", "販売されていない（取引中）", "取引中", "出品停止", "公開停止"])(
    "does not treat %s as a completed sale",
    (status) => {
      expect(
        parseMercariListingPaste(`商品名: 架空品\n出品状況: ${status}`).candidates[0],
      ).toMatchObject({
        listingStatus: "unavailable",
        rawListingStatus: status,
        canSave: true,
      });
    },
  );

  it.each(["SOLD", "SOLD OUT", "売却済み", "不明な状況"])(
    "retains ambiguous status %s without asserting transaction completion",
    (status) => {
      const candidate = parseMercariListingPaste(`商品名: 架空品\n出品状況: ${status}`)
        .candidates[0];
      expect(candidate).toMatchObject({
        listingStatus: "unknown",
        rawListingStatus: status,
        canSave: true,
      });
      expect(candidate?.warnings).toHaveLength(1);
    },
  );

  it("recognizes a copied multi-line item and keeps item condition separate from status", () => {
    const result = parseMercariListingPaste(
      "紺の服\n￥2,000\n出品中\nhttps://jp.mercari.com/item/m123456789\n状態：目立つ汚れなし",
    );
    expect(result.candidates[0]).toMatchObject({
      title: "紺の服",
      priceYen: 2000,
      condition: "目立つ汚れなし",
      listingStatus: "active",
      productId: "m123456789",
      productUrl: "https://jp.mercari.com/item/m123456789",
    });
    expect(result.unparsedLines).toEqual([]);
  });

  it("handles a tab-separated table and reports nonempty unsupported columns", () => {
    const result = parseMercariListingPaste(
      "商品名\t価格\t出品状況\t商品ID\t未対応\n架空の服\t1,000円\t出品中\tm123456789\tその他\n別の服\t\t取引完了\t\t",
    );
    expect(result.candidates).toHaveLength(2);
    expect(result.candidates[0]).toMatchObject({
      title: "架空の服",
      priceYen: 1000,
      productId: "m123456789",
      listingStatus: "active",
    });
    expect(result.candidates[1]).toMatchObject({
      title: "別の服",
      priceYen: null,
      productId: null,
      listingStatus: "transaction_completed",
    });
    expect(result.unparsedLines.map((line) => line.lineNumber)).toEqual([1, 2]);
  });

  it("requires canonical IDs and URLs and refuses conflicting identities", () => {
    expect(isMercariProductId("m123456789")).toBe(true);
    expect(isMercariProductId("m123")).toBe(false);
    expect(mercariProductIdFromUrl("https://jp.mercari.com/item/m123456789")).toBe("m123456789");
    for (const value of [
      "http://jp.mercari.com/item/m123456789",
      "https://jp.mercari.com.evil.test/item/m123456789",
      "https://jp.mercari.com/item/m123456789?x=1",
      "https://jp.mercari.com/item/m123456789/",
      "https://name@jp.mercari.com/item/m123456789",
    ])
      expect(mercariProductIdFromUrl(value)).toBeNull();
    const conflict = parseMercariListingPaste(
      "商品名: 架空品\n商品ID: m123456789\n商品URL: https://jp.mercari.com/item/m987654321",
    ).candidates[0];
    expect(conflict?.canSave).toBe(false);
    expect(conflict?.warnings).toContain("商品IDと商品URLが一致しません。");
    expect(parseMercariListingPaste("商品名: 架空品\n商品ID: m123").candidates[0]?.canSave).toBe(
      false,
    );
  });

  it("does not confuse an absent price with zero, rejects invalid values, and respects the database limit", () => {
    const result = parseMercariListingPaste(
      "商品名: 価格なし\n\n商品名: 無料\n価格: ０円\n\n商品名: 上限\n価格: 2,147,483,647円\n\n商品名: 超過\n価格: 2,147,483,648円\n\n商品名: 不正\n価格: 1,20円",
    );
    expect(result.candidates.map((item) => item.priceYen)).toEqual([
      null,
      0,
      2147483647,
      null,
      null,
    ]);
    expect(result.candidates.map((item) => item.canSave)).toEqual([true, true, true, false, false]);
    expect(result.unparsedLines.map((line) => line.text)).toEqual([
      "価格: 2,147,483,648円",
      "価格: 1,20円",
    ]);
  });

  it("only exposes explicitly supplied description and photo URL strings", () => {
    const result = parseMercariListingPaste(
      "商品名: 架空品\n説明: 写真は参考\n写真URL: https://example.test/one.jpg?example=1\n写真URL: https://example.test/two.png",
    );
    expect(result.candidates[0]).toMatchObject({
      description: "写真は参考",
      photoUrls: ["https://example.test/one.jpg?example=1", "https://example.test/two.png"],
      canSave: true,
    });
    const bad = parseMercariListingPaste("商品名: 架空品\n写真URL: http://example.test/a.png");
    expect(bad.candidates[0]?.canSave).toBe(false);
    expect(bad.unparsedLines).toHaveLength(1);
  });

  it("blocks duplicate fields and rejects oversized or control-character content", () => {
    const duplicate = parseMercariListingPaste("商品名: 架空品\n価格: 500円\n価格: 600円");
    expect(duplicate.candidates[0]).toMatchObject({ priceYen: 500, canSave: false });
    expect(duplicate.unparsedLines).toHaveLength(1);
    expect(parseMercariListingPaste(`商品名: ${"あ".repeat(161)}`).candidates[0]?.canSave).toBe(
      false,
    );
    expect(parseMercariListingPaste("商品名: 偽物\u0000例").candidates[0]?.canSave).toBe(false);
    expect(() => parseMercariListingPaste("あ".repeat(mercariListingPasteMaxLength + 1))).toThrow(
      RangeError,
    );
    expect(() =>
      parseMercariListingPaste(
        Array(mercariListingPasteMaxCandidates + 1)
          .fill("商品名: 架空品")
          .join("\n\n"),
      ),
    ).toThrow(RangeError);
  });
});
