import { test } from "vitest";
import assert from "node:assert/strict";
import { crc32 } from "node:zlib";
import { Buffer } from "node:buffer";
import { pack, unpack } from "../../prototypes/phone/archive.mjs";
import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import {
  openStore,
  populate,
  capture,
  load,
  save,
  confirmBackup,
} from "../../prototypes/phone/store.mjs";

test("a committed edit while the second photo is still being packed remains outstanding", async () => {
  const db = await openStore(new IDBFactory());
  await populate(db, null, sample().items);
  const captured = capture(await load(db));
  const item = captured.snapshot.items[0];
  const second = item.photos[1];
  const readBytes = second.arrayBuffer.bind(second);
  const started = Promise.withResolvers();
  const resume = Promise.withResolvers();
  second.arrayBuffer = async () => {
    started.resolve();
    await resume.promise;
    return readBytes();
  };
  const packing = pack(captured.snapshot);
  await started.promise;
  const live = await load(db);
  await save(db, live.head.rev, { ...live.items[0], notes: "作成中に更新" }, "編集");
  resume.resolve();
  const blob = await packing;
  await confirmBackup(db, { ...captured, blob }, blob);
  const current = await load(db);
  assert.equal(current.head.last.at, captured.snapshot.at);
  assert.equal(current.head.dirty[item.id].kind, "編集");
  assert.equal(current.items[0].notes, "作成中に更新");
  assert.equal((await unpack(blob)).items[0].notes, item.notes);
});

// Synthetic 2×2 black JPEG. Vary its JFIF density to distinguish photo slots.
function photo(number) {
  const bytes = Buffer.from(
    "/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMUFRUVDA8XGBYUGBIUFRT/2wBDAQMEBAUEBQkFBQkUDQsNFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBT/wAARCAACAAIDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD8qqKKKAP/2Q==",
    "base64",
  );
  bytes.writeUInt16BE(number, 14);
  return new Blob([bytes], { type: "image/jpeg" });
}

function sample(count = 1, perItem = 2) {
  return {
    id: crypto.randomUUID(),
    at: "2026-12-12T00:30:00.000Z",
    items: Array.from({ length: count }, (_, i) => ({
      id: crypto.randomUUID(),
      name: `架空品 ${i + 1}`,
      notes: "試験用 👕",
      photos: Array.from({ length: perItem }, (_, j) => photo(i * perItem + j + 1)),
    })),
  };
}

test("ZIP round trip preserves all 100 products and 500 distinct photo slots", async () => {
  const input = sample(100, 5);
  const progress = [];
  const zip = await pack(input, (n, total) => progress.push([n, total]));
  assert.deepEqual(progress.at(-1), [500, 500]);
  assert.equal(zip.type, "application/zip");
  const restored = await unpack(zip, (n, total) => progress.push([n, total]));
  assert.equal(progress.length, 1000);
  assert.deepEqual(progress.at(-1), [500, 500]);
  assert.deepEqual(restored, input);
  for (const [i, item] of restored.items.entries()) {
    for (const [j, image] of item.photos.entries()) {
      assert.equal(image.type, "image/jpeg");
      assert.deepEqual(await image.arrayBuffer(), await input.items[i].photos[j].arrayBuffer());
    }
  }
});

test("empty inventory and products without photos are valid", async () => {
  for (const snapshot of [sample(0), sample(1, 0)]) {
    assert.deepEqual(await unpack(await pack(snapshot)), snapshot);
  }
});

test("rejects malformed snapshots, duplicate product IDs, oversized and fake images", async () => {
  const input = sample();
  const item = input.items[0];
  await assert.rejects(pack({ ...input, items: [item, item] }));
  await assert.rejects(pack({ ...input, at: "unknown" }));
  await assert.rejects(pack(sample(1, 11)));
  await assert.rejects(pack(sample(1001, 0)));
  for (const change of [
    { id: "../x" },
    { name: " " },
    { notes: "x".repeat(501) },
    { photos: [new Blob(["not a photo"], { type: "image/jpeg" })] },
    { photos: [new Blob([new Uint8Array(5_000_001)], { type: "image/jpeg" })] },
  ]) {
    await assert.rejects(pack({ ...input, items: [{ ...item, ...change }] }));
  }
});

test("rejects foreign files, truncation, modified headers, metadata, images and extra entries", async () => {
  const zip = await pack(sample());
  const bytes = Buffer.from(await zip.arrayBuffer());
  await assert.rejects(unpack(new Blob(["another app"])));
  await assert.rejects(unpack(zip.slice(0, -1)));
  await assert.rejects(unpack(new Blob([zip, zip])));
  for (const index of [
    0,
    8,
    18,
    30,
    48,
    bytes.indexOf("JFIF"),
    bytes.length - 35,
    bytes.length - 1,
  ]) {
    const changed = Buffer.from(bytes);
    changed[index] ^= 1;
    await assert.rejects(unpack(new Blob([changed])));
  }
});

test("rejects a different photo even when both ZIP CRC values are updated", async () => {
  const zip = await pack(sample(1, 1));
  const bytes = Buffer.from(await zip.arrayBuffer());
  const local = bytes.indexOf("PK\x03\x04", 4);
  const central = bytes.lastIndexOf("PK\x01\x02");
  const start = local + 30 + bytes.readUInt16LE(local + 26);
  const replacement = Buffer.from(await photo(42).arrayBuffer());
  replacement.copy(bytes, start);
  bytes.writeUInt32LE(crc32(replacement), local + 14);
  bytes.writeUInt32LE(crc32(replacement), central + 16);
  await assert.rejects(unpack(new Blob([bytes])));
});
