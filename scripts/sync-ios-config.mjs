import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");

const SOURCE_ICNS = path.join(REPO_ROOT, "src-tauri", "icons", "icon.icns");
const DEFAULT_APPLE_DIR = path.join(REPO_ROOT, "src-tauri", "gen", "apple");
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

/**
 * 编码 8-bit 纯不透明 RGB PNG（colorType = 2，不含 Alpha 通道），满足 iOS AppIcon 规范。
 */
function encodeOpaqueRgbPng(width, height, rgba, bgR = 0, bgG = 0, bgB = 0) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB (no alpha)
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 3;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const rowOut = y * (stride + 1);
    raw[rowOut] = 0; // filter: None
    for (let x = 0; x < width; x += 1) {
      const si = (y * width + x) * 4;
      const a = rgba[si + 3] / 255;
      const invA = 1 - a;
      const di = rowOut + 1 + x * 3;
      raw[di] = Math.round(rgba[si] * a + bgR * invA);
      raw[di + 1] = Math.round(rgba[si + 1] * a + bgG * invA);
      raw[di + 2] = Math.round(rgba[si + 2] * a + bgB * invA);
    }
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

function resizeRgbaArea(src, dstSize) {
  if (src.width === dstSize && src.height === dstSize) {
    return src.rgba;
  }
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

/**
 * 在 XML Plist 根 <dict> 中安全移除指定顶层 key 及其嵌套值块（支持 nested dict / array / primitive）。
 */
function removeTopLevelPlistKey(xml, keyName) {
  const rootDictOpen = xml.indexOf("<dict>");
  const rootDictClose = xml.lastIndexOf("</dict>");
  if (rootDictOpen < 0 || rootDictClose <= rootDictOpen) {
    throw new Error("Info.plist 缺少有效的根 <dict> 结构");
  }

  const head = xml.slice(0, rootDictOpen + "<dict>".length);
  const body = xml.slice(rootDictOpen + "<dict>".length, rootDictClose);
  const tail = xml.slice(rootDictClose);

  const tokenRe = /<(\/?)([a-zA-Z]+)([^>]*?)(\/?)>/g;
  let depth = 0;
  let match;
  let keyStart = -1;
  let expectingValue = false;
  let valueDepth = 0;
  let removeRange = null;

  while ((match = tokenRe.exec(body)) !== null) {
    const isClosing = match[1] === "/";
    const tag = match[2];
    const isSelfClosing = match[4] === "/";
    const startIdx = match.index;
    const endIdx = tokenRe.lastIndex;

    if (expectingValue) {
      if (isSelfClosing) {
        if (valueDepth === 0) {
          removeRange = [keyStart, endIdx];
          break;
        }
      } else if (!isClosing) {
        valueDepth += 1;
      } else {
        valueDepth -= 1;
        if (valueDepth <= 0) {
          removeRange = [keyStart, endIdx];
          break;
        }
      }
      continue;
    }

    if (depth === 0 && !isClosing && !isSelfClosing && tag === "key") {
      const closeTagIdx = body.indexOf("</key>", endIdx);
      if (closeTagIdx < 0) break;
      const foundKey = body.slice(endIdx, closeTagIdx).trim();
      tokenRe.lastIndex = closeTagIdx + "</key>".length;
      if (foundKey === keyName) {
        // 向前吞掉同一行前导空白
        let lineStart = startIdx;
        while (lineStart > 0 && (body[lineStart - 1] === " " || body[lineStart - 1] === "\t")) {
          lineStart -= 1;
        }
        keyStart = lineStart;
        expectingValue = true;
        valueDepth = 0;
      }
      continue;
    }

    if (!isSelfClosing) {
      if (isClosing) {
        depth = Math.max(0, depth - 1);
      } else {
        depth += 1;
      }
    }
  }

  if (!removeRange) {
    return xml;
  }

  let [from, to] = removeRange;
  if (body[to] === "\r") to += 1;
  if (body[to] === "\n") to += 1;
  const updatedBody = body.slice(0, from) + body.slice(to);
  return head + updatedBody + tail;
}

function upsertTopLevelPlistEntry(xml, keyName, valueXmlBlock) {
  const cleaned = removeTopLevelPlistKey(xml, keyName);
  const rootDictClose = cleaned.lastIndexOf("</dict>");
  if (rootDictClose < 0) {
    throw new Error("Info.plist 缺少闭合 </dict>");
  }
  const entry = `\t<key>${keyName}</key>\n${valueXmlBlock}\n`;
  const before = cleaned.slice(0, rootDictClose);
  const needsNewline = before.length > 0 && !before.endsWith("\n");
  return `${before}${needsNewline ? "\n" : ""}${entry}${cleaned.slice(rootDictClose)}`;
}

function locateIosInfoPlist(appleDir) {
  const entries = fs.readdirSync(appleDir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isDirectory() && entry.name.endsWith("_iOS")) {
      const candidate = path.join(appleDir, entry.name, "Info.plist");
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
  }
  const direct = path.join(appleDir, "Info.plist");
  if (fs.existsSync(direct)) {
    return direct;
  }
  throw new Error(`未在 ${appleDir} 下找到 *_iOS/Info.plist，请先执行 npx tauri ios init`);
}

function syncInfoPlist(appleDir) {
  const plistPath = locateIosInfoPlist(appleDir);
  let xml = fs.readFileSync(plistPath, "utf8");

  xml = upsertTopLevelPlistEntry(xml, "CFBundleDisplayName", "\t<string>SuperWZBC</string>");
  xml = upsertTopLevelPlistEntry(xml, "ITSAppUsesNonExemptEncryption", "\t<false/>");
  xml = upsertTopLevelPlistEntry(
    xml,
    "NSAppTransportSecurity",
    [
      "\t<dict>",
      "\t\t<key>NSAllowsArbitraryLoads</key>",
      "\t\t<false/>",
      "\t\t<key>NSExceptionDomains</key>",
      "\t\t<dict>",
      "\t\t\t<key>qd.wzbc.edu.cn</key>",
      "\t\t\t<dict>",
      "\t\t\t\t<key>NSExceptionAllowsInsecureHTTPLoads</key>",
      "\t\t\t\t<true/>",
      "\t\t\t\t<key>NSIncludesSubdomains</key>",
      "\t\t\t\t<false/>",
      "\t\t\t</dict>",
      "\t\t</dict>",
      "\t</dict>",
    ].join("\n"),
  );
  xml = upsertTopLevelPlistEntry(
    xml,
    "LSApplicationQueriesSchemes",
    [
      "\t<array>",
      "\t\t<string>weixin</string>",
      "\t\t<string>wechat</string>",
      "\t\t<string>wxwork</string>",
      "\t\t<string>dingtalk</string>",
      "\t\t<string>chaoxing</string>",
      "\t\t<string>sidestore</string>",
      "\t\t<string>altstore</string>",
      "\t</array>",
    ].join("\n"),
  );

  fs.writeFileSync(plistPath, xml, "utf8");
  return plistPath;
}

function parseIconSlotPixels(imageEntry) {
  const sizeStr = String(imageEntry.size || "").trim();
  const scaleStr = String(imageEntry.scale || "1x").trim();
  const baseMatch = /^(\d+(?:\.\d+)?)x(\d+(?:\.\d+)?)$/.exec(sizeStr);
  const scaleMatch = /^(\d+(?:\.\d+)?)x$/.exec(scaleStr);
  if (!baseMatch) return 1024;
  const base = Number(baseMatch[1]);
  const scale = scaleMatch ? Number(scaleMatch[1]) : 1;
  const px = Math.round(base * scale);
  return px > 0 ? px : 1024;
}

function syncAppIcons(appleDir, sourceIcon) {
  const appIconDir = path.join(appleDir, "Assets.xcassets", "AppIcon.appiconset");
  fs.mkdirSync(appIconDir, { recursive: true });
  const contentsPath = path.join(appIconDir, "Contents.json");

  let writtenCount = 0;
  const cacheBySize = new Map();
  const getOpaquePngForSize = (px) => {
    if (!cacheBySize.has(px)) {
      const resized = resizeRgbaArea(sourceIcon, px);
      cacheBySize.set(px, encodeOpaqueRgbPng(px, px, resized, 0, 0, 0));
    }
    return cacheBySize.get(px);
  };

  if (fs.existsSync(contentsPath)) {
    const parsed = JSON.parse(fs.readFileSync(contentsPath, "utf8"));
    const images = Array.isArray(parsed.images) ? parsed.images : [];
    const seenFiles = new Set();

    for (const entry of images) {
      if (!entry || typeof entry !== "object") continue;
      const px = parseIconSlotPixels(entry);
      const filename =
        typeof entry.filename === "string" && entry.filename.trim()
          ? entry.filename.trim()
          : `AppIcon-${px}.png`;
      entry.filename = filename;
      if (!seenFiles.has(filename)) {
        fs.writeFileSync(path.join(appIconDir, filename), getOpaquePngForSize(px));
        seenFiles.add(filename);
        writtenCount += 1;
      }
    }

    if (writtenCount > 0) {
      fs.writeFileSync(contentsPath, `${JSON.stringify(parsed, null, 2)}\n`, "utf8");
      return { appIconDir, writtenCount };
    }
  }

  const universalFile = "AppIcon-1024.png";
  fs.writeFileSync(path.join(appIconDir, universalFile), getOpaquePngForSize(1024));
  const fallbackContents = {
    images: [
      {
        filename: universalFile,
        idiom: "universal",
        platform: "ios",
        size: "1024x1024",
      },
    ],
    info: {
      author: "xcode",
      version: 1,
    },
  };
  fs.writeFileSync(contentsPath, `${JSON.stringify(fallbackContents, null, 2)}\n`, "utf8");
  return { appIconDir, writtenCount: 1 };
}

function syncLaunchScreen(appleDir) {
  const candidates = [path.join(appleDir, "LaunchScreen.storyboard")];
  for (const entry of fs.readdirSync(appleDir, { withFileTypes: true })) {
    if (entry.isDirectory() && entry.name.endsWith("_iOS")) {
      candidates.push(path.join(appleDir, entry.name, "LaunchScreen.storyboard"));
    }
  }

  for (const filePath of candidates) {
    if (!fs.existsSync(filePath)) continue;
    const original = fs.readFileSync(filePath, "utf8");
    const updated = original.replace(
      /<color\s+key="backgroundColor"[^>]*\/>/g,
      '<color key="backgroundColor" systemColor="systemBackgroundColor"/>',
    );
    if (updated !== original) {
      fs.writeFileSync(filePath, updated, "utf8");
      return filePath;
    }
  }
  return null;
}

function parseCliAppleDir(argv) {
  const idx = argv.indexOf("--apple-dir");
  if (idx >= 0 && argv[idx + 1]) {
    return path.resolve(argv[idx + 1]);
  }
  return DEFAULT_APPLE_DIR;
}

function main() {
  const appleDir = parseCliAppleDir(process.argv.slice(2));
  if (!fs.existsSync(appleDir)) {
    console.error(
      `未检测到 iOS 工程目录 (${appleDir})，请先在 macOS / GitHub Actions 上执行 npx tauri ios init --ci`,
    );
    process.exit(1);
  }
  if (!fs.existsSync(SOURCE_ICNS)) {
    console.error(`未找到桌面图标源文件: ${SOURCE_ICNS}`);
    process.exit(1);
  }

  const plistPath = syncInfoPlist(appleDir);
  const sourceIcon = extractLargestPngFromIcns(SOURCE_ICNS);
  const iconRes = syncAppIcons(appleDir, sourceIcon);
  const launchScreenPath = syncLaunchScreen(appleDir);

  console.log(
    `已同步 SuperWZBC iOS 工程配置：Info.plist=${plistPath}，无透明 RGB 图标=${iconRes.writtenCount} 张（源图 ${sourceIcon.width}x${sourceIcon.height}）${launchScreenPath ? `，LaunchScreen=${launchScreenPath}` : ""}。`,
  );
}

main();
