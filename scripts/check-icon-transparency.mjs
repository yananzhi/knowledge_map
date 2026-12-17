/**
 * 检查 icon.png 是否有透明像素，以及白色背景像素的占比
 * 正确处理所有 PNG filter 类型
 * 用法: node scripts/check-icon-transparency.mjs [png路径]
 */
import fs from 'fs';
import zlib from 'zlib';

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

const iconPath = process.argv[2] || 'packages/electron/build/icon.png';

if (!fs.existsSync(iconPath)) {
  console.error(`文件不存在: ${iconPath}`);
  process.exit(1);
}

const buf = fs.readFileSync(iconPath);

if (buf.slice(0, 8).toString('hex') !== '89504e470d0a1a0a') {
  console.error('不是有效的 PNG 文件');
  process.exit(1);
}

let offset = 8;
let width = 0, height = 0, bitDepth = 0, colorType = 0;
let ihdrFound = false;
const idatChunks = [];

while (offset < buf.length) {
  const length = buf.readUInt32BE(offset);
  const type = buf.slice(offset + 4, offset + 8).toString('ascii');
  const data = buf.slice(offset + 8, offset + 8 + length);

  if (type === 'IHDR') {
    ihdrFound = true;
    width = data.readUInt32BE(0);
    height = data.readUInt32BE(4);
    bitDepth = data[8];
    colorType = data[9];
  } else if (type === 'IDAT') {
    idatChunks.push(data);
  } else if (type === 'IEND') {
    break;
  }

  offset += 12 + length;
}

if (!ihdrFound) {
  console.error('未找到 IHDR chunk');
  process.exit(1);
}

const hasAlpha = (colorType === 4 || colorType === 6);
const channels = colorType === 2 ? 3 : colorType === 6 ? 4 : colorType === 0 ? 1 : 2;

console.log(`=== PNG 图标信息 ===`);
console.log(`文件: ${iconPath}`);
console.log(`尺寸: ${width} x ${height}`);
console.log(`位深: ${bitDepth}`);
console.log(`颜色类型: ${colorType} (${colorType === 2 ? 'RGB' : colorType === 6 ? 'RGBA' : colorType === 0 ? 'Grayscale' : 'Grayscale+Alpha'})`);
console.log(`是否有Alpha通道: ${hasAlpha ? '✅ 是' : '❌ 否'}`);

if (!hasAlpha) {
  console.log(`\n⚠️  此图标没有Alpha通道，不可能有透明像素！`);
  console.log(`   Windows exe 图标需要透明背景时，PNG 必须是 RGBA 格式。`);
  process.exit(0);
}

// 解压 IDAT 数据
const compressed = Buffer.concat(idatChunks);
const raw = zlib.inflateSync(compressed);

// 正确处理 PNG filter，还原真实像素数据
const bpp = channels;
const stride = 1 + width * bpp;
const pixels = Buffer.alloc(height * width * bpp);
const prevLine = Buffer.alloc(width * bpp);

for (let y = 0; y < height; y++) {
  const rowStart = y * stride;
  const filterType = raw[rowStart];
  const curLine = pixels.slice(y * width * bpp, (y + 1) * width * bpp);

  for (let x = 0; x < width; x++) {
    const px = x * bpp;
    const rawPx = rowStart + 1 + px;

    for (let c = 0; c < bpp; c++) {
      const rawByte = raw[rawPx + c];
      const left = x > 0 ? curLine[px - bpp + c] : 0;
      const up = y > 0 ? prevLine[px + c] : 0;
      const upLeft = (x > 0 && y > 0) ? prevLine[px - bpp + c] : 0;

      let val;
      switch (filterType) {
        case 0: val = rawByte; break;
        case 1: val = (rawByte + left) & 0xFF; break;
        case 2: val = (rawByte + up) & 0xFF; break;
        case 3: val = (rawByte + ((left + up) >> 1)) & 0xFF; break;
        case 4: val = (rawByte + paeth(left, up, upLeft)) & 0xFF; break;
        default:
          console.error(`未知的 filter 类型: ${filterType} (行 ${y})`);
          process.exit(1);
      }
      curLine[px + c] = val;
    }
  }

  curLine.copy(prevLine);
}

