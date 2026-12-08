import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");

const SOURCE_ICNS = path.join(REPO_ROOT, "src-tauri", "icons", "icon.icns");
const ANDROID_MAIN_DIR = path.join(
  REPO_ROOT,
  "src-tauri",
  "gen",
  "android",
  "app",
  "src",
  "main",
);
const ANDROID_RES_DIR = path.join(ANDROID_MAIN_DIR, "res");
const ANDROID_MANIFEST = path.join(ANDROID_MAIN_DIR, "AndroidManifest.xml");

/**
 * SuperWZBC 四宫格标志在 108dp Android 自适应图标画布中的几何参数。
 * 比例提取自桌面端 1024px 源图（白框 562 / 黑底 930 ≈ 60.4%），
 * 映射到 72dp 可视遮罩中对应 44dp（位于 66dp 安全圆内部，无裁切、无白边）。
 */
const ADAPTIVE_VIEWPORT = 108;
const EMBLEM = Object.freeze({
  center: 54,
  size: 44,
  outerRadius: 7.83,
  frameWidth: 5.64,
  crossWidth: 3.28,
  innerCornerRadius: 4.46,
});

const MIPMAP_SPECS = Object.freeze([
  { density: "mdpi", launcher: 48, foreground: 108 },
  { density: "hdpi", launcher: 72, foreground: 162 },
  { density: "xhdpi", launcher: 96, foreground: 216 },
  { density: "xxhdpi", launcher: 144, foreground: 324 },
  { density: "xxxhdpi", launcher: 192, foreground: 432 },
]);

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type, data) {
  const typeBuf = Buffer.from(type, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function encodeRgbaPng(width, height, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const rowOut = y * (stride + 1);
    raw[rowOut] = 0; // filter: None
    rgba.copy(raw, rowOut + 1, y * stride, (y + 1) * stride);
  }

  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    PNG_SIGNATURE,
    makePngChunk("IHDR", ihdr),
    makePngChunk("IDAT", idat),
    makePngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function decodeRgbaPng(buf) {
  if (!buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error("无效的 PNG 签名");
  }

  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idatChunks = [];

  let offset = 8;
  while (offset + 12 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString("ascii");
    const data = buf.subarray(offset + 8, offset + 8 + length);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
    } else if (type === "IDAT") {
      idatChunks.push(data);
    } else if (type === "IEND") {
      break;
    }
    offset += 12 + length;
  }

  if (bitDepth !== 8 || (colorType !== 6 && colorType !== 2)) {
    throw new Error(
      `暂不支持该 PNG 像素格式（bitDepth=${bitDepth}, colorType=${colorType}）`,
    );
  }

  const srcBpp = colorType === 6 ? 4 : 3;
  const srcStride = width * srcBpp;
  const inflated = zlib.inflateSync(Buffer.concat(idatChunks));
  const rgba = Buffer.alloc(width * height * 4);
  const prevRow = Buffer.alloc(srcStride);
  const currRow = Buffer.alloc(srcStride);

  let inPos = 0;
  for (let y = 0; y < height; y += 1) {
    const filterType = inflated[inPos++];
    inflated.copy(currRow, 0, inPos, inPos + srcStride);
    inPos += srcStride;

    if (filterType === 1) {
      for (let i = srcBpp; i < srcStride; i += 1) {
        currRow[i] = (currRow[i] + currRow[i - srcBpp]) & 0xff;
      }
    } else if (filterType === 2) {
      for (let i = 0; i < srcStride; i += 1) {
        currRow[i] = (currRow[i] + prevRow[i]) & 0xff;
      }
    } else if (filterType === 3) {
      for (let i = 0; i < srcStride; i += 1) {
        const left = i >= srcBpp ? currRow[i - srcBpp] : 0;
        const up = prevRow[i];
        currRow[i] = (currRow[i] + ((left + up) >> 1)) & 0xff;
      }
    } else if (filterType === 4) {
      for (let i = 0; i < srcStride; i += 1) {
        const left = i >= srcBpp ? currRow[i - srcBpp] : 0;
        const up = prevRow[i];
        const upLeft = i >= srcBpp ? prevRow[i - srcBpp] : 0;
        currRow[i] = (currRow[i] + paethPredictor(left, up, upLeft)) & 0xff;
      }
    } else if (filterType !== 0) {
      throw new Error(`未知 PNG 行滤波类型: ${filterType}`);
    }

    for (let x = 0; x < width; x += 1) {
      const si = x * srcBpp;
      const di = (y * width + x) * 4;
      rgba[di] = currRow[si];
      rgba[di + 1] = currRow[si + 1];
      rgba[di + 2] = currRow[si + 2];
      rgba[di + 3] = srcBpp === 4 ? currRow[si + 3] : 255;
    }

    currRow.copy(prevRow);
  }

  return { width, height, rgba };
}

function extractLargestPngFromIcns(icnsPath) {
  const data = fs.readFileSync(icnsPath);
  if (data.subarray(0, 4).toString("ascii") !== "icns") {
    throw new Error(`无效的 ICNS 文件: ${icnsPath}`);
  }

  let best = null;
  let pos = 8;
  while (pos + 8 <= data.length) {
    const size = data.readUInt32BE(pos + 4);
    if (size < 8 || pos + size > data.length) {
      break;
    }
    const payload = data.subarray(pos + 8, pos + size);
    if (payload.length >= 24 && payload.subarray(0, 8).equals(PNG_SIGNATURE)) {
      const width = payload.readUInt32BE(16);
      const height = payload.readUInt32BE(20);
      if (width === height && (!best || width > best.width)) {
        best = { width, height, pngBuffer: payload };
      }
    }
    pos += size;
  }

  if (!best) {
    throw new Error(`未能在 ${icnsPath} 中找到内嵌 PNG 源图`);
  }
  return decodeRgbaPng(best.pngBuffer);
}

/**
 * 预乘 Alpha 面积加权缩放，确保下采样边缘平滑无杂边。
 */
function resizeRgbaArea(src, dstSize) {
  const dst = Buffer.alloc(dstSize * dstSize * 4);
  const scaleX = src.width / dstSize;
  const scaleY = src.height / dstSize;

  for (let dy = 0; dy < dstSize; dy += 1) {
    const y0 = dy * scaleY;
    const y1 = (dy + 1) * scaleY;
    const iy0 = Math.floor(y0);
    const iy1 = Math.min(src.height - 1, Math.floor(y1 - 1e-9));

    for (let dx = 0; dx < dstSize; dx += 1) {
      const x0 = dx * scaleX;
      const x1 = (dx + 1) * scaleX;
      const ix0 = Math.floor(x0);
      const ix1 = Math.min(src.width - 1, Math.floor(x1 - 1e-9));

      let sumR = 0;
      let sumG = 0;
      let sumB = 0;
      let sumA = 0;
      let sumW = 0;

      for (let sy = iy0; sy <= iy1; sy += 1) {
        const wy = Math.min(sy + 1, y1) - Math.max(sy, y0);
        if (wy <= 0) continue;
        for (let sx = ix0; sx <= ix1; sx += 1) {
          const wx = Math.min(sx + 1, x1) - Math.max(sx, x0);
          if (wx <= 0) continue;
          const w = wx * wy;
          const si = (sy * src.width + sx) * 4;
          const a = src.rgba[si + 3] / 255;
          sumR += src.rgba[si] * a * w;
          sumG += src.rgba[si + 1] * a * w;
          sumB += src.rgba[si + 2] * a * w;
          sumA += a * w;
          sumW += w;
        }
      }

      const di = (dy * dstSize + dx) * 4;
      const outA = sumW > 0 ? sumA / sumW : 0;
      if (outA > 1e-6) {
        dst[di] = Math.round(Math.min(255, sumR / sumA));
        dst[di + 1] = Math.round(Math.min(255, sumG / sumA));
        dst[di + 2] = Math.round(Math.min(255, sumB / sumA));
        dst[di + 3] = Math.round(Math.min(255, outA * 255));
      }
    }
  }

  return dst;
}

function isInsideRoundedBox(dx, dy, halfSize, radius) {
  const ax = Math.abs(dx);
  const ay = Math.abs(dy);
  if (ax > halfSize || ay > halfSize) return false;
  const inner = halfSize - radius;
  if (ax <= inner || ay <= inner) return true;
  const cx = ax - inner;
  const cy = ay - inner;
  return cx * cx + cy * cy <= radius * radius;
}

/**
 * 判断位于以原点为中心的归一化坐标系内的点是否处于白色四宫格图形内。
 */
function isInsideEmblemLocal(dx, dy, scale) {
  const halfOuter = (EMBLEM.size / 2) * scale;
  const outerR = EMBLEM.outerRadius * scale;
  if (!isInsideRoundedBox(dx, dy, halfOuter, outerR)) {
    return false;
  }

  const halfCavity = (EMBLEM.size / 2 - EMBLEM.frameWidth) * scale;
  const innerR = EMBLEM.innerCornerRadius * scale;
  if (!isInsideRoundedBox(dx, dy, halfCavity, innerR)) {
    return true;
  }

  const halfBar = (EMBLEM.crossWidth / 2) * scale;
  return Math.abs(dx) <= halfBar || Math.abs(dy) <= halfBar;
}

/**
 * 8x8 超采样抗锯齿渲染 Android 自适应前景位图（108dp 透明画布 + 44dp 居中白色四宫格）。
 */
function renderForegroundBitmap(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const samples = 8;
  const invSamples = 1 / samples;
  const totalSamples = samples * samples;
  const halfCanvas = size / 2;
  const unitScale = size / ADAPTIVE_VIEWPORT;

  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      let hits = 0;
      for (let sy = 0; sy < samples; sy += 1) {
        const py = y + (sy + 0.5) * invSamples - halfCanvas;
        for (let sx = 0; sx < samples; sx += 1) {
          const px = x + (sx + 0.5) * invSamples - halfCanvas;
          if (isInsideEmblemLocal(px, py, unitScale)) {
            hits += 1;
          }
        }
      }
      if (hits > 0) {
        const di = (y * size + x) * 4;
        rgba[di] = 255;
        rgba[di + 1] = 255;
        rgba[di + 2] = 255;
        rgba[di + 3] = Math.round((hits / totalSamples) * 255);
      }
    }
  }
  return rgba;
}

