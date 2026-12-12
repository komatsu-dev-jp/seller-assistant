import {
  openStore,
  load,
  save,
  capture,
  confirmBackup,
  populate,
  reset,
  verifyFile,
} from "./store.mjs";
import { generate, compress } from "./photos.mjs";
import { pack, unpack } from "./archive.mjs";

const $ = (id) => document.getElementById(id);
const node = (tag, text) => {
  const el = document.createElement(tag);
  el.textContent = text;
  return el;
};
const mb = (bytes) => (bytes / 1e6).toFixed(2) + " MB";
const kb = (bytes) => (bytes / 1000).toFixed(1) + " KB";
const date = (at) => new Date(at).toLocaleString("ja-JP");
let db, state, issued, verifiedId, editing, selection, mode;
const listUrls = [],
  editUrls = [];
function revoke(urls) {
  for (const url of urls) URL.revokeObjectURL(url);
  urls.length = 0;
}
function image(blob, urls) {
  const img = new Image();
  img.alt = "検証用写真";
  img.loading = "lazy";
  img.src = URL.createObjectURL(blob);
  urls.push(img.src);
  return img;
}
function report(text, error = false) {
  $("notice").textContent = text;
  $("notice").hidden = !text;
  $("notice").className = error ? "error" : "";
  if (text) window.scrollTo(0, 0);
}
function progress(done, total) {
  $("activity").textContent = total ? "写真を処理中　" + done + " / " + total : "処理中";
  if (total) document.querySelector("progress").value = done / total;
}
$("busy").oncancel = (e) => e.preventDefault();
async function run(label, task) {
  report("");
  $("activity").textContent = label;
  document.querySelector("progress").removeAttribute("value");
  $("busy").showModal();
  try {
    await task();
  } catch (err) {
    const reason = err.name === "QuotaExceededError" ? "空き容量が不足しています。" : err.message;
    if ($("editor").open) window.alert(reason);
    else report(reason, true);
  } finally {
    $("busy").close();
  }
}
function stats(items) {
  const photos = items.flatMap((i) => i.photos);
  const bytes = photos.reduce((sum, p) => sum + p.size, 0);
  return {
    count: photos.length,
    bytes,
    label: items.length + "商品 ・ " + photos.length + "枚 ・ " + mb(bytes),
  };
}
async function refresh() {
  state = await load(db);
  const { head, items } = state;
  const changes = Object.values(head.dirty);
  const fresh = !items.length && !head.last && !changes.length;
  $("empty").hidden = !!items.length;
  $("sample").hidden = !fresh;
  $("restore").disabled = $("generate").disabled = !fresh;
  $("reset").disabled = !verifiedId || verifiedId !== head.last?.id || changes.length > 0;
  $("count").textContent = changes.length;
  $("last").textContent = head.last ? date(head.last.at) : "未実施";
  $("breakdown").textContent = ["新規", "編集", "削除"]
    .map((kind) => kind + " " + changes.filter((c) => c.kind === kind).length)
    .join("　");
  const { label, bytes, count } = stats(items);
  $("stats").textContent = label;
  revoke(listUrls);
  $("list").replaceChildren();
  for (const item of [...items].sort((a, b) => a.name.localeCompare(b.name, "ja"))) {
    const row = node("button", "");
    row.className = "row";
    const thumb = item.photos.length ? image(item.photos[0], listUrls) : node("span", "");
    thumb.className = "thumb";
    const caption = node("span", item.name);
    caption.append(
      node("small", item.photos.length + "枚　" + (head.dirty[item.id]?.kind ?? "退避済み")),
    );
    row.append(thumb, caption, node("span", "›"));
    row.onclick = () => edit(item);
    $("list").append(row);
  }
  const estimate = await navigator.storage?.estimate?.().catch(() => null);
  const lines = {
    "商品 / 写真": items.length + "件 / " + count + "枚",
    写真の合計: mb(bytes),
    "1枚平均": count ? kb(bytes / count) : "—",
    端末使用量: estimate?.usage != null ? mb(estimate.usage) : "取得不可",
    直近の生成ZIP: issued ? mb(issued.blob.size) : "—",
  };
  $("numbers").replaceChildren(
    ...Object.entries(lines).flatMap(([k, v]) => [node("dt", k), node("dd", v)]),
  );
}
function show(page) {
  for (const button of document.querySelectorAll("[data-page]")) {
    const current = button.dataset.page === page;
    $(button.dataset.page).hidden = !current;
    if (current) button.setAttribute("aria-current", "page");
    else button.removeAttribute("aria-current");
  }
  report("");
  window.scrollTo(0, 0);
}
function thumbnails() {
  revoke(editUrls);
  $("photos").replaceChildren();
  $("photoCount").textContent = selection.length;
  selection.forEach((photo, index) => {
    const cell = node("div", "");
    const preview = node("button", "");
    const img = image(photo, editUrls);
    preview.append(img);
    preview.onclick = () => {
      const full = $("zoom").querySelector("img");
      $("pixels").textContent = "";
      full.onload = () => {
        $("pixels").textContent =
          full.naturalWidth + " × " + full.naturalHeight + " px ・ " + kb(photo.size);
      };
      full.src = img.src;
      $("zoom").showModal();
    };
    const remove = node("button", kb(photo.size) + "　外す");
    remove.onclick = () => {
      selection.splice(index, 1);
      thumbnails();
    };
    cell.append(preview, remove);
    $("photos").append(cell);
  });
}
function edit(item) {
  editing = item;
  selection = item ? [...item.photos] : [];
  $("name").value = item?.name ?? "";
  $("notes").value = item?.notes ?? "";
  $("compression").textContent = "";
  $("editTitle").textContent = item ? "商品を編集" : "商品登録";
  $("remove").hidden = !item;
  thumbnails();
  $("editor").showModal();
  $("editor").scrollTop = 0;
}
$("editor").onclose = () => {
  revoke(editUrls);
  selection = [];
  editing = null;
};
$("back").onclick = () => $("zoom").close();
$("close").onclick = () => $("editor").close();
$("add").onclick = () => edit();
for (const [button, input] of [
  ["camera", "shot"],
  ["choose", "files"],
]) {
  $(button).onclick = () => $(input).click();
  $(input).onchange = () =>
    run("写真を圧縮中", async () => {
      const files = Array.from($(input).files);
      $(input).value = "";
      if (files.length + selection.length > 10) throw new Error("写真は10枚までです");
      const next = [],
        sizes = [];
      for (const file of files) {
        const photo = await compress(file);
        next.push(photo);
        sizes.push(kb(file.size) + " → " + kb(photo.size));
      }
      selection.push(...next);
      $("compression").textContent = sizes.join(" ／ ");
      thumbnails();
    });
}
async function write(item, kind) {
  const projected = state.items.filter((i) => i.id !== item.id);
  if (kind !== "削除") {
    projected.push(item);
    const { bytes, count } = stats(projected);
    if (bytes > 390e6 || count > 2000 || projected.length > 1000)
      throw new Error("全件書き出しのための検証上限を超えます");
  }
  await save(db, state.head.rev, item, kind);
  $("editor").close();
  await refresh();
  report(kind === "削除" ? "削除しました" : "端末に保存しました");
}
$("save").onclick = () =>
  run("保存中", async () => {
    const name = $("name").value.trim();
    if (!name) throw new Error("架空の商品名を入力してください");
    await write(
      { id: editing?.id ?? crypto.randomUUID(), name, notes: $("notes").value, photos: selection },
      editing ? "編集" : "新規",
    );
  });
