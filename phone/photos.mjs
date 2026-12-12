export function surface(width, height) {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d", { alpha: false });
  if (!ctx) throw new Error("写真用のメモリが不足しています。ほかのアプリを閉じてください。");
  return ctx;
}

export async function jpeg(canvas) {
  for (const quality of [0.82, 0.68, 0.52]) {
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", quality));
    if (!blob?.size || blob.type !== "image/jpeg") throw new Error("JPEGに変換できませんでした。");
    if (blob.size <= 500_000 || quality === 0.52) return blob;
  }
}

export async function compress(file) {
  if (!file.size || file.size > 40_000_000) throw new Error("写真は1枚40MBまでです。");
  const image = new Image();
  const url = URL.createObjectURL(file);
  let ctx;
  try {
    // Use the browser's EXIF-aware image decoder; never rotate a second time.
    image.src = url;
    try {
      await image.decode();
    } catch {
      throw new Error("この画像を読み込めません。JPEGまたはPNGの写真をお試しください。");
    }
    const { naturalWidth: w, naturalHeight: h } = image;
    if (!w || !h) throw new Error("写真のサイズを確認できませんでした。");
    const scale = Math.min(1, 1600 / Math.max(w, h));
    ctx = surface(Math.max(1, Math.round(w * scale)), Math.max(1, Math.round(h * scale)));
    const { width, height } = ctx.canvas;
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, width, height);
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(image, 0, 0, width, height);
    return await jpeg(ctx.canvas);
  } finally {
    image.removeAttribute("src");
    URL.revokeObjectURL(url);
    if (ctx) ctx.canvas.width = 0;
  }
}