/**
 * 8x8 超采样抗锯齿渲染传统圆形图标（纯黑圆底 + 居中白色四宫格）。
 */
function renderRoundLauncherBitmap(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const samples = 8;
  const invSamples = 1 / samples;
  const totalSamples = samples * samples;
  const halfCanvas = size / 2;
  const circleRadius = size * 0.46;
  const circleRadiusSq = circleRadius * circleRadius;
  // 圆形直径 92% 画布，四宫格按与桌面一致的 60.4% 视觉比例缩放（44 / 72 = 61.1%）
  const emblemScale = (size * 0.92) / 72;

  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      let bgHits = 0;
      let fgHits = 0;
      for (let sy = 0; sy < samples; sy += 1) {
        const py = y + (sy + 0.5) * invSamples - halfCanvas;
        for (let sx = 0; sx < samples; sx += 1) {
          const px = x + (sx + 0.5) * invSamples - halfCanvas;
          if (px * px + py * py <= circleRadiusSq) {
            bgHits += 1;
            if (isInsideEmblemLocal(px, py, emblemScale)) {
              fgHits += 1;
            }
          }
        }
      }
      if (bgHits > 0) {
        const di = (y * size + x) * 4;
        const whiteIntensity = Math.round((fgHits / bgHits) * 255);
        rgba[di] = whiteIntensity;
        rgba[di + 1] = whiteIntensity;
        rgba[di + 2] = whiteIntensity;
        rgba[di + 3] = Math.round((bgHits / totalSamples) * 255);
      }
    }
  }
  return rgba;
}