$("remove").onclick = () => {
  if (window.confirm("この架空商品と写真を削除しますか？"))
    void run("削除中", () => write(editing, "削除"));
};
$("generate").onclick = $("sample").onclick = () => {
  if (!window.confirm("端末内で100件・500枚を作ります。空き容量を確認しましたか？")) return;
  void run("写真の準備中", async () => {
    const items = await generate(progress);
    await populate(db, state.head.rev, items);
    await refresh();
    show("measure");
    report("合成写真を保存しました。" + stats(items).label);
  });
};
function forget() {
  if (issued) URL.revokeObjectURL($("download").href);
  issued = null;
  $("ready").hidden = true;
  $("compare").disabled = true;
}
$("pack").onclick = () =>
  run("全件を書き出し中", async () => {
    forget();
    const pending = capture(await load(db));
    const blob = await pack(pending.snapshot, progress);
    issued = { ...pending, blob };
    const file = new File([blob], "phone-test-" + pending.snapshot.id + ".zip", {
      type: blob.type,
    });
    $("download").href = URL.createObjectURL(blob);
    $("download").download = file.name;
    $("size").textContent = date(pending.snapshot.at) + " ／ " + mb(blob.size);
    $("share").hidden = !navigator.canShare?.({ files: [file] });
    $("share").onclick = async () => {
      try {
        await navigator.share({ files: [file] });
      } catch {
        report("保存を確認できません。ZIPを保存して照合してください。");
      }
    };
    $("ready").hidden = false;
    $("compare").disabled = false;
    await refresh();
    report("未照合です。ZIPを保存し、手順2で選び直してください。");
  });
