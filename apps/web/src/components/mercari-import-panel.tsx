"use client";

import {
  listingSupplementalPhotoSchema,
  listingSupplementalPhotoSummarySchema,
  mercariListResponseSchema,
  mercariPreviewResponseSchema,
  mercariSaveResponseSchema,
  type MercariImportRow,
  type MercariPreviewResponse,
} from "@resale/contracts";
import {
  mercariListingPasteMaxLength,
  parseMercariListingPaste,
  type MercariListingCandidate,
  type MercariListingStatus,
  type MercariUnparsedLine,
} from "@resale/domain";
import { useEffect, useRef, useState } from "react";

import { workflowItemHref } from "../lib/workflow-item-selection";
import styles from "./mercari-import-panel.module.css";

type Preview = MercariPreviewResponse["rows"][number];
type Draft = ReturnType<typeof mercariListResponseSchema.parse>["drafts"][number];
type Candidate = {
  parsed: MercariListingCandidate;
  checked: boolean;
  confirmPrice: boolean;
  confirmCondition: boolean;
  confirmStatus: boolean;
};
type PhotoRole = "front" | "back" | "brand_tag" | "care_label" | "flaw";
const photoRoles: Record<PhotoRole, string> = {
  front: "正面",
  back: "背面",
  brand_tag: "ブランドタグ",
  care_label: "品質表示タグ",
  flaw: "傷や汚れ",
};
type PhotoSummary = ReturnType<typeof listingSupplementalPhotoSummarySchema.parse>;

export function importRow(candidate: MercariListingCandidate): MercariImportRow {
  return {
    productId: candidate.productId,
    productUrl: candidate.productUrl,
    title: candidate.title,
    priceYen: candidate.priceYen,
    condition: candidate.condition,
    status: candidate.listingStatus,
    rawStatus: candidate.rawListingStatus,
    description: candidate.description,
    photoUrls: candidate.photoUrls,
  };
}

// The original never leaves the browser. Include unknown lines in the digest so
// different pastes cannot silently merge an ID-less item. Explicit private
// fields must first be removed; they are neither stored nor fingerprinted.
const privateField =
  /^(?:購入者|購入者名|購入者情報|氏名|住所|郵便番号|電話番号|メールアドレス|メール|取引相手|配送先|お届け先|受取人|宛名|注文者|送り先|連絡先|認証情報|認証コード|パスワード|APIキー|Cookie|Token|buyer|customer|address|email|phone|password|cookie|token)\s*(?:[:：]|$)/iu;

export function fingerprintInput(input: string): string {
  const normalized = input.replace(/\r\n?/gu, "\n").trim();
  if (
    normalized
      .split("\n")
      .some((line) => line.split("\t").some((cell) => privateField.test(cell.trim())))
  ) {
    throw new Error("住所・購入者・連絡先・認証情報の行を取り除いてから読み取ってください。");
  }
  return normalized;
}

export function statusText(
  status: MercariListingStatus,
  completedConfirmed = false,
  raw?: string | null,
): string {
  if (status === "active") return "出品中";
  if (status === "unavailable") {
    const label = raw?.normalize("NFKC").trim();
    return label && ["取引中", "出品停止", "公開停止"].includes(label)
      ? `${label}（取引完了は未確認）`
      : "販売されていない（取引完了は未確認）";
  }
  if (status === "transaction_completed")
    return completedConfirmed ? "売却済み" : "取引完了（未確認）";
  if (raw && /(?:SOLD|売却済)/iu.test(raw.normalize("NFKC")))
    return "出品状況は未確認（取引完了を断定できない表記）";
  return raw ? `${raw}（要確認）` : "未取得";
}

export function missingFields(row: MercariImportRow): string[] {
  return [
    !row.title && "商品名",
    row.priceYen === null && "価格",
    !row.condition && "商品状態",
    row.status === "unknown" && "出品状況",
    !row.productId && "商品URL・ID",
    "写真本体",
  ].filter((value): value is string => Boolean(value));
}

function priceText(price: number | null): string {
  return price === null ? "未記録" : `${price.toLocaleString("ja-JP")}円`;
}

