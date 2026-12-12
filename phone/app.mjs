import { openStore, load, save, capture, confirmBackup, restore } from "./store.mjs";
import { product, stats, fields, candidate, apply, requireValid } from "./model.mjs";
import { parseMercariListingPaste } from "./parser.mjs";
import { compress } from "./photos.mjs";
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
  img.alt = "商品写真";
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
async function refresh() {
  state = await load(db);
  const { head, items } = state;
  const changes = Object.values(head.dirty);
  $("empty").hidden = !!items.length;
  $("restore").disabled = !!changes.length || (!!head.last && verifiedId !== head.last.id);
  $("count").textContent = changes.length;
  $("last").textContent = head.last ? date(head.last.at) : "未実施";
  $("breakdown").textContent = ["新規", "編集", "削除"]
    .map((kind) => kind + " " + changes.filter((c) => c.kind === kind).length)
    .join("　");
  const { label, bytes, average } = stats(items);
  $("stats").textContent = label;
  revoke(listUrls);
  $("list").replaceChildren();
  for (const item of [...items].sort((a, b) => a.name.localeCompare(b.name, "ja"))) {
    const row = node("button", "");
    row.className = "row";
    const thumb = item.photos.length ? image(item.photos[0], listUrls) : node("span", "");
    thumb.className = "thumb";
    row.dataset.search = [item.name, item.id, item.productId].join(" ").toLowerCase();
    const caption = node("span", (item.draft ? "下書き · " : "") + (item.name || "名称未設定"));
    caption.append(
      node(
        "small",
        (item.price ? Number(item.price).toLocaleString() + "円" : "価格未定") +
          "　" +
          item.status +
          "　" +
          item.id.slice(0, 8),
      ),
    );
    caption.append(
      node("small", item.photos.length + "枚　" + (head.dirty[item.id]?.kind ?? "退避済み")),
    );
    row.append(thumb, caption, node("span", "›"));
    row.onclick = () => edit(item);
    $("list").append(row);
  }
  filter();
  const estimate = await navigator.storage?.estimate?.().catch(() => null);
  const lines = {
    "商品 / 写真": items.length + "件 / " + items.reduce((n, i) => n + i.photos.length, 0) + "枚",
    写真の合計: mb(bytes),
    "1枚平均": average ? kb(average) : "—",
    端末使用量: estimate?.usage != null ? mb(estimate.usage) : "取得不可",
    直近の生成ZIP: issued ? mb(issued.blob.size) : "—",
  };
  $("numbers").replaceChildren(
    ...Object.entries(lines).flatMap(([k, v]) => [node("dt", k), node("dd", v)]),
  );
}
function filter() {
  for (const row of $("list").children)
    row.hidden = !row.dataset.search.includes($("search").value.trim().toLowerCase());
}
$("search").oninput = filter;
function show(page) {
  if (page !== "paste") clearPaste();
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
    const left = node("button", "前に移動");
    left.disabled = !index;
    left.onclick = () => {
      [selection[index - 1], selection[index]] = [selection[index], selection[index - 1]];
      thumbnails();
    };
    cell.append(preview, left, remove);
    $("photos").append(cell);
  });
}
const keys = [...Object.keys(fields), "notes", "productId", "bought", "cost"];
function edit(item) {
  for (const k of keys) $(k).value = item?.[k] ?? "";
  $("code").textContent = item ? "管理番号 " + item.id.slice(0, 8) : "新規";
  $("productId").readOnly = !!item?.productId;
  $("url").textContent = item?.productId ? "https://jp.mercari.com/item/" + item.productId : "";
  $("draft").checked = item?.draft ?? false;
  editing = item;
  selection = item ? [...item.photos] : [];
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
async function write(item, remove = false) {
  await save(db, state, item, remove);
  $("editor").close();
  $("search").value = "";
  await refresh();
  report(remove ? "削除しました" : "端末に保存しました");
}
$("save").onclick = () =>
  run("保存中", async () => {
    const row = { ...(editing ?? product()), draft: $("draft").checked, photos: selection };
    for (const key of keys) row[key] = $(key).value.trim();
    await write(row);
  });
$("remove").onclick = () => {
  if (window.confirm((editing.name || "下書き") + " と写真を削除しますか？"))
    void run("削除中", () => write(editing, true));
};
function clearPaste() {
  $("raw").value = "";
  $("warnings").textContent = "";
  $("diffs").replaceChildren();
}
$("clear").onclick = clearPaste;
$("raw").oninput = () => {
  $("diffs").replaceChildren();
  $("warnings").textContent = "";
};
async function analyze() {
  const text = $("raw").value;
  const compared = state;
  $("diffs").replaceChildren();
  requireValid(
    !/(住所|氏名|郵便番号|電話番号|購入者|メールアドレス|パスワード|認証情報|アクセストークン|連絡先|[\w.]+@[\w.-]+\.[a-z]+|0\d{1,4}-\d{1,4}-\d{3,4})/i.test(
      text,
    ),
    "個人情報・認証情報を除いて貼り直してください",
  );
  const { candidates, unparsedLines } = parseMercariListingPaste(text);
  $("warnings").textContent =
    candidates.length +
    "件の候補 ／ 未解析 " +
    unparsedLines.length +
    "行（反映しません） " +
    unparsedLines.map((l) => l.lineNumber + "行目 " + l.text).join(" ・ ");
  const ids = new Map();
  for (const c of candidates)
    if (c.productId) ids.set(c.productId, (ids.get(c.productId) || 0) + 1);
  for (const c of candidates) {
    const box = node("article", "");
    $("diffs").append(box);
    box.append(node("h2", c.title || c.productId || "名称未設定"), node("p", c.warnings.join(" ")));
    try {
      requireValid(
        !c.productId || ids.get(c.productId) === 1,
        "同じ商品IDが複数あります。1件に絞ってください",
      );
      const diff = await candidate(c, state);
      const { existing, values, changes, productId } = diff;
      box.append(
        node(
          "p",
          (productId || "IDなし・重複未判定") +
            " ／ " +
            (existing ? "登録済み " + (existing.name || existing.id.slice(0, 8)) : "新しい下書き"),
        ),
      );
      if (!existing && values.name) {
        const similar = state.items.filter((row) => row.name.trim() === values.name.trim());
        if (similar.length)
          box.append(
            node(
              "p",
              "同名の商品があります。自動統合しません。管理番号 " +
                similar.map((row) => row.id.slice(0, 8)).join("、"),
            ),
          );
      }
      if (c.photoUrls.length)
        box.append(node("p", "写真URL " + c.photoUrls.length + "件。画像は取得しません"));
      if (existing && !changes.length) {
        box.append(node("p", "変更なし・再登録しません"));
        continue;
      }
      const checks = [];
      for (const key of changes) {
        const label = node(
          "label",
          fields[key] + "　" + (existing?.[key] || "未記録") + " → " + values[key],
        );
        label.className = "check";
        const input = node("input", "");
        input.type = "checkbox";
        input.checked = !existing;
        label.prepend(input);
        box.append(label);
        checks.push([key, input]);
      }
      const button = node("button", existing ? "選択項目だけ反映" : "下書き保存");
      button.onclick = () =>
        run("確認中", async () => {
          const row = apply(
            diff,
            checks.filter(([, input]) => input.checked).map(([k]) => k),
          );
          if (
            !window.confirm(
              existing
                ? "選んだ項目だけを端末に反映しますか？"
                : "重複がないことを確認して下書きに保存しますか？",
            )
          )
            return;
          await save(db, compared, row);
          await refresh();
          await analyze();
          report("端末に保存しました。メルカリ側の変更はありません");
        });
      box.append(button);
    } catch (e) {
      box.append(node("p", e.message));
    }
  }
}
$("analyze").onclick = () => run("解析中", analyze);
// The long-lived share callback receives only the encrypted file.
function shareZip(zip) {
  return async () => {
    try {
      await navigator.share({ files: [zip] });
    } catch {
      report("共有を完了できませんでした。ZIPを保存して照合してください");
    }
  };
}
let selected;
function ask(action) {
  mode = action;
  $("repeat").hidden = mode !== "pack";
  $("purpose").textContent = {
    pack: "暗号化ZIPの作成",
    compare: "保存したZIPの照合",
    restore: "復元前の確認",
  }[mode];
  $("password").showModal();
}
function clearSecret() {
  $("secret").value = $("again").value = "";
  selected = null;
  $("zip").value = "";
}
$("cancel").onclick = () => {
  $("password").close();
  clearSecret();
};
$("password").oncancel = clearSecret;
$("pack").onclick = () => ask("pack");
for (const action of ["compare", "restore"])
  $(action).onclick = () => {
    mode = action;
    $("zip").value = "";
    $("zip").click();
  };
$("zip").onchange = () => {
  selected = $("zip").files[0];
  if (selected) ask(mode);
};
$("proceed").onclick = () => {
  const pw = $("secret").value,
    file = selected;
  if (mode === "pack" && pw !== $("again").value) {
    window.alert("パスワードが一致しません");
    return;
  }
  clearSecret();
  $("password").close();
  void run("暗号化データを処理中", async () => {
    if (mode === "pack") {
      const pending = capture(await load(db));
      const blob = await pack(pending.snapshot, pw, progress);
      if (issued) URL.revokeObjectURL($("download").href);
      issued = { ...pending, blob };
      const zip = new File([blob], "seller-" + pending.snapshot.id + ".zip", { type: blob.type });
      $("download").href = URL.createObjectURL(blob);
      $("download").download = zip.name;
      $("size").textContent = date(pending.snapshot.at) + " ／ " + mb(blob.size);
      $("share").hidden = !navigator.canShare?.({ files: [zip] });
      $("share").onclick = shareZip(zip);
      $("ready").hidden = false;
      $("compare").disabled = false;
      await refresh();
      report("未照合です。ZIPを保存して、手順2で選び直してください");
      return;
    }
    const data = await unpack(file, pw, progress);
    if (mode === "compare") {
      await confirmBackup(db, issued, file, data);
      verifiedId = data.id;
      $("compare").disabled = true;
      // The confirmed snapshot no longer needs references to every original photo.
      issued = { blob: issued.blob };
      await refresh();
      report("全件・写真を照合しました。作成後の変更は未退避に残ります");
      return;
    }
    const done = await restore(db, state, data, verifiedId, () =>
      window.confirm(
        "現在　" +
          stats(state.items).label +
          "\n復元　" +
          stats(data.items).label +
          "\n" +
          date(data.at) +
          " の全件で置き換えますか？",
      ),
    );
    if (!done) {
      report("復元をキャンセルしました");
      return;
    }
    verifiedId = null;
    if (issued) URL.revokeObjectURL($("download").href);
    issued = null;
    $("ready").hidden = true;
    $("compare").disabled = true;
    $("share").onclick = null;
    $("search").value = "";
    await refresh();
    show("inventory");
    report("復元後の全件・写真を照合しました。" + stats(state.items).label);
  });
};
$("refresh").onclick = () => run("計測中", refresh);
$("goBackup").onclick = () => show("backup");
for (const button of document.querySelectorAll("[data-page]"))
  button.onclick = () => show(button.dataset.page);
async function offline() {
  const label = $("offline");
  try {
    const reg = await navigator.serviceWorker.register("/seller-assistant/sw.js", {
      scope: "/seller-assistant/",
      updateViaCache: "none",
    });
    const check = () => {
      if (reg.waiting || reg.installing) {
        label.textContent = "更新中・保存後に全画面を閉じて再起動";
        return;
      }
      const channel = new MessageChannel();
      channel.port1.onmessage = (e) => {
        label.textContent = e.data === "prod-v1" ? "● オフライン準備完了" : "更新が必要です";
        channel.port1.close();
      };
      reg.active?.postMessage("version", [channel.port2]);
    };
    reg.onupdatefound = () => {
      check();
      if (reg.installing) reg.installing.onstatechange = check;
    };
    await navigator.serviceWorker.ready;
    check();
  } catch {
    label.textContent = "通信を確認し再起動してください";
  }
}
await run("端末内データを確認中", async () => {
  requireValid(
    window.isSecureContext && location.pathname.startsWith("/seller-assistant/"),
    "専用URLを開いてください",
  );
  db = await openStore();
  await refresh();
  void offline();
  void navigator.storage?.persist?.().catch(() => {});
});
