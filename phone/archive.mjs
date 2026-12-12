// Only accept the exact, uncompressed ZIP layout emitted here. No extraction
// to disk, user-supplied paths, decompression or whole-archive arrayBuffer().
// ZIP is the transport only. Every payload is authenticated and encrypted by
// Web Crypto (not ZipCrypto). The container reveals sizes/count, not item IDs.
const FORMAT = "seller-assistant-production-backup-v1";
const MAX_BYTES = 400_000_000;
const MAX_MANIFEST = 16_000_000;
const MAX_IMAGE = 5_000_000;
const MANIFEST = "index.bin";
const SALT_BYTES = 32;
const TAG_BYTES = 16;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const utf8 = new TextEncoder();

function check(ok, message = "バックアップの形式が違うか、ファイルが破損しています。") {
  if (!ok) throw new Error(message);
}

function sameBytes(actual, expected) {
  check(actual.length === expected.length && expected.every((value, i) => actual[i] === value));
}

function fields(object, names) {
  check(
    object &&
      Object.keys(object).length === names.length &&
      names.every((key) => Object.hasOwn(object, key)),
  );
}

function validate(snapshot) {
  fields(snapshot, ["id", "at", "items", "deleted"]);
  check(Array.isArray(snapshot.deleted));
  const { id, at, items } = snapshot;
  check(typeof id === "string" && UUID.test(id));
  check(
    typeof at === "string" && Number.isFinite(Date.parse(at)) && new Date(at).toISOString() === at,
  );
  check(Array.isArray(items) && items.length <= 1000, "商品は1,000件までです。");
  const ids = new Set();
  let count = 0;
  for (const item of items) {
    check(item && typeof item === "object" && !Array.isArray(item));
    check(typeof item.id === "string" && UUID.test(item.id) && !ids.has(item.id.toLowerCase()));
    ids.add(item.id.toLowerCase());
    check(typeof item.name === "string" && typeof item.notes === "string");
    check(Array.isArray(item.photos) && item.photos.length <= 10);
    count += item.photos.length;
  }
  check(count <= 2000, "写真は合計2,000枚までです。");
  return count;
}

const crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
  for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0);
  return value;
});

// Match the compact UTF-8 JSON emitted by pack(), including escape sequences,
// sequence numbers and the fixed-length SHA-256 text. No JPEG is read here.
export function checkManifestSize(items, deleted) {
  const empty = { format: FORMAT, id: "0".repeat(36), at: "0".repeat(24), items: [], deleted };
  let bytes = utf8.encode(JSON.stringify(empty)).length,
    ordinal = 0;
  const digest = "0".repeat(64);
  for (const [i, item] of items.entries()) {
    const photos = item.photos.map((photo) => ({
      path: ++ordinal + ".bin",
      size: photo.size,
      sha256: digest,
    }));
    bytes += utf8.encode(JSON.stringify({ ...item, photos })).length + (i ? 1 : 0);
    check(
      bytes <= MAX_MANIFEST,
      "全件バックアップの一覧が16MBを超えます。説明やメモを短くしてください。",
    );
  }
}

function crc32(data) {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) crc = crcTable[(crc ^ data[i]) & 255] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

// ZIP 2.0, method 0, DOS date 1980-01-01. The actual timestamp is in the manifest.
function zipIndex() {
  const directory = [];
  let offset = 0;
  let directorySize = 0;
  return {
    entry(path, size, crc) {
      const name = utf8.encode(path);
      const local = new Uint8Array(30 + name.length);
      const header = new DataView(local.buffer);
      header.setUint32(0, 0x04034b50, true);
      header.setUint16(4, 20, true);
      header.setUint16(12, 33, true);
      header.setUint32(14, crc, true);
      header.setUint32(18, size, true);
      header.setUint32(22, size, true);
      header.setUint16(26, name.length, true);
      local.set(name, 30);

      const central = new Uint8Array(46 + name.length);
      const record = new DataView(central.buffer);
      record.setUint32(0, 0x02014b50, true);
      record.setUint16(4, 20, true);
      central.set(local.subarray(4, 30), 6);
      record.setUint32(42, offset, true);
      central.set(name, 46);
      directory.push(central);
      directorySize += central.length;
      offset += local.length + size;
      check(offset + directorySize + 22 <= MAX_BYTES, "ZIPの上限は400MBです。");
      return local;
    },
    end() {
      const trailer = new DataView(new ArrayBuffer(22));
      trailer.setUint32(0, 0x06054b50, true);
      trailer.setUint16(8, directory.length, true);
      trailer.setUint16(10, directory.length, true);
      trailer.setUint32(12, directorySize, true);
      trailer.setUint32(16, offset, true);
      return new Blob([...directory, trailer]);
    },
  };
}

async function photoHash(data) {
  const hash = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(hash), (n) => n.toString(16).padStart(2, "0")).join("");
}

// Check dimensions before asking the browser to allocate a decoded bitmap.
function jpegSize(data) {
  check(data[0] === 255 && data[1] === 216 && data.at(-2) === 255 && data.at(-1) === 217);
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let dimensions;
  let position = 2;
  while (position + 4 <= data.length) {
    check(data[position++] === 255);
    const marker = data[position++];
    const length = view.getUint16(position);
    check(length >= 2 && position + length <= data.length);
    if (marker === 0xda) {
      check(dimensions && position + length < data.length - 2);
      return dimensions;
    }
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4) {
      check(!dimensions && [0xc0, 0xc1, 0xc2].includes(marker) && length >= 8);
      const height = view.getUint16(position + 3);
      const width = view.getUint16(position + 5);
      check(width && height && Math.max(width, height) <= 1600);
      dimensions = { width, height };
    }
    position += length;
  }
  throw new Error("写真のデータが破損しています。");
}