async function requestJson(
  path: string,
  payload?: unknown,
  signal?: AbortSignal,
): Promise<unknown> {
  const response = await fetch(path, {
    credentials: "same-origin",
    cache: "no-store",
    redirect: "error",
    ...(signal ? { signal } : {}),
    ...(payload !== undefined
      ? {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        }
      : {}),
  });
  if (!response.ok) {
    if (response.status === 409)
      throw new Error("保存内容が変わりました。もう一度照合してから確認してください。");
    if (response.status === 403)
      throw new Error("この操作の権限またはログイン状態を確認してください。");
    throw new Error("処理できませんでした。入力と通信を確認して再試行してください。");
  }
  return response.json() as Promise<unknown>;
}

function photoSummary(value: unknown, workspaceId: string, skuId: string): PhotoSummary {
  const data = listingSupplementalPhotoSummarySchema.parse(value);
  if (
    data.workspaceId !== workspaceId ||
    data.skuId !== skuId ||
    data.photos.some((photo) => photo.workspaceId !== workspaceId || photo.skuId !== skuId)
  )
    throw new Error("写真の一覧を確認できません。");
  return data;
}

export function ListingPhotos({ workspaceId, skuId }: { workspaceId: string; skuId: string }) {
  const path = `/v1/workspaces/${encodeURIComponent(workspaceId)}/skus/${encodeURIComponent(skuId)}/listing-supplemental-photos`;
  const [summary, setSummary] = useState<PhotoSummary | null>(null);
  const [role, setRole] = useState<PhotoRole>("front");
  const [file, setFile] = useState<File | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const fileInput = useRef<HTMLInputElement | null>(null);
  const retry = useRef<{ file: File; role: PhotoRole; assetId: string } | null>(null);

  async function load(signal?: AbortSignal) {
    const result = photoSummary(await requestJson(path, undefined, signal), workspaceId, skuId);
    setSummary(result);
  }

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal).catch(() => {
      if (!controller.signal.aborted) setError("写真を読み込めません。もう一度お試しください。");
    });
    return () => controller.abort();
    // The component is keyed by workspace and SKU at the call site.
  }, [workspaceId, skuId]);

  async function upload() {
    if (!file || busyRef.current) return;
    if (
      !["image/jpeg", "image/png"].includes(file.type) ||
      file.size < 1 ||
      file.size > 25 * 1024 * 1024
    ) {
      setError("JPEGまたはPNGの写真を25MB以下で選んでください。");
      return;
    }
    if (!retry.current || retry.current.file !== file || retry.current.role !== role) {
      retry.current = { file, role, assetId: crypto.randomUUID() };
    }
    const query = new URLSearchParams({
      assetId: retry.current.assetId,
      role,
      humanConfirmed: "true",
    });
    busyRef.current = true;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const response = await fetch(`${path}?${query}`, {
        method: "POST",
        body: file,
        headers: { "Content-Type": file.type },
        credentials: "same-origin",
        cache: "no-store",
        redirect: "error",
      });
      if (!response.ok) throw new Error("写真を保存できませんでした。");
      const stored = listingSupplementalPhotoSchema.parse(await response.json());
      if (
        stored.workspaceId !== workspaceId ||
        stored.skuId !== skuId ||
        stored.assetId !== retry.current.assetId ||
        stored.role !== role
      )
        throw new Error("写真の保存先を確認できません。");
      await load();
      retry.current = null;
      setFile(null);
      if (fileInput.current) fileInput.current.value = "";
      setNotice("追加写真を保存しました。確認済みの証拠写真は変更していません。");
    } catch {
      setError(
        "写真の保存結果を確認できません。同じ写真で再試行し、改善しなければ写真を選び直してください。",
      );
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  return (
    <div className={styles.photoBox}>
      <h4>登録済み商品への追加写真</h4>
      <p>確認済みの証拠写真とは別に保存します。貼り付けた写真URLからは取り込みません。</p>
      {!summary && !error ? <p role="status">写真を確認しています…</p> : null}
      {summary ? (
        <>
          <p>
            {summary.missingRoles.length
              ? `不足している写真：${summary.missingRoles.map((value) => photoRoles[value]).join("・")}`
              : "必要な写真はそろっています。"}
          </p>
          {summary.photos.length ? (
            <ul>
              {summary.photos.map((photo, i) => (
                <li key={photo.assetId}>
                  <a
                    href={`${path}/${encodeURIComponent(photo.assetId)}/content`}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    {photoRoles[photo.role]}の追加写真 {i + 1} を開く
                  </a>
                </li>
              ))}
            </ul>
          ) : (
            <p>追加写真はまだありません。</p>
          )}
        </>
      ) : null}
      {error ? (
        <div role="alert">
          <p>{error}</p>
          {!summary ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setError("");
                void load().catch(() => setError("写真を読み込めません。もう一度お試しください。"));
              }}
            >
              もう一度読み込む
            </button>
          ) : null}
        </div>
      ) : null}
      <label>
        写真の種類
        <select
          value={role}
          disabled={busy}
          onChange={(event) => {
            setRole(event.target.value as PhotoRole);
            retry.current = null;
          }}
        >
          {(Object.entries(photoRoles) as Array<[PhotoRole, string]>).map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
      </label>
      <label>
        追加する写真（JPEG・PNG、25MB以下）
        <input
          ref={fileInput}
          type="file"
          accept="image/jpeg,image/png"
          disabled={busy}
          onChange={(event) => {
            setFile(event.target.files?.[0] ?? null);
            retry.current = null;
            setNotice("");
          }}
        />
      </label>
      <button type="button" disabled={busy || !summary || !file} onClick={() => void upload()}>
        {busy ? "写真を保存中…" : "選んだ写真を追加"}
      </button>
      {file ? (
        <button
          type="button"
          disabled={busy}
          onClick={() => {
            retry.current = null;
            setFile(null);
            setError("");
            setNotice("");
            if (fileInput.current) {
              fileInput.current.value = "";
              fileInput.current.click();
            }
          }}
        >
          写真を選び直す
        </button>
      ) : null}
      {notice ? <p role="status">{notice}</p> : null}
    </div>
  );
}

