import { test } from "vitest";
import assert from "node:assert/strict";
import { crc32 } from "node:zlib";
import { Buffer } from "node:buffer";
import { pack, unpack } from "../../phone/archive.mjs";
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
    deleted: [{ id: crypto.randomUUID(), productId: "m12345678900", source: "架空の削除記録" }],
    items: Array.from({ length: count }, (_, i) => ({
      id: crypto.randomUUID(),
      name: `架空品 ${i + 1}`,
      notes: "試験用 👕",
      photos: Array.from({ length: perItem }, (_, j) => photo(i * perItem + j + 1)),
    })),
  };
}

const password = "example-test-password";

test("authenticated full ZIP round trip of 100 products and 500 distinct JPEGs", async () => {
  const input = sample(100, 5);
  input.items[0].name = "";
  input.items[0].draft = true;
  const progress = [];
  const tick = (i, total) => progress.push([i, total]);
  const zip = await pack(input, password, tick);
  assert.equal(zip.type, "application/zip");
  assert.deepEqual(progress.at(-1), [500, 500]);
  const bytes = Buffer.from(await zip.arrayBuffer());
  for (const text of [
    input.id,
    input.items[0].id,
    input.deleted[0].productId,
    "架空品",
    "試験用",
    password,
  ])
    assert.equal(bytes.includes(text), false);
  const result = await unpack(zip, password, tick);
  assert.deepEqual(result, input);
  assert.equal(progress.length, 1000);
  for (const [i, item] of result.items.entries()) {
    for (const [j, image] of item.photos.entries()) {
      assert.deepEqual(await image.arrayBuffer(), await input.items[i].photos[j].arrayBuffer());
    }
  }
}, 30000);

test("wrong passwords, truncation, appended data, header and directory changes fail", async () => {
  const data = sample();
  await assert.rejects(pack(data, ""), /パスワード/);
  const zip = await pack(data, password);
  await assert.rejects(unpack(zip, password + "x"), /パスワード/);
  await assert.rejects(unpack(zip.slice(0, -1), password));
  await assert.rejects(unpack(new Blob([zip, zip]), password));
  const bytes = Buffer.from(await zip.arrayBuffer());
  for (const offset of [0, 8, 18, 30, 60, bytes.length - 28]) {
    const bad = Buffer.from(bytes);
    bad[offset] ^= 1;
    await assert.rejects(unpack(new Blob([bad]), password));
  }
}, 20000);

test("swapped and foreign photos fail authentication even after updating ZIP checksums", async () => {
  const data = sample();
  const encode = async () => Buffer.from(await (await pack(data, password)).arrayBuffer());
  const original = await encode(),
    foreign = await encode();
  const slot = 30 + "index.bin".length + original.readUInt32LE(18);
  const pos = slot + 35;
  const length = original.readUInt32LE(slot + 18);
  const second = pos + length + 35;
  const central = original.lastIndexOf("1.bin") - 46;
  assert.notDeepEqual(original, foreign);
  for (const photo of [
    foreign.subarray(pos, pos + length),
    original.subarray(second, second + length),
  ]) {
    const bad = Buffer.from(original);
    photo.copy(bad, pos);
    bad.writeUInt32LE(crc32(photo), slot + 14);
    bad.writeUInt32LE(crc32(photo), central + 16);
    await assert.rejects(unpack(new Blob([bad]), password), /パスワード/);
  }
}, 20000);

test("invalid product identifiers, duplicate items, oversized lists and fake photos are refused", async () => {
  const data = sample();
  const item = data.items[0];
  for (const snapshot of [
    { ...data, id: "bad" },
    { ...data, items: [item, item] },
    sample(1, 11),
    sample(1001, 0),
    { ...data, items: [{ ...item, photos: [new Blob(["invalid"], { type: "image/jpeg" })] }] },
  ])
    await assert.rejects(pack(snapshot, password));
});