// 统计像素
let transparentCount = 0;
let semiTransparentCount = 0;
let whiteOpaqueCount = 0;
let nearWhiteOpaqueCount = 0;
let nonWhiteOpaqueCount = 0;
const totalPixels = width * height;

// 收集问题像素坐标
const whitePixels = [];
const semiPixels = [];

for (let y = 0; y < height; y++) {
  for (let x = 0; x < width; x++) {
    const i = y * width + x;
    const px = i * bpp;
    const r = pixels[px];
    const g = pixels[px + 1];
    const b = pixels[px + 2];
    const a = bpp === 4 ? pixels[px + 3] : 255;

    if (a === 0) {
      transparentCount++;
    } else if (a < 255) {
      semiTransparentCount++;
      if (semiPixels.length < 20) {
        semiPixels.push({ x, y, r, g, b, a });
      }
    } else {
      if (r === 255 && g === 255 && b === 255) {
        whiteOpaqueCount++;
        if (whitePixels.length < 20) {
          whitePixels.push({ x, y });
        }
      } else if (r >= 240 && g >= 240 && b >= 240) {
        nearWhiteOpaqueCount++;
      } else {
        nonWhiteOpaqueCount++;
      }
    }
  }
}

console.log(`\n=== 像素统计 (共 ${totalPixels.toLocaleString()} 像素) ===`);
console.log(`完全透明 (alpha=0):           ${transparentCount.toLocaleString()} (${(transparentCount/totalPixels*100).toFixed(1)}%)`);
console.log(`半透明 (0<alpha<255):         ${semiTransparentCount.toLocaleString()} (${(semiTransparentCount/totalPixels*100).toFixed(1)}%)`);
console.log(`不透明白色 (RGB=255,255,255): ${whiteOpaqueCount.toLocaleString()} (${(whiteOpaqueCount/totalPixels*100).toFixed(1)}%)`);
console.log(`不透明近白色 (RGB≥240):       ${nearWhiteOpaqueCount.toLocaleString()} (${(nearWhiteOpaqueCount/totalPixels*100).toFixed(1)}%)`);
console.log(`不透明非白色:                 ${nonWhiteOpaqueCount.toLocaleString()} (${(nonWhiteOpaqueCount/totalPixels*100).toFixed(1)}%)`);

if (whiteOpaqueCount > 0 || nearWhiteOpaqueCount > 0) {
  console.log(`\n⚠️  发现 ${whiteOpaqueCount + nearWhiteOpaqueCount} 个不透明(近)白色像素！这些在 Windows 任务栏/桌面可能显示为白色方块。`);
  console.log(`   建议: 用图片编辑器检查这些像素是否是背景残留，如果是请将它们设为透明后重新打包。`);
} else if (transparentCount > 0 || semiTransparentCount > 0) {
  console.log(`\n✅ 图标有透明区域，没有不透明白色背景。`);
} else {
  console.log(`\n⚠️  图标没有任何透明像素，整个图片都是不透明的。`);
}

if (semiPixels.length > 0) {
  console.log(`\n=== 半透明像素详情 (前${semiPixels.length}个) ===`);
  for (const p of semiPixels) {
    console.log(`  (${p.x},${p.y}) RGBA=(${p.r},${p.g},${p.b},${p.a})`);
  }
}

if (whitePixels.length > 0) {
  console.log(`\n=== 不透明白色像素详情 (前${whitePixels.length}个) ===`);
  for (const p of whitePixels) {
    console.log(`  (${p.x},${p.y}) RGBA=(255,255,255,255)`);
  }
}