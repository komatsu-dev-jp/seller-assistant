import { checkManifestSize } from "./archive.mjs";
export const fields = {
  name: "商品名",
  price: "出品価格（円）",
  condition: "商品状態",
  status: "出品・取引状況",
  description: "説明",
};
export function product() {
  return {
    id: crypto.randomUUID(),
    draft: true,
    productId: "",
    source: "",
    name: "",
    price: "",
    condition: "",
    status: "",
    description: "",
    cost: "",
    bought: "",
    notes: "",
    photos: [],
    created: new Date().toISOString(),
    updated: new Date().toISOString(),
  };
}
export function requireValid(ok, message = "商品データが不正です") {
  if (!ok) throw new Error(message);
}
const uuid = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const text = (v, n) => typeof v === "string" && v.length <= n;
function identity(row) {
  requireValid(typeof row.id === "string" && uuid.test(row.id));
  requireValid(
    row.productId === "" || (text(row.productId, 21) && /^m\d{9,20}$/.test(row.productId)),
    "メルカリ商品IDを確認してください",
  );
  requireValid(row.source === "" || (text(row.source, 64) && /^[a-f0-9]{64}$/.test(row.source)));
}
export function validate({ items, deleted }) {
  requireValid(
    Array.isArray(items) &&
      Array.isArray(deleted) &&
      items.length <= 1000 &&
      deleted.length <= 20000,
    "商品または削除記録の上限を確認してください",
  );
  const seen = new Set();
  let count = 0,
    bytes = 0;
  const schema = Object.keys(product()).sort().join(",");
  for (const row of [...items, ...deleted]) {
    identity(row);
    for (const key of [row.id, row.productId, row.source].filter(Boolean)) {
      requireValid(!seen.has(key), "登録済みまたは削除済みの商品と重複しています");
      seen.add(key);
    }
  }
  for (const row of deleted)
    requireValid(Object.keys(row).sort().join(",") === "id,productId,source");
  for (const row of items) {
    requireValid(Object.keys(row).sort().join(",") === schema);
    requireValid(
      typeof row.draft === "boolean" && text(row.name, 120) && (row.draft || row.name.trim()),
      "商品名を入力するか下書きにしてください",
    );
    requireValid(
      text(row.condition, 100) &&
        text(row.status, 100) &&
        text(row.description, 3000) &&
        text(row.notes, 800),
      "入力が長すぎます",
    );
    for (const v of [row.price, row.cost])
      requireValid(text(v, 10) && /^\d*$/.test(v), "金額は半角数字10桁以内です");
    requireValid(
      row.bought === "" ||
        (text(row.bought, 10) &&
          /^\d{4}-\d\d-\d\d$/.test(row.bought) &&
          new Date(row.bought).toISOString().startsWith(row.bought)),
    );
    for (const v of [row.created, row.updated])
      requireValid(text(v, 24) && new Date(v).toISOString() === v);
    requireValid(Array.isArray(row.photos) && row.photos.length <= 10);
    for (const photo of row.photos) {
      requireValid(
        photo instanceof Blob && photo.type === "image/jpeg" && photo.size > 0 && photo.size <= 5e6,
      );
      count++;
      bytes += photo.size;
    }
  }
  checkManifestSize(items, deleted);
  requireValid(bytes <= 375e6 && count <= 2000, "写真の上限は合計375MB・2,000枚です");
}
export function stats(items) {
  const photos = items.flatMap((i) => i.photos),
    bytes = photos.reduce((s, p) => s + p.size, 0),
    drafts = items.filter((i) => i.draft).length;
  return {
    bytes,
    label: items.length - drafts + "商品 ・ 下書き" + drafts + "件 ・ " + photos.length + "枚",
    average: photos.length ? bytes / photos.length : 0,
  };
}
export async function candidate(c, state) {
  requireValid(c.canSave, "矛盾や不正な項目を直してください");
  const values = {
    name: c.title ?? "",
    price: c.priceYen?.toString() ?? "",
    condition: c.condition ?? "",
    status: c.rawListingStatus ?? "",
    description: c.description ?? "",
  };
  const productId = c.productId ?? "";
  const source = productId
    ? ""
    : Array.from(
        new Uint8Array(
          await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(values))),
        ),
        (v) => v.toString(16).padStart(2, "0"),
      ).join("");
  requireValid(productId || Object.values(values).some(Boolean), "保存できる情報がありません");
  const match = (i) => (productId ? i.productId === productId : i.source === source);
  requireValid(!state.deleted.some(match), "削除した商品です。自動復活を防ぐため取り込めません");
  const existing = state.items.find(match);
  const changes = Object.keys(fields).filter(
    (k) => values[k] !== "" && existing?.[k] !== values[k],
  );
  return { values, productId, source, existing, changes };
}
export function apply(diff, selected) {
  const { existing, productId, source, values, changes } = diff;
  const row = existing ? { ...existing } : { ...product(), productId, source };
  for (const key of changes) if (selected.includes(key)) row[key] = values[key];
  requireValid(
    changes.some((k) => selected.includes(k)) || (!existing && productId),
    "反映する項目を選んでください",
  );
  return row;
}
