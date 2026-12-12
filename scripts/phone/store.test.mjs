import { test, expect } from "vitest";
import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import {
  openStore,
  load,
  save,
  populate,
  capture,
  confirmBackup,
  reset,
} from "../../prototypes/phone/store.mjs";
import { pack, unpack } from "../../prototypes/phone/archive.mjs";
const item = () => ({ id: crypto.randomUUID(), name: "架空", notes: "", photos: [] });
const open = () => openStore(new IDBFactory());
async function issue(db) {
  const captured = capture(await load(db));
  return { ...captured, blob: await pack(captured.snapshot) };
}
async function write(db, product, kind) {
  await save(db, (await load(db)).head.rev, product, kind);
}
test("creating, cancelling or selecting a corrupt ZIP never acknowledges changes", async () => {
  const db = await open();
  const a = item();
  await write(db, a, "新規");
  const first = await issue(db);
  expect((await load(db)).head.last).toBeNull();
  await confirmBackup(db, first, first.blob);
  await write(db, { ...a, name: "変更" }, "編集");
  const before = await load(db);
  const second = await issue(db);
  expect(await load(db)).toEqual(before);
  await expect(confirmBackup(db, second, first.blob)).rejects.toThrow();
  await expect(confirmBackup(db, second, new Blob(["x", second.blob.slice(1)]))).rejects.toThrow();
  expect(await load(db)).toEqual(before);
  await expect(reset(db, before.head.rev, first.snapshot.id)).rejects.toThrow();
  expect(await load(db)).toEqual(before);
});
test("writes during export remain dirty, including deletion, repeated edits and new items", async () => {
  const db = await open();
  const a = item(),
    b = item(),
    c = item(),
    d = item();
  await populate(db, null, [a, b, c]);
  const captured = capture(await load(db));
  const pending = pack(captured.snapshot);
  await write(db, { ...a, notes: "changed" }, "編集");
  await write(db, { ...a, notes: "changed twice" }, "編集");
  await write(db, b, "削除");
  await write(db, d, "新規");
  const blob = await pending;
  await confirmBackup(db, { ...captured, blob }, blob);
  const { head } = await load(db);
  expect(head.last.at).toBe(captured.snapshot.at);
  expect(Object.keys(head.dirty)).toHaveLength(3);
  expect(head.dirty[a.id].kind).toBe("編集");
  expect(head.dirty[b.id].kind).toBe("削除");
  expect(head.dirty[d.id].kind).toBe("新規");
  await write(db, a, "削除");
  expect((await load(db)).head.dirty[a.id].kind).toBe("削除");
  const latest = await issue(db);
  await confirmBackup(db, latest, latest.blob);
  expect((await load(db)).head.dirty).toEqual({});
  await expect(confirmBackup(db, { ...captured, blob }, blob)).rejects.toThrow();
  const now = await load(db);
  await reset(db, now.head.rev, latest.snapshot.id);
  expect((await load(db)).items).toEqual([]);
  await expect(confirmBackup(db, { ...captured, blob }, blob)).rejects.toThrow();
  const { id, at, items } = await unpack(latest.blob);
  await populate(db, (await load(db)).head.rev, items, { id, at });
  const restored = await load(db);
  expect(restored.items).toEqual(now.items);
  expect(restored.head.last).toEqual({ id, at });
  expect(restored.head.dirty).toEqual({});
});
test("stale writes, accidental resets and restore over live data are rejected atomically", async () => {
  const db = await open(),
    a = item();
  await expect(populate(db, null, [a, a])).rejects.toThrow();
  expect((await load(db)).items).toEqual([]);
  await write(db, a, "新規");
  const before = await load(db);
  await expect(save(db, null, a, "削除")).rejects.toThrow();
  await expect(reset(db, before.head.rev, null)).rejects.toThrow();
  await expect(populate(db, before.head.rev, [item()])).rejects.toThrow();
  expect(await load(db)).toEqual(before);
});
test("a photo-only change and a delete after the last backup each count once", async () => {
  const db = await open(),
    a = item(),
    b = item();
  await populate(db, null, [a, b]);
  const first = await issue(db);
  await confirmBackup(db, first, first.blob);
  await write(db, { ...a, photos: [new Blob(["photo"])] }, "編集");
  await write(db, b, "削除");
  const { head } = await load(db);
  expect(head.dirty[a.id].kind).toBe("編集");
  expect(head.dirty[b.id].kind).toBe("削除");
  expect(head.last.id).toBe(first.snapshot.id);
});
