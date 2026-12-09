/** Parser for text provided by the user; it never fetches an external page or image. */
export type MercariListingStatus = "active" | "unavailable" | "transaction_completed" | "unknown";

export interface MercariListingCandidate {
  /** Zero-based position in this paste, not a product identity. */
  sourceIndex: number;
  title: string | null;
  priceYen: number | null;
  condition: string | null;
  listingStatus: MercariListingStatus;
  rawListingStatus: string | null;
  productId: string | null;
  productUrl: string | null;
  description: string | null;
  photoUrls: string[];
  warnings: string[];
  /** False only for invalid or conflicting input; missing fields may still be drafted. */
  canSave: boolean;
}

export interface MercariUnparsedLine {
  /** One-based line number in the original pasted text. */
  lineNumber: number;
  text: string;
}

export interface MercariListingParseResult {
  candidates: MercariListingCandidate[];
  unparsedLines: MercariUnparsedLine[];
}

export const mercariListingPasteMaxLength = 200_000;
export const mercariListingPasteMaxCandidates = 1000;

const productIdPattern = /^m[0-9]{9,20}$/u;
const productUrlPattern = /^https:\/\/jp\.mercari\.com\/item\/(m[0-9]{9,20})$/u;
const MAX_PRICE = 2_147_483_647;
const MAX_PHOTOS = 10;
function hasControl(value: string): boolean {
  return [...value].some(
    (character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
  );
}

/** Matches the existing confirmed Mercari product-page contract exactly. */
export function isMercariProductId(value: string): boolean {
  return productIdPattern.test(value);
}

/** Returns only an ID from the canonical URL; no URL is opened. */
export function mercariProductIdFromUrl(value: string): string | null {
  return productUrlPattern.exec(value)?.[1] ?? null;
}

type Field =
  | "title"
  | "price"
  | "condition"
  | "status"
  | "productId"
  | "productUrl"
  | "description"
  | "photoUrl"
  | "ambiguousStatus";

const labels: Record<string, Field> = {
  商品名: "title",
  商品: "title",
  タイトル: "title",
  title: "title",
  価格: "price",
  販売価格: "price",
  price: "price",
  商品状態: "condition",
  商品の状態: "condition",
  コンディション: "condition",
  condition: "condition",
  出品状況: "status",
  出品状態: "status",
  販売状況: "status",
  取引状況: "status",
  ステータス: "status",
  status: "status",
  状態: "ambiguousStatus",
  商品ID: "productId",
  product_id: "productId",
  listing_id: "productId",
  商品URL: "productUrl",
  URL: "productUrl",
  url: "productUrl",
  説明: "description",
  商品説明: "description",
  description: "description",
  写真URL: "photoUrl",
  photo_url: "photoUrl",
};

function fieldForLabel(value: string): Field | undefined {
  return Object.hasOwn(labels, value) ? labels[value] : undefined;
}

export function mercariListingStatusFromText(value: string): MercariListingStatus {
  const normalized = value.normalize("NFKC").trim();
  if (normalized.startsWith("販売されていない")) return "unavailable";
  switch (normalized) {
    case "出品中":
    case "販売中":
    case "on_sale":
    case "active":
      return "active";
    case "取引中":
    case "出品停止":
    case "公開停止":
    case "not_for_sale":
    case "trading":
      return "unavailable";
    case "取引完了":
    case "transaction_completed":
      return "transaction_completed";
    default:
      return "unknown";
  }
}

function isAmbiguousSaleLabel(value: string): boolean {
  const normalized = value.normalize("NFKC").trim();
  return (
    mercariListingStatusFromText(normalized) !== "unknown" ||
    /^(?:SOLD(?:\s*OUT)?|売却済み)$/iu.test(normalized)
  );
}

function parsePrice(value: string): number | null {
  const clean = value.normalize("NFKC").trim();
  const match = /^(?:¥\s*)?([0-9]+|[0-9]{1,3}(?:,[0-9]{3})+)(?:\s*円)?$/u.exec(clean);
  if (!match?.[1]) return null;
  const amount = Number(match[1].replaceAll(",", ""));
  return Number.isSafeInteger(amount) && amount <= MAX_PRICE ? amount : null;
}

function looksLikePrice(value: string): boolean {
  const clean = value.normalize("NFKC").trim();
  return /^¥/u.test(clean) || /^[0-9][0-9,]*\s*円$/u.test(clean);
}

function safePhotoUrl(value: string): boolean {
  if (value.length > 2048 || /\s/u.test(value) || hasControl(value)) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password;
  } catch {
    return false;
  }
}