function fmt(n) {
  return Number(n.toFixed(2)).toString();
}

function buildEmblemVectorPathData() {
  const c = EMBLEM.center;
  const halfOuter = EMBLEM.size / 2;
  const x0 = c - halfOuter;
  const x1 = c + halfOuter;
  const y0 = c - halfOuter;
  const y1 = c + halfOuter;
  const R = EMBLEM.outerRadius;

  const cav0 = x0 + EMBLEM.frameWidth;
  const cav1 = x1 - EMBLEM.frameWidth;
  const bar0 = c - EMBLEM.crossWidth / 2;
  const bar1 = c + EMBLEM.crossWidth / 2;
  const r = EMBLEM.innerCornerRadius;

  // 外轮廓顺时针，4 个内部方格孔洞逆时针；配合 fillType="evenOdd" 在所有渲染器下均一致
  const outer = [
    `M${fmt(x0 + R)},${fmt(y0)}`,
    `H${fmt(x1 - R)}`,
    `A${fmt(R)},${fmt(R)} 0 0 1 ${fmt(x1)},${fmt(y0 + R)}`,
    `V${fmt(y1 - R)}`,
    `A${fmt(R)},${fmt(R)} 0 0 1 ${fmt(x1 - R)},${fmt(y1)}`,
    `H${fmt(x0 + R)}`,
    `A${fmt(R)},${fmt(R)} 0 0 1 ${fmt(x0)},${fmt(y1 - R)}`,
    `V${fmt(y0 + R)}`,
    `A${fmt(R)},${fmt(R)} 0 0 1 ${fmt(x0 + R)},${fmt(y0)}Z`,
  ].join("");

  const topLeftCell = [
    `M${fmt(bar0)},${fmt(cav0)}`,
    `H${fmt(cav0 + r)}`,
    `A${fmt(r)},${fmt(r)} 0 0 0 ${fmt(cav0)},${fmt(cav0 + r)}`,
    `V${fmt(bar0)}`,
    `H${fmt(bar0)}Z`,
  ].join("");

  const topRightCell = [
    `M${fmt(cav1 - r)},${fmt(cav0)}`,
    `H${fmt(bar1)}`,
    `V${fmt(bar0)}`,
    `H${fmt(cav1)}`,
    `V${fmt(cav0 + r)}`,
    `A${fmt(r)},${fmt(r)} 0 0 0 ${fmt(cav1 - r)},${fmt(cav0)}Z`,
  ].join("");

  const bottomLeftCell = [
    `M${fmt(bar0)},${fmt(bar1)}`,
    `H${fmt(cav0)}`,
    `V${fmt(cav1 - r)}`,
    `A${fmt(r)},${fmt(r)} 0 0 0 ${fmt(cav0 + r)},${fmt(cav1)}`,
    `H${fmt(bar0)}Z`,
  ].join("");

  const bottomRightCell = [
    `M${fmt(cav1)},${fmt(bar1)}`,
    `H${fmt(bar1)}`,
    `V${fmt(cav1)}`,
    `H${fmt(cav1 - r)}`,
    `A${fmt(r)},${fmt(r)} 0 0 0 ${fmt(cav1)},${fmt(cav1 - r)}Z`,
  ].join("");

  return [outer, topLeftCell, topRightCell, bottomLeftCell, bottomRightCell].join(
    " ",
  );
}