export function MercariImportPanel({ workspaceId }: { workspaceId: string }) {
  const path = `/v1/workspaces/${encodeURIComponent(workspaceId)}/mercari-imports`;
  const [input, setInput] = useState("");
  const [ownList, setOwnList] = useState(false);
  const [candidates, setCandidates] = useState<Candidate[]>([]);
  const [unparsed, setUnparsed] = useState<MercariUnparsedLine[]>([]);
  const [batchKey, setBatchKey] = useState("");
  const [preview, setPreview] = useState<Preview[] | null>(null);
  const [saved, setSaved] = useState<Draft[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const busyRef = useRef(false);
  const chosen = candidates.filter((line) => line.checked);
  const ids = chosen.flatMap(({ parsed }) => (parsed.productId ? [parsed.productId] : []));
  const duplicates = new Set(ids).size !== ids.length;
  const payload = {
    batchKey,
    rows: chosen.map(({ parsed }) => importRow(parsed)),
    positions: chosen.map(({ parsed }) => parsed.sourceIndex),
  };

  async function run(action: () => Promise<void>) {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError("");
    setMessage("");
    try {
      await action();
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "処理できませんでした。もう一度お試しください。",
      );
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }
  function reset() {
    setCandidates([]);
    setPreview(null);
    setUnparsed([]);
    setBatchKey("");
    setError("");
    setMessage("");
  }
  async function analyze() {
    reset();
    const result = parseMercariListingPaste(input);
    setUnparsed(result.unparsedLines);
    if (!result.candidates.length)
      throw new Error("候補を読み取れませんでした。記入例を確認してください。");
    if (!crypto.subtle)
      throw new Error("安全に照合する機能を使えません。対応するブラウザーで開いてください。");
    const bytes = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(fingerprintInput(input)),
    );
    setBatchKey(
      Array.from(new Uint8Array(bytes), (value) => value.toString(16).padStart(2, "0")).join(""),
    );
    const seen = new Set<string>();
    setCandidates(
      result.candidates.map((parsed) => {
        const checked = parsed.canSave && (!parsed.productId || !seen.has(parsed.productId));
        if (parsed.productId) seen.add(parsed.productId);
        return {
          parsed,
          checked,
          confirmPrice: false,
          confirmCondition: false,
          confirmStatus: false,
        };
      }),
    );
  }
  async function loadSaved() {
    const result = mercariListResponseSchema.parse(await requestJson(path));
    setSaved(result.drafts);
  }
  async function compare() {
    setPreview(null);
    const result = mercariPreviewResponseSchema.parse(
      await requestJson(`${path}/preview`, payload),
    );
    if (result.rows.length !== chosen.length) throw new Error("照合結果を確認できませんでした。");
    setCandidates((lines) =>
      lines.map((line) => ({
        ...line,
        confirmPrice: false,
        confirmCondition: false,
        confirmStatus: false,
      })),
    );
    setPreview(result.rows);
  }
  async function save() {
    if (!preview) return;
    const result = mercariSaveResponseSchema.parse(
      await requestJson(path, {
        ...payload,
        expectations: chosen.map(({ confirmPrice, confirmCondition, confirmStatus }, index) => ({
          revision: preview[index]!.revision,
          confirmPrice,
          confirmCondition,
          confirmStatus,
          confirmOwnCompleted: ownList,
        })),
      }),
    );
    setMessage(
      result.saved
        ? `${result.saved}件の取り込み情報を保存しました。`
        : "新しく保存する変更はありませんでした。",
    );
    try {
      await loadSaved();
    } catch {
      setError("保存後の一覧を読み込めませんでした。「保存済みを読み込む」で確認できます。");
    }
    try {
      await compare();
    } catch {
      setError("保存後の照合結果を読み込めませんでした。もう一度照合して確認してください。");
    }
  }

  return (
    <details className={styles.panel}>
      <summary>メルカリから貼り付けて取り込む</summary>
      <p>
        公式連携の出力、または本人がコピーした出品一覧を貼ります。住所・購入者名・認証情報は含めないでください。
      </p>
      <p>
        メルカリ側の出品・価格や、売上・発送・在庫は変更しません。対応していない行は未解析として表示します。
      </p>
      <label>
        出品一覧のテキスト
        <textarea
          rows={7}
          maxLength={mercariListingPasteMaxLength}
          value={input}
          disabled={busy}
          onChange={(event) => {
            setInput(event.target.value);
            setOwnList(false);
            reset();
          }}
          placeholder={"商品名：青いシャツ\n価格：2,000円\n出品状況：出品中\n商品ID：m000000001"}
        />
      </label>
      <label className={styles.choice}>
        <input
          type="checkbox"
          checked={ownList}
          disabled={busy}
          onChange={(event) => {
            setOwnList(event.target.checked);
            setPreview(null);
            setCandidates((lines) => lines.map((line) => ({ ...line, confirmStatus: false })));
          }}
        />
        <span>自分の出品一覧を貼り付けました</span>
      </label>
      <div className={styles.actions}>
        <button type="button" disabled={busy || !input.trim()} onClick={() => void run(analyze)}>
          候補を読み取る
        </button>
        <button type="button" disabled={busy} onClick={() => void run(loadSaved)}>
          保存済みの下書きを読み込む
        </button>
      </div>
      {unparsed.length ? (
        <details className={styles.unparsed} open>
          <summary>解析できなかった行：{unparsed.length}件</summary>
          <ul>
            {unparsed.map((line, index) => (
              <li key={`${line.lineNumber}-${index}`}>
                {line.lineNumber}行目：{line.text}
              </li>
            ))}
          </ul>
          <p>未解析の内容は保存・送信しません。</p>
        </details>
      ) : null}
      {candidates.length ? (
        <section aria-label="取り込み候補">
          <h3>取り込み候補：{candidates.length}件</h3>
          <ul className={styles.rows}>
            {candidates.map(({ parsed, checked }) => (
              <li key={parsed.sourceIndex}>
                <label className={styles.choice}>
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={busy || !parsed.canSave}
                    onChange={(event) => {
                      const included = event.target.checked;
                      setPreview(null);
                      setCandidates((lines) =>
                        lines.map((line) =>
                          line.parsed.sourceIndex === parsed.sourceIndex
                            ? { ...line, checked: included }
                            : line,
                        ),
                      );
                    }}
                  />
                  <span>
                    <strong>{parsed.title ?? "商品名未取得"}</strong> ・{" "}
                    {priceText(parsed.priceYen)} ・{" "}
                    {statusText(parsed.listingStatus, false, parsed.rawListingStatus)}
                  </span>
                </label>
                <p>
                  {parsed.condition ? `商品状態：${parsed.condition}` : "商品状態：未取得"} ／{" "}
                  {parsed.productId ? `商品ID：${parsed.productId}` : "重複未判定"}
                </p>
                {parsed.productUrl ? (
                  <p>
                    商品URL：<span className={styles.break}>{parsed.productUrl}</span>
                  </p>
                ) : null}
                {parsed.description ? (
                  <details>
                    <summary>説明</summary>
                    <p>{parsed.description}</p>
                  </details>
                ) : null}
                {parsed.photoUrls.length ? (
                  <details>
                    <summary>含まれる写真URL：{parsed.photoUrls.length}件（写真は未保存）</summary>
                    <ul>
                      {parsed.photoUrls.map((url, index) => (
                        <li className={styles.break} key={`${index}-${url}`}>
                          {url}
                        </li>
                      ))}
                    </ul>
                  </details>
                ) : null}
                {parsed.warnings.length ? (
                  <ul className={styles.warning}>
                    {parsed.warnings.map((warning, index) => (
                      <li key={`${index}-${warning}`}>{warning}</li>
                    ))}
                  </ul>
                ) : null}
                {!parsed.canSave ? (
                  <p role="alert">入力の矛盾・形式を直してから読み直してください。</p>
                ) : null}
              </li>
            ))}
          </ul>
          {duplicates ? <p role="alert">同じ商品IDの候補は1行だけ選んでください。</p> : null}
          {chosen.length > 100 ? (
            <p role="alert">一度に照合できるのは100件までです。選択を減らしてください。</p>
          ) : null}
          <button
            type="button"
            disabled={busy || !chosen.length || chosen.length > 100 || duplicates || !batchKey}
            onClick={() => void run(compare)}
          >
            保存前に照合（{chosen.length}件）
          </button>
        </section>
      ) : null}
      {preview ? (
        <section aria-label="照合結果">
          <h3>差分を確認</h3>
          <p>登録済みの商品は、選んだ項目だけ本人確認後に反映します。</p>
          <ul className={styles.rows}>
            {chosen.map(({ parsed, confirmPrice, confirmCondition, confirmStatus }, index) => {
              const match = preview[index];
              if (!match) return null;
              const existing = Boolean(match.skuId) || match.exists;
              const priceDiff =
                parsed.priceYen !== null && parsed.priceYen !== match.previousPriceYen;
              const conditionDiff =
                parsed.condition !== null && parsed.condition !== match.previousCondition;
              const statusDiff =
                parsed.listingStatus !== "unknown" &&
                (parsed.listingStatus !== match.previousStatus ||
                  parsed.rawListingStatus !== match.previousRawStatus ||
                  (parsed.listingStatus === "transaction_completed" &&
                    match.previousCompletedOwnListingConfirmed !== true));
              const completed = parsed.listingStatus === "transaction_completed";
              function toggle(
                key: "confirmPrice" | "confirmCondition" | "confirmStatus",
                value: boolean,
              ) {
                setCandidates((lines) =>
                  lines.map((line) =>
                    line.parsed.sourceIndex === parsed.sourceIndex
                      ? { ...line, [key]: value }
                      : line,
                  ),
                );
              }
              return (
                <li key={parsed.sourceIndex}>
                  <strong>{parsed.title ?? parsed.productId ?? "商品名未取得"}</strong>
                  <p>
                    {match.skuId ? "登録済み" : match.exists ? "保存済みの下書き" : "新しい下書き"}
                    {!parsed.productId ? "・重複未判定" : ""}
                  </p>
                  {existing && match.previousStatus ? (
                    <p>
                      保存済みの出品状況：
                      {statusText(
                        match.previousStatus,
                        match.previousCompletedOwnListingConfirmed === true,
                        match.previousRawStatus,
                      )}
                    </p>
                  ) : null}
                  {match.skuId ? (
                    <>
                      <a href={workflowItemHref(match.skuId)}>登録商品を開く</a>
                      <ListingPhotos
                        key={`${workspaceId}-${match.skuId}`}
                        workspaceId={workspaceId}
                        skuId={match.skuId}
                      />
                    </>
                  ) : (
                    <p>写真本体は未保存です。</p>
                  )}
                  {!existing ? <p>不足：{missingFields(importRow(parsed)).join("・")}</p> : null}
                  {existing && priceDiff && match.previousPriceSource === "sales_check" ? (
                    <p>
                      以前の価格：販売状況の本人確認（確認日：
                      {match.previousPriceCheckedOn ?? "未記録"}）
                    </p>
                  ) : null}
                  {existing && priceDiff ? (
                    <label className={styles.choice}>
                      <input
                        type="checkbox"
                        disabled={busy}
                        checked={confirmPrice}
                        onChange={(event) => toggle("confirmPrice", event.target.checked)}
                      />
                      <span>
                        価格：{priceText(match.previousPriceYen)} → {priceText(parsed.priceYen)}
                      </span>
                    </label>
                  ) : null}
                  {existing && conditionDiff ? (
                    <label className={styles.choice}>
                      <input
                        type="checkbox"
                        disabled={busy}
                        checked={confirmCondition}
                        onChange={(event) => toggle("confirmCondition", event.target.checked)}
                      />
                      <span>
                        商品状態：{match.previousCondition ?? "未記録"} → {parsed.condition}
                      </span>
                    </label>
                  ) : null}
                  {existing && statusDiff && !completed ? (
                    <label className={styles.choice}>
                      <input
                        type="checkbox"
                        disabled={busy}
                        checked={confirmStatus}
                        onChange={(event) => toggle("confirmStatus", event.target.checked)}
                      />
                      <span>
                        出品状況：
                        {match.previousStatus
                          ? statusText(
                              match.previousStatus,
                              match.previousCompletedOwnListingConfirmed === true,
                              match.previousRawStatus,
                            )
                          : "未記録"}{" "}
                        → {statusText(parsed.listingStatus, false, parsed.rawListingStatus)}
                      </span>
                    </label>
                  ) : null}
                  {completed && statusDiff && existing ? (
                    <p>
                      出品状況：
                      {match.previousStatus
                        ? statusText(
                            match.previousStatus,
                            match.previousCompletedOwnListingConfirmed === true,
                            match.previousRawStatus,
                          )
                        : "未記録"}{" "}
                      → 取引完了（未確認）
                    </p>
                  ) : null}
                  {completed && (statusDiff || !existing) ? (
                    <label className={styles.choice}>
                      <input
                        type="checkbox"
                        disabled={busy || !ownList}
                        checked={confirmStatus}
                        onChange={(event) => toggle("confirmStatus", event.target.checked)}
                      />
                      <span>本人の出品一覧で、この商品の取引完了を確認しました</span>
                    </label>
                  ) : null}
                  {completed && !ownList ? (
                    <p className={styles.warning}>
                      売却済みとして保存するには、上の「自分の出品一覧」にチェックしてください。
                    </p>
                  ) : null}
                  {existing && !priceDiff && !conditionDiff && !statusDiff ? (
                    <p>価格・状態の変更なし</p>
                  ) : null}
                </li>
              );
            })}
          </ul>
          <button type="button" disabled={busy} onClick={() => void run(save)}>
            下書きと選んだ変更を保存
          </button>
        </section>
      ) : null}
      {saved ? (
        <section aria-label="保存済みの下書き">
          <h3>保存済みの下書き</h3>
          {saved.length ? (
            <ul className={styles.rows}>
              {saved.map((row, index) => (
                <li key={`${row.productId ?? "unidentified"}-${index}`}>
                  <strong>{row.title ?? "商品名未取得"}</strong> ・ {priceText(row.priceYen)} ・{" "}
                  {statusText(row.status, row.completedOwnListingConfirmed, row.rawStatus)}
                  <p>
                    {row.condition ? `商品状態：${row.condition}` : "商品状態：未取得"} ／{" "}
                    {row.productId ? `商品ID：${row.productId}` : "重複未判定"}
                  </p>
                  <p>不足：{missingFields(row).join("・")}</p>
                  {row.productUrl ? (
                    <p>
                      商品URL：<span className={styles.break}>{row.productUrl}</span>
                    </p>
                  ) : null}
                  {row.description ? (
                    <details>
                      <summary>説明</summary>
                      <p>{row.description}</p>
                    </details>
                  ) : null}
                  {row.photoUrls.length ? (
                    <details>
                      <summary>写真URL {row.photoUrls.length}件（写真本体は未保存）</summary>
                      <ul>
                        {row.photoUrls.map((url, index) => (
                          <li className={styles.break} key={`${index}-${url}`}>
                            {url}
                          </li>
                        ))}
                      </ul>
                    </details>
                  ) : null}
                </li>
              ))}
            </ul>
          ) : (
            <p>保存済みの下書きはありません。</p>
          )}
        </section>
      ) : null}
      <p aria-live="polite">{busy ? "処理中…" : message}</p>
      {error ? <p role="alert">{error}</p> : null}
    </details>
  );
}
