// Only this prototype's store is touched. The revision also protects against stale tabs.
const table = "phone";
export function openStore(factory = indexedDB) {
  return new Promise((resolve, reject) => {
    const req = factory.open("phone-trial-1210-v1", 1);
    req.onupgradeneeded = () => req.result.createObjectStore(table);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
function transaction(db, write, action) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(table, write ? "readwrite" : "readonly");
    const store = tx.objectStore(table);
    const read = store.get("head");
    let result, failure;
    tx.oncomplete = () => resolve(result);
    tx.onabort = () => reject(failure || tx.error || new Error("保存を中止しました"));
    read.onsuccess = () => {
      try {
        const head = read.result ?? { rev: null, generation: null, last: null, dirty: {} };
        result = action(head, store);
        if (write) {
          head.rev = crypto.randomUUID();
          store.put(head, "head");
        }
      } catch (err) {
        failure = err;
        tx.abort();
      }
    };
  });
}
export async function load(db) {
  const { head, rows } = await transaction(db, false, (head, store) => ({
    head,
    rows: store.getAll(IDBKeyRange.lowerBound("item:")),
  }));
  return { head, items: rows.result };
}
function change(db, rev, mutate) {
  return transaction(db, true, (head, store) => {
    if (head.rev !== rev)
      throw new Error("別の画面で保存内容が変わりました。再読み込みしてください。");
    mutate(head, store);
  });
}
export function save(db, rev, item, operation) {
  return change(db, rev, (head, store) => {
    const key = "item:" + item.id;
    if (operation === "削除") store.delete(key);
    else if (operation === "新規") store.add(item, key);
    else store.put(item, key);
    head.dirty[item.id] = {
      token: crypto.randomUUID(),
      kind: operation === "編集" && head.dirty[item.id]?.kind === "新規" ? "新規" : operation,
    };
  });
}
export function populate(db, rev, items, backup = null) {
  return change(db, rev, (head, store) => {
    if (head.rev !== null && (head.last || Object.keys(head.dirty).length))
      throw new Error("空の検証領域が必要です");
    head.last = backup;
    for (const item of items) {
      store.add(item, "item:" + item.id);
      if (!backup) head.dirty[item.id] = { token: crypto.randomUUID(), kind: "新規" };
    }
  });
}
export function capture({ head, items }) {
  const snapshot = { id: crypto.randomUUID(), at: new Date().toISOString(), items };
  return { snapshot, head };
}
// Compare the reread file with the exact issued bytes without allocating a second ZIP in RAM.
export async function verifyFile(original, file) {
  const step = 1024 * 1024;
  if (original.size === file.size && original.size > 0) {
    for (let i = 0; i < file.size; i += step) {
      const [a, b] = await Promise.all(
        [original, file].map(
          async (blob) => new Uint8Array(await blob.slice(i, i + step).arrayBuffer()),
        ),
      );
      if (a.length !== b.length || a.some((v, j) => v !== b[j]))
        throw new Error("書き出したファイルと内容が違います");
    }
    return;
  }
  throw new Error("書き出したファイルと容量が違います");
}
export async function confirmBackup(db, issued, file) {
  await verifyFile(issued.blob, file);
  const { snapshot, head: before } = issued;
  const included = new Set(snapshot.items.map((item) => item.id));
  return transaction(db, true, (head) => {
    if (head.generation !== before.generation || head.last?.id !== before.last?.id)
      throw new Error("初期化または別のバックアップを検出しました。作り直してください。");
    for (const [id, entry] of Object.entries(head.dirty)) {
      if (entry.token === before.dirty[id]?.token) delete head.dirty[id];
      else if (entry.kind === "新規" && included.has(id)) entry.kind = "編集";
    }
    head.last = { id: snapshot.id, at: snapshot.at };
  });
}
export function reset(db, rev, verifiedId) {
  return change(db, rev, (head, store) => {
    if (!verifiedId || head.last?.id !== verifiedId || Object.keys(head.dirty).length)
      throw new Error("最新のバックアップを照合してください");
    store.clear();
    head.generation = crypto.randomUUID();
    head.last = null;
  });
}