function buildBackgroundVectorXml() {
  return `<?xml version="1.0" encoding="utf-8"?>
<vector xmlns:android="http://schemas.android.com/apk/res/android"
    android:width="108dp"
    android:height="108dp"
    android:viewportWidth="108"
    android:viewportHeight="108">
    <path
        android:fillColor="#000000"
        android:pathData="M0,0h108v108h-108z" />
</vector>
`;
}

function buildEmblemVectorXml(pathData) {
  return `<?xml version="1.0" encoding="utf-8"?>
<vector xmlns:android="http://schemas.android.com/apk/res/android"
    android:width="108dp"
    android:height="108dp"
    android:viewportWidth="108"
    android:viewportHeight="108">
    <path
        android:fillColor="#FFFFFF"
        android:fillType="evenOdd"
        android:pathData="${pathData}" />
</vector>
`;
}

function buildAdaptiveIconXml() {
  return `<?xml version="1.0" encoding="utf-8"?>
<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android">
    <background android:drawable="@drawable/ic_launcher_background" />
    <foreground android:drawable="@drawable/ic_launcher_foreground" />
    <monochrome android:drawable="@drawable/ic_launcher_monochrome" />
</adaptive-icon>
`;
}

function writeFileEnsuringDir(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
}

function removeLegacyDrawableV24() {
  const v24Dir = path.join(ANDROID_RES_DIR, "drawable-v24");
  const legacyForeground = path.join(v24Dir, "ic_launcher_foreground.xml");
  if (fs.existsSync(legacyForeground)) {
    fs.unlinkSync(legacyForeground);
  }
  if (fs.existsSync(v24Dir) && fs.readdirSync(v24Dir).length === 0) {
    fs.rmdirSync(v24Dir);
  }
}

