function surface(width, height) {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d", { alpha: false });
  if (!ctx) throw new Error("写真用のメモリが不足しています。ほかのアプリを閉じてください。");
  return ctx;
}

async function jpeg(canvas) {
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

// Reuse one small textile grain tile. It adds detail to the actual JPEG
// rather than padding the archive with unrelated bytes.
function grain(ctx) {
  const tile = surface(257, 257);
  try {
    const pixels = tile.createImageData(257, 257);
    let seed = 31;
    for (let i = 0; i < pixels.data.length; i += 4) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const shade = seed >>> 24;
      pixels.data.set([shade, shade, shade, 255], i);
    }
    tile.putImageData(pixels, 0, 0);
    return ctx.createPattern(tile.canvas, "repeat");
  } finally {
    tile.canvas.width = 0;
  }
}

function tag(ctx, code, size, price) {
  ctx.save();
  ctx.translate(680, 485);
  ctx.rotate(0.09);
  ctx.fillStyle = "#0003";
  ctx.fillRect(-96, -82, 215, 198);
  ctx.fillStyle = "#fffdf5";
  ctx.fillRect(-106, -90, 212, 196);
  ctx.fillStyle = "#242223";
  ctx.textAlign = "center";
  ctx.font = "bold 22px sans-serif";
  ctx.fillText(`DEMO / ${code}`, 0, -52);
  ctx.font = "bold 46px sans-serif";
  ctx.fillText(size, 0, 4);
  ctx.font = "bold 30px sans-serif";
  ctx.fillText(`¥${price}`, 0, 48);
  ctx.font = "20px sans-serif";
  ctx.fillText("SAMPLE ONLY", 0, 84);
  ctx.restore();
}

const frames = [
  [1, 560, 700], // front
  [0.94, 560, 700], // back
  [1.9, 560, 375], // collar
  [3.3, 680, 485], // tag
  [2.1, 490, 1030], // fabric and hem
];

function draw(ctx, texture, index, view, code, size, price) {
  const [zoom, x, y] = frames[view];
  const hue = (index * 137) % 360;
  const light = 27 + (index % 7) * 6;
  ctx.fillStyle = "#e5d9c9";
  ctx.fillRect(0, 0, 1120, 1400);
  ctx.save();
  ctx.translate(560, 700);
  ctx.rotate((((index * 3 + view) % 9) - 4) / 100);
  ctx.scale(zoom, zoom);
  ctx.translate(-x, -y);
  const sleeve = index % 2 ? "L1080 920 926 943" : "L1075 506 917 588";
  const left = index % 2 ? "L194 943 40 920" : "L203 588 45 506";
  const shirt = new Path2D(
    `M430 146 Q560 192 690 146 L935 253 ${sleeve} L868 474 L882 1230 Q560 1280 238 1230 L252 474 ${left} L185 253Z`,
  );
  ctx.save();
  ctx.translate(10, 17);
  ctx.fillStyle = "#42290733";
  ctx.fill(shirt);
  ctx.restore();
  ctx.clip(shirt);
  ctx.fillStyle = `hsl(${hue} 37% ${light}%)`;
  ctx.fill(shirt);
  const spacing = 35 + (index % 8) * 6;
  ctx.fillStyle = "#ffffff35";
  for (let n = 0; n < 1300; n += spacing) {
    if (index % 3 !== 0) ctx.fillRect(0, n, 1120, 11);
    if (index % 3 === 2) ctx.fillRect(n, 0, 11, 1300);
  }
  const folds = ctx.createLinearGradient(225, 170, 860, 240);
  ["#0004", "#fff2", "#0002", "#fff1", "#0000", "#0003", "#fff1", "#0004"].forEach((color, i) =>
    folds.addColorStop(i / 7, color),
  );
  ctx.fillStyle = folds;
  ctx.fill(shirt);
  ctx.strokeStyle = "#0005";
  ctx.lineWidth = 24;
  ctx.stroke(new Path2D(view === 1 ? "M419 143 Q560 237 701 143" : "M419 143 Q560 438 701 143"));
  ctx.lineWidth = 3;
  ctx.setLineDash([6, 3]);
  ctx.stroke(new Path2D("M238 1206 Q560 1256 882 1206 M200 250 L252 474 M920 250 L868 474"));
  if (view !== 1) tag(ctx, code, size, price);
  ctx.restore();
  ctx.save();
  ctx.globalAlpha = 0.07 + ((index * 7 + view) % 9) * 0.004;
  ctx.fillStyle = texture;
  ctx.fillRect(0, 0, 1120, 1400);
  ctx.restore();
}

export async function generate(progress = () => {}) {
  const ctx = surface(1120, 1400);
  const items = [];
  try {
    const texture = grain(ctx);
    if (!texture) throw new Error("合成写真を準備できませんでした。");
    for (let i = 0; i < 100; i++) {
      const code = String(i + 1).padStart(3, "0");
      const size = ["XS", "S", "M", "L", "XL"][i % 5];
      const price = 1200 + ((i * 37) % 80) * 100;
      const name = `架空 ${code}｜${i % 2 ? "長袖" : "半袖"}Tシャツ ${size}`;
      const notes = `検証用 ¥${price} ／ 正面・背面・襟・値札・裾`;
      const photos = [];
      for (let view = 0; view < frames.length; view++) {
        draw(ctx, texture, i, view, code, size, price);
        photos.push(await jpeg(ctx.canvas));
        await progress(i * frames.length + view + 1, 100 * frames.length);
      }
      items.push({ id: crypto.randomUUID(), name, notes, photos });
    }
    return items;
  } finally {
    ctx.canvas.width = 0;
  }
}