interface Builder {
  candidate: MercariListingCandidate;
  seen: Set<Field>;
  hasNonemptyField: boolean;
  hasInvalidField: boolean;
  entries: MercariUnparsedLine[];
}

function builder(): Builder {
  return {
    candidate: {
      sourceIndex: 0,
      title: null,
      priceYen: null,
      condition: null,
      listingStatus: "unknown",
      rawListingStatus: null,
      productId: null,
      productUrl: null,
      description: null,
      photoUrls: [],
      warnings: [],
      canSave: true,
    },
    seen: new Set<Field>(),
    hasNonemptyField: false,
    hasInvalidField: false,
    entries: [],
  };
}

/**
 * Parses labeled blocks, recognizable copied lines, or a tab-separated table with headers.
 * An explicit transaction-completed result is still only a candidate until human confirmation.
 */
export function parseMercariListingPaste(text: string): MercariListingParseResult {
  if (text.length > mercariListingPasteMaxLength)
    throw new RangeError("貼り付けた一覧が長すぎます。分割して読み込んでください。");
  const lines = text.split(/\r\n|\n|\r/u);
  const candidates: MercariListingCandidate[] = [];
  const unparsed = new Map<number, string>();
  let current = builder();
  let table: (Field | null)[] | null = null;

  function unknown(line: MercariUnparsedLine): void {
    unparsed.set(line.lineNumber, line.text);
  }

  function invalid(target: Builder, entry: MercariUnparsedLine, warning: string): void {
    target.candidate.warnings.push(warning);
    target.candidate.canSave = false;
    target.hasInvalidField = true;
    unknown(entry);
  }

  function add(
    target: Builder,
    originalField: Field,
    value: string,
    entry: MercariUnparsedLine,
  ): void {
    let field = originalField;
    const trimmed = value.trim();
    if (field === "ambiguousStatus") field = isAmbiguousSaleLabel(trimmed) ? "status" : "condition";
    target.entries.push(entry);
    if (!trimmed) return;
    target.hasNonemptyField = true;
    if (field !== "photoUrl" && target.seen.has(field)) {
      invalid(target, entry, "同じ項目が複数あります。内容を確認してください。");
      return;
    }
    target.seen.add(field);
    if (hasControl(trimmed)) {
      invalid(target, entry, "入力に扱えない文字が含まれています。");
      return;
    }
    const candidate = target.candidate;
    switch (field) {
      case "title":
        if (trimmed.length > 160) invalid(target, entry, "商品名は160文字以内にしてください。");
        else candidate.title = trimmed;
        return;
      case "condition":
        if (trimmed.length > 500) invalid(target, entry, "商品状態は500文字以内にしてください。");
        else candidate.condition = trimmed;
        return;
      case "description":
        if (trimmed.length > 2000) invalid(target, entry, "説明は2000文字以内にしてください。");
        else candidate.description = trimmed;
        return;
      case "status":
        if (trimmed.length > 100) {
          invalid(target, entry, "出品状況は100文字以内にしてください。");
          return;
        }
        candidate.rawListingStatus = trimmed;
        candidate.listingStatus = mercariListingStatusFromText(trimmed);
        if (candidate.listingStatus === "unknown")
          candidate.warnings.push("出品状況を判定できません。本人が確認してください。");
        return;
      case "price": {
        const amount = parsePrice(trimmed);
        if (amount === null) invalid(target, entry, "価格は0円以上の整数で入力してください。");
        else candidate.priceYen = amount;
        return;
      }
      case "productId":
        if (!isMercariProductId(trimmed))
          invalid(target, entry, "商品IDの形式を確認してください。");
        else candidate.productId = trimmed;
        return;
      case "productUrl": {
        const id = mercariProductIdFromUrl(trimmed);
        if (!id) invalid(target, entry, "商品URLの形式を確認してください。");
        else candidate.productUrl = trimmed;
        return;
      }
      case "photoUrl":
        if (!safePhotoUrl(trimmed) || candidate.photoUrls.length >= MAX_PHOTOS)
          invalid(target, entry, "写真URLの形式または件数を確認してください。");
        else candidate.photoUrls.push(trimmed);
        return;
    }
  }

  function append(target: Builder): void {
    if (!target.hasNonemptyField && !target.hasInvalidField) {
      target.entries.forEach(unknown);
      return;
    }
    const candidate = target.candidate;
    const urlId = candidate.productUrl ? mercariProductIdFromUrl(candidate.productUrl) : null;
    if (urlId && candidate.productId && urlId !== candidate.productId) {
      candidate.canSave = false;
      candidate.warnings.push("商品IDと商品URLが一致しません。");
    } else if (urlId) {
      candidate.productId = urlId;
    }
    if (candidates.length >= mercariListingPasteMaxCandidates)
      throw new RangeError("商品候補が多すぎます。一覧を分割して読み込んでください。");
    candidate.sourceIndex = candidates.length;
    candidates.push(candidate);
  }

  function flush(): void {
    append(current);
    current = builder();
  }

  for (let index = 0; index < lines.length; index++) {
    const raw = lines[index] ?? "";
    const clean = raw.trim();
    const entry = { lineNumber: index + 1, text: raw };
    if (!clean) {
      flush();
      table = null;
      continue;
    }
    if (raw.includes("\t")) {
      const cells = raw.split("\t");
      const columns = cells.map((cell) => fieldForLabel(cell.trim()) ?? null);
      if (
        columns.filter(Boolean).length >= 2 &&
        columns.some(
          (field) => field === "title" || field === "productId" || field === "productUrl",
        )
      ) {
        flush();
        table = columns;
        if (columns.some((field, i) => !field && cells[i]?.trim())) unknown(entry);
        continue;
      }
      if (table) {
        const record = builder();
        if (cells.length !== table.length) unknown(entry);
        cells.forEach((cell, i) => {
          const field = table?.[i];
          if (field) add(record, field, cell, entry);
          else if (cell.trim()) unknown(entry);
        });
        append(record);
        continue;
      }
      unknown(entry);
      continue;
    }
    table = null;
    const label = /^([^:：]+)[:：]\s*(.*)$/u.exec(clean);
    const field = label?.[1] ? fieldForLabel(label[1].trim()) : undefined;
    if (field) {
      if (field === "title" && current.seen.has("title")) flush();
      add(current, field, label?.[2] ?? "", entry);
      continue;
    }
    if (/^https?:\/\/jp\.mercari\.com(?:[/:?#]|$)/iu.test(clean)) {
      add(current, "productUrl", clean, entry);
      continue;
    }
    if (/^m[0-9]+$/iu.test(clean)) {
      add(current, "productId", clean, entry);
      continue;
    }
    if (looksLikePrice(clean)) {
      add(current, "price", clean, entry);
      continue;
    }
    if (isAmbiguousSaleLabel(clean)) {
      add(current, "status", clean, entry);
      continue;
    }
    if (!label && looksLikePrice(lines[index + 1]?.trim() ?? "")) {
      if (current.hasNonemptyField) flush();
      add(current, "title", clean, entry);
      continue;
    }
    unknown(entry);
  }
  flush();
  return {
    candidates,
    unparsedLines: [...unparsed]
      .sort(([a], [b]) => a - b)
      .map(([lineNumber, raw]) => ({ lineNumber, text: raw })),
  };
}