function ensureManifestRoundIcon() {
  if (!fs.existsSync(ANDROID_MANIFEST)) {
    throw new Error(`未找到 AndroidManifest.xml: ${ANDROID_MANIFEST}`);
  }
  const original = fs.readFileSync(ANDROID_MANIFEST, "utf8");
  if (original.includes("android:roundIcon=")) {
    const updated = original.replace(
      /android:roundIcon="[^"]*"/,
      'android:roundIcon="@mipmap/ic_launcher_round"',
    );
    if (updated !== original) {
      fs.writeFileSync(ANDROID_MANIFEST, updated, "utf8");
    }
    return;
  }

  const iconAttrPattern = /^([ \t]*)android:icon="@mipmap\/ic_launcher"(\r?\n)/m;
  if (!iconAttrPattern.test(original)) {
    throw new Error(
      `未在 ${ANDROID_MANIFEST} 中找到 android:icon="@mipmap/ic_launcher"，无法注入 roundIcon`,
    );
  }
  const updated = original.replace(
    iconAttrPattern,
    '$1android:icon="@mipmap/ic_launcher"$2$1android:roundIcon="@mipmap/ic_launcher_round"$2',
  );
  fs.writeFileSync(ANDROID_MANIFEST, updated, "utf8");
}

function main() {
  if (!fs.existsSync(ANDROID_RES_DIR)) {
    console.error(
      `未检测到 Android 工程资源目录 (${ANDROID_RES_DIR})，请先执行 npx tauri android init`,
    );
    process.exit(1);
  }
  if (!fs.existsSync(SOURCE_ICNS)) {
    console.error(`未找到桌面图标源文件: ${SOURCE_ICNS}`);
    process.exit(1);
  }

  const desktopIcon = extractLargestPngFromIcns(SOURCE_ICNS);

  // 1. 写入 Android 自适应图标矢量图层（背景、前景、Android 13+ 单色主题）
  const emblemPath = buildEmblemVectorPathData();
  const drawableDir = path.join(ANDROID_RES_DIR, "drawable");
  writeFileEnsuringDir(
    path.join(drawableDir, "ic_launcher_background.xml"),
    buildBackgroundVectorXml(),
  );
  writeFileEnsuringDir(
    path.join(drawableDir, "ic_launcher_foreground.xml"),
    buildEmblemVectorXml(emblemPath),
  );
  writeFileEnsuringDir(
    path.join(drawableDir, "ic_launcher_monochrome.xml"),
    buildEmblemVectorXml(emblemPath),
  );
  removeLegacyDrawableV24();

  // 2. 写入 API 26+ 自适应图标入口（含标准图标与圆形图标）
  const anydpiDir = path.join(ANDROID_RES_DIR, "mipmap-anydpi-v26");
  const adaptiveXml = buildAdaptiveIconXml();
  writeFileEnsuringDir(path.join(anydpiDir, "ic_launcher.xml"), adaptiveXml);
  writeFileEnsuringDir(
    path.join(anydpiDir, "ic_launcher_round.xml"),
    adaptiveXml,
  );

  // 3. 覆盖全密度传统位图与前景位图（兼容 API 24-25 及 APK 安装器图标预览）
  for (const spec of MIPMAP_SPECS) {
    const dir = path.join(ANDROID_RES_DIR, `mipmap-${spec.density}`);

    const launcherRgba = resizeRgbaArea(desktopIcon, spec.launcher);
    writeFileEnsuringDir(
      path.join(dir, "ic_launcher.png"),
      encodeRgbaPng(spec.launcher, spec.launcher, launcherRgba),
    );

    const roundRgba = renderRoundLauncherBitmap(spec.launcher);
    writeFileEnsuringDir(
      path.join(dir, "ic_launcher_round.png"),
      encodeRgbaPng(spec.launcher, spec.launcher, roundRgba),
    );

    const fgRgba = renderForegroundBitmap(spec.foreground);
    writeFileEnsuringDir(
      path.join(dir, "ic_launcher_foreground.png"),
      encodeRgbaPng(spec.foreground, spec.foreground, fgRgba),
    );
  }

  // 4. 在 AndroidManifest.xml 中启用 roundIcon
  ensureManifestRoundIcon();

  console.log(
    `已同步 SuperWZBC Android 图标（自适应矢量 + 单色主题 + ${MIPMAP_SPECS.length} 套密度位图，源图 ${desktopIcon.width}x${desktopIcon.height}）。`,
  );
}

main();
