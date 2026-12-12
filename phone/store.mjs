import { validate, requireValid } from "./model.mjs";
export function openStore(factory = indexedDB) {
  return new Promise((resolve, reject) => {
    const req = factory.open("seller-assistant-production-v1", 1);
    req.onupgradeneeded = () => {
      for (const name of ["meta", "A", "B"]) req.result.createObjectStore(name);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
// Serialize revision check, data and change counters in one transaction.
function tx(db, write, fn) {
  return new Promise((resolve, reject) => {
    const t = db.transaction(["meta", "A", "B"], write ? "readwrite" : "readonly");
    const meta = t.objectStore("meta"),
      read = meta.get("head");
    let result, error;
    t.oncomplete = () => resolve(result);
    t.onabort = () => reject(error || t.error || new Error("保存中止"));
    read.onsuccess = () => {
      try {
        const h = read.result ?? {
          active: "A",
          rev: null,
          generation: null,
          last: null,
          dirty: {},
          deleted: [],
        };
        result = fn(h, t.objectStore(h.active), t.objectStore(h.active === "A" ? "B" : "A"));
        if (write) meta.put(h, "head");
      } catch (e) {
        error = e;
        t.abort();
      }
    };
  });
}
function check(h, rev) {
  requireValid(h.rev === rev, "別画面で更新されています。再読み込みして再確認してください");
}
export async function load(db) {
  const { head, rows } = await tx(db, false, (head, s) => ({ head, rows: s.getAll() }));
  return { head, items: rows.result, deleted: head.deleted };
}
export async function save(db, state, item, remove = false) {
  const prev = state.items.find((i) => i.id === item.id);
  requireValid(!remove || prev, "商品が見つかりません");
  const items = state.items.filter((i) => i.id !== item.id);
  const deleted = [...state.deleted];
  if (remove) deleted.push({ id: prev.id, productId: prev.productId, source: prev.source });
  else {
    requireValid(
      !prev ||
        ((!prev.productId || prev.productId === item.productId) && prev.source === item.source),
      "登録済みIDは変更できません",
    );
    items.push({ ...item, updated: new Date().toISOString() });
  }
  validate({ items, deleted });
  return tx(db, true, (h, s) => {
    check(h, state.head.rev);
    if (remove) s.delete(item.id);
    else s.put(items.at(-1), item.id);
    const kind = remove ? "削除" : !prev || h.dirty[item.id]?.kind === "新規" ? "新規" : "編集";
    h.dirty[item.id] = { token: crypto.randomUUID(), kind };
    h.deleted = deleted;
    h.rev = crypto.randomUUID();
  });
}
export function capture({ head, items, deleted }) {
  validate({ items, deleted });
  return {
    head,
    snapshot: { id: crypto.randomUUID(), at: new Date().toISOString(), items, deleted },
  };
}
async function same(a, b) {
  requireValid(a.size === b.size, "ファイル容量が一致しません");
  const step = 1024 * 1024;
  for (let i = 0; i < a.size; i += step) {
    const [x, y] = await Promise.all(
      [a, b].map(async (f) => new Uint8Array(await f.slice(i, i + step).arrayBuffer())),
    );
    requireValid(
      x.length === y.length && x.every((v, j) => v === y[j]),
      "ファイル内容が一致しません",
    );
  }
}
export async function verifySnapshot(expected, actual) {
  validate(actual);
  const clean = (s) =>
    JSON.stringify({
      deleted: s.deleted,
      items: s.items
        .map((i) => ({ ...i, photos: i.photos.length }))
        .sort((a, b) => a.id.localeCompare(b.id)),
    });
  requireValid(clean(expected) === clean(actual), "復元データの照合に失敗しました");
  const index = new Map(actual.items.map((i) => [i.id, i]));
  for (const i of expected.items) {
    const row = index.get(i.id);
    for (const [j, p] of i.photos.entries()) await same(p, row.photos[j]);
  }
}
export async function confirmBackup(db, issued, file, decoded) {
  await same(issued.blob, file);
  requireValid(decoded.id === issued.snapshot.id && decoded.at === issued.snapshot.at);
  await verifySnapshot(issued.snapshot, decoded);
  const included = new Set(issued.snapshot.items.map((i) => i.id));
  return tx(db, true, (h) => {
    requireValid(
      h.generation === issued.head.generation && h.last?.id === issued.head.last?.id,
      "別のバックアップまたは復元を検出しました",
    );
    for (const [id, entry] of Object.entries(h.dirty)) {
      if (entry.token === issued.head.dirty[id]?.token) delete h.dirty[id];
      else if (entry.kind === "新規" && included.has(id)) entry.kind = "編集";
    }
    h.last = { id: decoded.id, at: decoded.at };
    h.rev = crypto.randomUUID();
  });
}
// Keep the live bank readable until the other bank has survived a full reread.
// A second tab can invalidate a staging token but cannot activate stale data.
export async function restore(db, state, snapshot, verifiedId, approve) {
  validate(snapshot);
  const token = crypto.randomUUID();
  await tx(db, true, (h, s, spare) => {
    check(h, state.head.rev);
    requireValid(
      !Object.keys(h.dirty).length && (!h.last || verifiedId === h.last.id),
      "現在の全件ZIPを保存して照合してください",
    );
    spare.clear();
    for (const item of snapshot.items) spare.add(item, item.id);
    h.stage = { token, deleted: snapshot.deleted };
  });
  try {
    const pending = await tx(db, false, (h, s, spare) => {
      requireValid(h.stage?.token === token, "復元が競合しました");
      return { rows: spare.getAll(), deleted: h.stage.deleted };
    });

    await verifySnapshot(snapshot, { items: pending.rows.result, deleted: pending.deleted });
    if (!(await approve())) return false;
    await tx(db, true, (h) => {
      check(h, state.head.rev);
      requireValid(h.stage?.token === token, "復元が競合しました");
      h.active = h.active === "A" ? "B" : "A";
      h.deleted = h.stage.deleted;
      delete h.stage;
      h.last = { id: snapshot.id, at: snapshot.at };
      h.rev = h.generation = crypto.randomUUID();
    });
    return true;
  } finally {
    await tx(db, true, (h, s, spare) => {
      if (h.stage?.token === token) {
        spare.clear();
        delete h.stage;
      }
    }).catch(() => {});
  }
}
