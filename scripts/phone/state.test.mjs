import { test, expect, vi } from "vitest";
import { IDBFactory, IDBObjectStore } from "fake-indexeddb";
import { openStore, load, save, restore, capture, confirmBackup } from "../../phone/store.mjs";
import { product, apply, candidate, validate } from "../../phone/model.mjs";
import { parseMercariListingPaste } from "../../packages/domain/src/mercari-listing-import.ts";
import { pack, unpack } from "../../phone/archive.mjs";
const open = () => openStore(new IDBFactory());
const parse = (text) => parseMercariListingPaste(text).candidates[0];
const listing = "商品名：上着\n商品ID：m123456789\n価格：1,200円";
const issue = async (db) => {
  const s = capture(await load(db));
  const pw = crypto.randomUUID();
  const blob = await pack(s.snapshot, pw);
  const decoded = await unpack(blob, pw);
  return { ...s, blob, decoded };
};
test("manual paste preserves private fields, blank fields, price zero and photos", async () => {
  const row = {
    ...product(),
    productId: "m123456789",
    cost: "300",
    notes: "メモ",
    condition: "未使用",
    photos: [new Blob(["test"])],
  };
  const diff = await candidate(parse(listing), { items: [row], deleted: [] });
  expect(apply(diff, ["price"])).toEqual({ ...row, price: "1200" });
  expect(
    (await candidate({ ...parse(listing), priceYen: 0 }, { items: [row], deleted: [] })).values
      .price,
  ).toBe("0");
  await expect(
    candidate(parse(listing + "\n商品URL：https://jp.mercari.com/item/m987654321"), {
      items: [],
      deleted: [],
    }),
  ).rejects.toThrow();
});
test("repeated paste, deletion and stale changes never register a second row", async () => {
  for (const text of [listing, "商品名：上着\n価格：1,200円"]) {
    const db = await open(),
      empty = await load(db);
    const diff = await candidate(parse(text), empty);
    const row = apply(diff, diff.changes);
    await save(db, empty, row);
    const current = await load(db);
    expect((await candidate(parse(text), current)).changes).toEqual([]);
    await expect(save(db, empty, product())).rejects.toThrow();
    await save(db, current, row, true);
    const next = await load(db);
    await expect(candidate(parse(text), next)).rejects.toThrow();
    expect(() => validate({ items: [row], deleted: next.deleted })).toThrow();
  }
});
test("only confirmed snapshot revisions advance, and restore cannot overwrite pending changes", async () => {
  const db = await open(),
    a = product(),
    b = product();
  const put = async (item, remove) => save(db, await load(db), item, remove);
  await put(a);
  await put(b);
  const before = await load(db),
    snap = capture(before),
    pw = crypto.randomUUID();
  const pending = pack(snap.snapshot, pw);
  await put({ ...a, notes: "1" });
  await put({ ...a, notes: "2" });
  await put(b, true);
  const blob = await pending,
    decoded = await unpack(blob, pw);
  expect((await load(db)).head.last).toBeNull();
  await expect(confirmBackup(db, { ...snap, blob }, blob.slice(1), decoded)).rejects.toThrow();
  expect((await load(db)).head.last).toBeNull();
  await confirmBackup(db, { ...snap, blob }, blob, decoded);
  const current = await load(db);
  expect(current.head.last.at).toBe(snap.snapshot.at);
  expect(
    Object.values(current.head.dirty)
      .map((d) => d.kind)
      .sort(),
  ).toEqual(["編集", "削除"].sort());
  await expect(restore(db, current, decoded, decoded.id, () => true)).rejects.toThrow();
  expect(await load(db)).toEqual(current);
});
test("cancel, quota failure and concurrent edit preserve the active bank", async () => {
  const db = await open(),
    row = product();
  await save(db, await load(db), row);
  const issued = await issue(db);
  await confirmBackup(db, issued, issued.blob, issued.decoded);
  const original = await load(db);
  const other = { ...issued.decoded, id: crypto.randomUUID(), items: [product()] };
  const run = (approve) => restore(db, original, other, original.head.last.id, approve);
  expect(await run(() => false)).toBe(false);
  expect(await load(db)).toEqual(original);
  const spy = vi.spyOn(IDBObjectStore.prototype, "add").mockImplementationOnce(() => {
    throw Object.assign(new Error("容量不足"), { name: "QuotaExceededError" });
  });
  try {
    await expect(run(() => true)).rejects.toThrow("容量不足");
  } finally {
    spy.mockRestore();
  }
  expect(await load(db)).toEqual(original);
  await expect(
    run(async () => {
      await save(db, original, { ...row, notes: "new" });
      return true;
    }),
  ).rejects.toThrow();
  expect((await load(db)).items[0].notes).toBe("new");
});
test("valid restore on empty device uses the verified candidate and preserves deletion markers", async () => {
  const db = await open(),
    row = product();
  await save(db, await load(db), row);
  await save(db, await load(db), row, true);
  const data = (await issue(db)).decoded,
    fresh = await open();
  expect(await restore(fresh, await load(fresh), data, null, () => true)).toBe(true);
  expect((await load(fresh)).deleted).toEqual(data.deleted);
});
test("reserve encoded manifest space before writes, including tombstones and photos", async () => {
  const items = Array.from({ length: 1000 }, (_, i) => ({
    ...product(),
    productId: "m" + String(10000000000000000000n + BigInt(i)),
    source: i.toString(16).padStart(64, "0"),
    price: "1234567890",
    cost: "1234567890",
    bought: "2026-12-12",
    name: "名".repeat(120),
    description: "商".repeat(3000),
    notes: "品".repeat(800),
    status: "説".repeat(100),
    condition: "明".repeat(100),
    photos: [new Blob(["a"], { type: "image/jpeg" }), new Blob(["b"], { type: "image/jpeg" })],
  }));
  const deleted = Array.from({ length: 20000 }, (_, i) => ({
    id: crypto.randomUUID(),
    productId: "m" + String(20000000000000000000n + BigInt(i)),
    source: (i + 1000).toString(16).padStart(64, "0"),
  }));
  expect(() => validate({ items, deleted: [] })).not.toThrow();
  expect(() => validate({ items, deleted })).toThrow(/16MB/);
  const db = await open(),
    state = await load(db);
  await expect(save(db, { ...state, items: items.slice(1), deleted }, items[0])).rejects.toThrow(
    /16MB/,
  );
  expect(await load(db)).toEqual(state);
}, 15000);
test("a later confirmed backup cannot be rolled back by an earlier pending confirmation", async () => {
  const db = await open();
  await save(db, await load(db), product());
  const a = await issue(db),
    b = await issue(db);
  await confirmBackup(db, b, b.blob, b.decoded);
  const current = await load(db);
  await expect(confirmBackup(db, a, a.blob, a.decoded)).rejects.toThrow();
  expect(await load(db)).toEqual(current);
});