for (const action of ["compare", "restore"]) {
  $(action).onclick = () => {
    mode = action;
    $("zip").value = "";
    $("zip").click();
  };
}
$("zip").onchange = () => {
  const file = $("zip").files[0];
  if (!file) return;
  void run("ZIPを照合中", async () => {
    if (mode === "compare") {
      await confirmBackup(db, issued, file);
      verifiedId = issued.snapshot.id;
      $("compare").disabled = true;
      await refresh();
      report("全バイト一致。作成後の変更は未退避に残ります。");
      return;
    }
    const { id, at, items } = await unpack(file, progress);
    if (!window.confirm(date(at) + " の " + stats(items).label + " を復元しますか？")) return;
    await populate(db, state.head.rev, items, { id, at });
    await refresh();
    const byId = new Map(state.items.map((i) => [i.id, i]));
    const reread = items.map((item) => byId.get(item.id));
    if (byId.size !== items.length)
      throw new Error("復元後の件数が違います。検証を中止してください。");
    await verifyFile(await pack({ id, at, items: reread }, progress), file);
    show("inventory");
    report("復元後の全件・写真を照合しました。" + stats(items).label);
  });
};
$("reset").onclick = () => {
  if (
    !window.confirm(
      "この試作版の全商品と写真、履歴を消去します。ファイルに保存したZIPは手元にありますか？",
    )
  )
    return;
  if (!window.confirm("検証用データだけを初期化します。実行しますか？")) return;
  void run("初期化中", async () => {
    await reset(db, state.head.rev, verifiedId);
    verifiedId = null;
    forget();
    await refresh();
    report("初期化完了。0件・0枚。保存したZIPから復元できます。");
  });
};
$("refresh").onclick = () => run("計測中", refresh);
$("goBackup").onclick = () => show("backup");
for (const button of document.querySelectorAll("[data-page]"))
  button.onclick = () => show(button.dataset.page);
async function offline() {
  try {
    await navigator.serviceWorker.register("./sw.js");
    await navigator.serviceWorker.ready;
    $("offline").textContent = "● オフライン準備完了";
    await navigator.storage?.persist?.();
  } catch {
    $("offline").textContent = "オフライン準備を確認してください";
  }
}
await run("保存領域を確認中", async () => {
  if (
    (location.pathname !== "/" && location.pathname !== "/index.html") ||
    location.hostname === "komatsu-dev-jp.github.io" ||
    !window.isSecureContext
  ) {
    document.querySelector("nav").hidden = true;
    for (const section of document.querySelectorAll("section")) section.hidden = true;
    throw new Error("検証専用の独立したHTTPSサイト直下で開いてください");
  }
  db = await openStore();
  await refresh();
  void offline();
});
