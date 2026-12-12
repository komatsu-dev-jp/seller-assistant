import { generate } from "./fixture.mjs";
import { product, validate } from "./production-assets/v1/model.mjs";
import { openStore, load } from "./production-assets/v1/store.mjs";

const button = document.querySelector("button");
const label = document.getElementById("status");
button.onclick = async () => {
  button.disabled = true;
  let db;
  try {
    if (location.hostname !== "127.0.0.1") throw new Error("このPCの試験用URLだけで使えます");
    db = await openStore();
    if ((await load(db)).head.rev !== null)
      throw new Error("使用中の領域です。別の空の環境で再試行してください");
    const items = (
      await generate((n, total) => {
        label.textContent = n + " / " + total;
      })
    ).map((i) => ({ ...product(), ...i, draft: false }));
    validate({ items, deleted: [] });
    await new Promise((resolve, reject) => {
      const tx = db.transaction(["meta", "A"], "readwrite");
      tx.onabort = () => reject(tx.error ?? new Error("保存中止"));
      tx.oncomplete = resolve;
      const dirty = {};
      for (const row of items) {
        tx.objectStore("A").add(row, row.id);
        dirty[row.id] = { token: crypto.randomUUID(), kind: "新規" };
      }
      // add (not put) aborts all writes if another page used the database meanwhile.
      tx.objectStore("meta").add(
        { active: "A", rev: crypto.randomUUID(), last: null, generation: null, deleted: [], dirty },
        "head",
      );
    });
    label.textContent = "100商品・500枚を保存しました";
  } catch (e) {
    label.textContent = e.message;
  } finally {
    db?.close();
  }
};