async function keyFor(password, salt) {
  check(
    typeof password === "string" &&
      password.trim() &&
      password.length >= 12 &&
      password.length <= 256,
    "パスワードは12〜256文字で入力してください。",
  );
  const bytes = utf8.encode(password);
  try {
    const material = await crypto.subtle.importKey("raw", bytes, "PBKDF2", false, ["deriveKey"]);
    return await crypto.subtle.deriveKey(
      { name: "PBKDF2", salt, hash: "SHA-256", iterations: 600_000 },
      material,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"],
    );
  } finally {
    bytes.fill(0);
  }
}

// New salt and key for every archive. Nonces never repeat within a key:
// zero for the index, then the strictly increasing ordinal of each photo.
function parameters(ordinal, path) {
  const iv = new Uint8Array(12);
  new DataView(iv.buffer).setUint32(8, ordinal);
  return { name: "AES-GCM", iv, additionalData: utf8.encode(FORMAT + "/" + path), tagLength: 128 };
}

async function decrypt(key, ordinal, path, ciphertext) {
  try {
    return new Uint8Array(await crypto.subtle.decrypt(parameters(ordinal, path), key, ciphertext));
  } catch {
    throw new Error("パスワードが違うか、バックアップが破損しています。");
  }
}

export async function pack(snapshot, password, progress = () => {}) {
  const total = validate(snapshot);
  const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
  const key = await keyFor(password, salt);
  const items = [];
  const entries = [];
  let used = 0;
  for (const item of snapshot.items) {
    const photos = [];
    for (const photo of item.photos) {
      check(photo instanceof Blob && photo.type === "image/jpeg" && photo.size <= MAX_IMAGE);
      used += photo.size;
      check(used <= MAX_BYTES, "ZIPの上限は400MBです。");
      const bytes = new Uint8Array(await photo.arrayBuffer());
      jpegSize(bytes);
      const ordinal = entries.length + 1;
      check(ordinal <= total);
      const path = ordinal + ".bin";
      photos.push({ path, size: bytes.length, sha256: await photoHash(bytes) });
      const sealed = new Uint8Array(
        await crypto.subtle.encrypt(parameters(ordinal, path), key, bytes),
      );
      entries.push({ path, photo: new Blob([sealed]), crc: crc32(sealed) });
      progress(entries.length, total);
    }
    items.push({ ...item, photos });
  }
  check(total === entries.length);
  const json = utf8.encode(JSON.stringify({ format: FORMAT, ...snapshot, items }));
  check(json.length <= MAX_MANIFEST, "商品情報が16MBを超えています。");
  const manifest = new Uint8Array(SALT_BYTES + json.length + TAG_BYTES);
  manifest.set(salt);
  manifest.set(
    new Uint8Array(await crypto.subtle.encrypt(parameters(0, MANIFEST), key, json)),
    SALT_BYTES,
  );
  const index = zipIndex();
  const parts = [index.entry(MANIFEST, manifest.length, crc32(manifest)), manifest];
  for (const { path, photo, crc } of entries) parts.push(index.entry(path, photo.size, crc), photo);
  return new Blob([...parts, index.end()], { type: "application/zip" });
}

export async function unpack(blob, password, progress = () => {}) {
  check(blob instanceof Blob && blob.size >= 22 && blob.size <= MAX_BYTES);
  const index = zipIndex();
  let offset = 0;
  async function read(size) {
    check(offset + size <= blob.size);
    const bytes = await blob.slice(offset, offset + size).arrayBuffer();
    offset += size;
    return new Uint8Array(bytes);
  }
  const header = await read(30 + MANIFEST.length);
  const size = new DataView(header.buffer).getUint32(18, true);
  check(size > SALT_BYTES + TAG_BYTES && size <= MAX_MANIFEST + SALT_BYTES + TAG_BYTES);
  const envelope = await read(size);
  sameBytes(header, index.entry(MANIFEST, size, crc32(envelope)));
  const key = await keyFor(password, envelope.subarray(0, SALT_BYTES));
  const manifest = await decrypt(key, 0, MANIFEST, envelope.subarray(SALT_BYTES));
  const raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(manifest));
  sameBytes(manifest, utf8.encode(JSON.stringify(raw)));
  const { format, ...snapshot } = raw;
  check(format === FORMAT);
  const total = validate(snapshot);
  let done = 0;
  for (const item of snapshot.items) {
    const photos = [];
    for (const spec of item.photos) {
      fields(spec, ["path", "size", "sha256"]);
      const path = done + 1 + ".bin";
      check(
        spec.path === path &&
          Number.isInteger(spec.size) &&
          spec.size > 0 &&
          spec.size <= MAX_IMAGE,
      );
      const headerSize = 30 + path.length;
      const entry = await read(headerSize + spec.size + TAG_BYTES);
      const sealed = entry.subarray(headerSize);
      sameBytes(entry.subarray(0, headerSize), index.entry(path, sealed.length, crc32(sealed)));
      const data = await decrypt(key, done + 1, path, sealed);
      check(spec.sha256 === (await photoHash(data)));
      const { width, height } = jpegSize(data);
      const photo = new Blob([data], { type: "image/jpeg" });
      if (typeof createImageBitmap === "function") {
        const bitmap = await createImageBitmap(photo);
        try {
          check(bitmap.width === width && bitmap.height === height);
        } finally {
          bitmap.close();
        }
      }
      photos.push(photo);
      progress(++done, total);
    }
    item.photos = photos;
  }
  const tail = index.end();
  check(offset + tail.size === blob.size);
  sameBytes(await read(tail.size), new Uint8Array(await tail.arrayBuffer()));
  return snapshot;
}
