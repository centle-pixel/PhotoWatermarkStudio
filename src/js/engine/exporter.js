// Streaming 1-by-1 full-resolution batch exporter
// Supports File System Access API folder write + automatic zero-dependency ZIP fallback,
// binary-search volume cap compression, duplicate _1 naming, EXIF policy & 导出清单.csv.

import { injectSafeExifJpeg } from './exif.js';
import { createZipBlob } from './zip.js';
import { computeCropRect, isMobileViewport } from '../state.js';

const FORMAT_SPECS = {
  jpeg: { mime: 'image/jpeg', ext: 'jpg', lossy: true, label: 'JPEG' },
  png:  { mime: 'image/png',  ext: 'png', lossy: false, label: 'PNG' },
  webp: { mime: 'image/webp', ext: 'webp', lossy: true, label: 'WebP' },
  avif: { mime: 'image/avif', ext: 'avif', lossy: true, label: 'AVIF' },
};

function canvasToBlob(canvas, mime, quality) {
  return new Promise((res) => canvas.toBlob(res, mime, quality));
}

async function encodeWithCap(canvas, spec, maxKB) {
  let actualSpec = spec;
  let fallbackNotice = '';
  const initialQuality = spec.lossy ? (maxKB > 0 ? 0.92 : 0.93) : undefined;
  let best = await canvasToBlob(canvas, actualSpec.mime, initialQuality);

  // Detect browsers that silently fall back (e.g., to image/png) or return null when AVIF/WebP encoding isn't supported
  if (actualSpec.mime === 'image/avif' && (!best || best.type !== 'image/avif')) {
    actualSpec = FORMAT_SPECS.webp;
    best = await canvasToBlob(canvas, actualSpec.mime, maxKB > 0 ? 0.92 : 0.93);
    if (!best || best.type !== 'image/webp') {
      actualSpec = FORMAT_SPECS.jpeg;
      fallbackNotice = '当前浏览器不支持 AVIF/WebP 编码，已自动改用 JPEG 导出';
      best = await canvasToBlob(canvas, actualSpec.mime, maxKB > 0 ? 0.92 : 0.93);
    } else {
      fallbackNotice = '当前浏览器不支持 AVIF 编码，已自动改用 WebP 导出';
    }
  } else if (actualSpec.mime === 'image/webp' && (!best || best.type !== 'image/webp')) {
    actualSpec = FORMAT_SPECS.jpeg;
    fallbackNotice = '当前浏览器不支持 WebP 编码，已自动改用 JPEG 导出';
    best = await canvasToBlob(canvas, actualSpec.mime, maxKB > 0 ? 0.92 : 0.93);
  }

  if (!maxKB || maxKB <= 0) {
    return {
      blob: best,
      width: canvas.width,
      height: canvas.height,
      ext: actualSpec.ext,
      mime: actualSpec.mime,
      label: actualSpec.label,
      fallbackNotice,
    };
  }

  const limitBytes = maxKB * 1024;
  if (best && best.size <= limitBytes) {
    return {
      blob: best,
      width: canvas.width,
      height: canvas.height,
      ext: actualSpec.ext,
      mime: actualSpec.mime,
      label: actualSpec.label,
      fallbackNotice,
    };
  }

  // Quality binary search only applies to lossy encoders (JPEG / WebP / AVIF)
  if (actualSpec.lossy) {
    let lo = 0.42, hi = 0.96;
    for (let i = 0; i < 6; i++) {
      const mid = (lo + hi) * 0.5;
      const candidate = await canvasToBlob(canvas, actualSpec.mime, mid);
      if (!candidate) break;
      if (candidate.size <= limitBytes) {
        best = candidate;
        lo = mid;
      } else {
        hi = mid;
      }
    }
    if (best && best.size <= limitBytes) {
      return {
        blob: best,
        width: canvas.width,
        height: canvas.height,
        ext: actualSpec.ext,
        mime: actualSpec.mime,
        label: actualSpec.label,
        fallbackNotice,
      };
    }
  }

  // Proportional downscale fallback (primary volume control for lossless PNG, fallback for lossy formats)
  let scale = 0.85;
  let lastW = canvas.width;
  let lastH = canvas.height;
  const downQuality = actualSpec.lossy ? 0.82 : undefined;
  while (scale >= 0.35) {
    const sc = document.createElement('canvas');
    sc.width = Math.max(320, Math.round(canvas.width * scale));
    sc.height = Math.max(320, Math.round(canvas.height * scale));
    sc.getContext('2d').drawImage(canvas, 0, 0, sc.width, sc.height);
    const b = await canvasToBlob(sc, actualSpec.mime, downQuality);
    lastW = sc.width;
    lastH = sc.height;
    sc.width = 0;
    sc.height = 0;
    if (b && (b.size <= limitBytes || scale <= 0.38)) {
      return {
        blob: b,
        width: lastW,
        height: lastH,
        ext: actualSpec.ext,
        mime: actualSpec.mime,
        label: actualSpec.label,
        fallbackNotice,
      };
    }
    scale -= 0.15;
  }
  return {
    blob: best,
    width: lastW,
    height: lastH,
    ext: actualSpec.ext,
    mime: actualSpec.mime,
    label: actualSpec.label,
    fallbackNotice,
  };
}

function uniqueName(rawName, ext, usedSet) {
  const base = rawName.replace(/\.[^.]+$/, '');
  let candidate = `${base}.${ext}`;
  let idx = 1;
  while (usedSet.has(candidate.toLowerCase())) {
    candidate = `${base}_${idx}.${ext}`;
    idx++;
  }
  usedSet.add(candidate.toLowerCase());
  return candidate;
}

function triggerBlobDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4500);
}

function triggerZipDownload(entries, filename) {
  triggerBlobDownload(createZipBlob(entries), filename);
}

function csvEsc(v) {
  let s = String(v == null ? '' : v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

async function saveDesktopFile(dir, name, bytes, autoUnique = true) {
  const token = typeof location !== 'undefined' ? (new URLSearchParams(location.search).get('token') || '') : '';
  const url = `/__save_file?dir=${encodeURIComponent(dir)}&name=${encodeURIComponent(name)}&unique=${autoUnique ? '1' : '0'}`;
  const headers = { 'Content-Type': 'application/octet-stream' };
  if (token) headers['X-SII-Token'] = token;
  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: bytes,
  });
  if (!res.ok) throw new Error(`写入文件失败: ${name} (${res.status})`);
  return await res.json().catch(() => ({ ok: true, name }));
}

export async function runBatchExport({
  photos,
  gpuEngine,
  watermarkEngine,
  wmConfig,
  getPhotoRenderState,
  curveRGBA,
  lut2D,
  lutSize = 33,
  lutStrength,
  recipeName,
  format = 'jpeg',
  maxEdge = 0,
  maxKB = 0,
  exifMode = 'whitelist',
  preferFolder = false,
  destMode = null,
  desktopDir = null,
  cachedDirHandle = null,
  onProgress,
  abortSignal,
}) {
  if (!photos.length) return { exported: 0, mode: 'none' };
  const effectiveDest = destMode || (preferFolder ? 'folder' : 'zip');
  let dirHandle = cachedDirHandle || null;
  const useDesktopDir = effectiveDest === 'desktop-folder' && !!desktopDir;

  if (!useDesktopDir && effectiveDest === 'folder' && !dirHandle && typeof window.showDirectoryPicker === 'function') {
    try {
      dirHandle = await window.showDirectoryPicker({ mode: 'readwrite' });
    } catch {
      dirHandle = null; // Fallback cleanly to direct file / ZIP download
    }
  }

  const isMob = isMobileViewport();
  const BATCH_CHUNK = 15;
  const spec = FORMAT_SPECS[format] || FORMAT_SPECS.jpeg;
  const usedNames = new Set();
  const zipEntries = [];
  const shareFiles = [];
  const csvHeader = '文件名,格式,原尺寸,输出尺寸,体积KB,水印,配方,EXIF';
  const csvRows = [csvHeader];
  const dateStr = new Date().toISOString().slice(0, 10);
  let partIdx = 1;
  let exported = 0;
  let fallbackNotice = '';
  const failed = [];

  // Reuse ONE offscreen WebGL2 export context across the entire batch (no driver churn on 200-400 photos)
  const session = gpuEngine.createExportSession();
  try {
    for (let i = 0; i < photos.length; i++) {
      if (abortSignal?.aborted) break;
      const p = photos[i];
      if (onProgress) onProgress(i, photos.length, p.name);

      let canvas = null;
      let bmp = null;
      try {
        const srcBlob = p.file || (await fetch(p.src).then((r) => r.blob()));
        bmp = await createImageBitmap(srcBlob, { imageOrientation: 'from-image' }).catch(() => createImageBitmap(srcBlob));
        const origSize = `${bmp.width}x${bmp.height}`;

        const { tone, autoEvDelta, autoWarmDelta, cropRatio, cropRect, isOverridden, skipWm } = getPhotoRenderState(p);
        canvas = session.render(bmp, tone, curveRGBA, lut2D, lutSize, lutStrength, autoEvDelta, autoWarmDelta, maxEdge);
        bmp.close();
        bmp = null;

        // Real free or aspect-ratio crop before watermarking so watermark lands inside cropped frame
        const rect = computeCropRect(canvas.width, canvas.height, cropRatio, cropRect);
        if (rect.x > 0.001 || rect.y > 0.001 || rect.w < 0.999 || rect.h < 0.999) {
          const sx = Math.max(0, Math.min(canvas.width - 1, Math.round(canvas.width * rect.x)));
          const sy = Math.max(0, Math.min(canvas.height - 1, Math.round(canvas.height * rect.y)));
          const cw = Math.min(canvas.width - sx, Math.max(32, Math.round(canvas.width * rect.w)));
          const ch = Math.min(canvas.height - sy, Math.max(32, Math.round(canvas.height * rect.h)));
          const cropped = document.createElement('canvas');
          cropped.width = cw;
          cropped.height = ch;
          cropped.getContext('2d').drawImage(canvas, sx, sy, cw, ch, 0, 0, cw, ch);
          canvas.width = 0; canvas.height = 0;
          canvas = cropped;
        }

        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        const wmRes = watermarkEngine.composite(ctx, canvas.width, canvas.height, wmConfig, skipWm);
        const encoded = await encodeWithCap(canvas, spec, maxKB);
        if (encoded.fallbackNotice) fallbackNotice = encoded.fallbackNotice;
        let bytes = new Uint8Array(await encoded.blob.arrayBuffer());
        if (encoded.mime === 'image/jpeg') {
          bytes = injectSafeExifJpeg(bytes, p.exif, exifMode);
        }

        let outName = uniqueName(p.name, encoded.ext, usedNames);
        if (useDesktopDir) {
          const saved = await saveDesktopFile(desktopDir, outName, bytes, true);
          if (saved?.name) outName = saved.name;
        } else if (dirHandle) {
          const fh = await dirHandle.getFileHandle(outName, { create: true });
          const wr = await fh.createWritable();
          await wr.write(bytes);
          await wr.close();
        } else if (effectiveDest === 'share') {
          shareFiles.push(new File([bytes], outName, { type: encoded.mime }));
          zipEntries.push({ name: outName, data: bytes });
        } else {
          zipEntries.push({ name: outName, data: bytes });
          if (photos.length === 1) {
            shareFiles.push(new File([bytes], outName, { type: encoded.mime }));
          }
        }

        const wmLabel = wmRes.visible ? (wmRes.usedWhite ? '白' : '黑') : '无';
        const exifLabel = exifMode === 'strip' ? '全剥离' : exifMode === 'copyright' ? '仅版权' : '安全白名单';
        const recipeLabel = isOverridden ? `${recipeName}（单张微调）` : recipeName;
        csvRows.push([outName, encoded.label, origSize, `${encoded.width}x${encoded.height}`, (bytes.byteLength / 1024).toFixed(1), wmLabel, recipeLabel, exifLabel].map(csvEsc).join(','));
        exported++;
      } catch (err) {
        const msg = err?.message || String(err);
        failed.push({ name: p.name, error: msg });
        csvRows.push([p.name, 'FAIL', '-', '-', '0', '-', '-', msg].map(csvEsc).join(','));
      } finally {
        if (bmp) { try { bmp.close(); } catch {} }
        if (canvas) { canvas.width = 0; canvas.height = 0; }
      }

      // Chunked ZIP flush to prevent mobile browser OOM on large rolls
      if (effectiveDest === 'batch-zip' && zipEntries.length >= BATCH_CHUNK && i < photos.length - 1) {
        const partCsv = new TextEncoder().encode('\uFEFF' + csvRows.join('\r\n'));
        zipEntries.push({ name: `导出清单_part${partIdx}.csv`, data: partCsv });
        triggerZipDownload(zipEntries, `SII_LAB_Export_${dateStr}_part${partIdx}.zip`);
        zipEntries.length = 0;
        csvRows.length = 0;
        csvRows.push(csvHeader);
        partIdx++;
        await new Promise((r) => setTimeout(r, 120));
      } else if (isMob) {
        await new Promise((r) => setTimeout(r, 20));
      }
    }
  } finally {
    session.dispose();
  }

  // Native mobile Web Share API (saves directly to iPhone Photos / Android Gallery)
  if (effectiveDest === 'share' && shareFiles.length > 0) {
    const canShare = typeof navigator.share === 'function' &&
      typeof navigator.canShare === 'function' &&
      shareFiles.length <= BATCH_CHUNK &&
      navigator.canShare({ files: shareFiles });
    if (canShare) {
      try {
        await navigator.share({ files: shareFiles, title: 'SII LAB M-5.1 成片' });
        if (onProgress) onProgress(exported, photos.length, '完成');
        return { exported, mode: 'share', fallbackNotice };
      } catch (err) {
        if (err?.name === 'AbortError') {
          if (onProgress) onProgress(exported, photos.length, '已取消分享');
          return { exported, mode: 'share-cancelled', fallbackNotice };
        }
      }
    } else if (shareFiles.length > BATCH_CHUNK) {
      fallbackNotice = `超过 ${BATCH_CHUNK} 张已自动改为 ZIP 打包下载`;
    } else {
      fallbackNotice = fallbackNotice
        ? `${fallbackNotice}；当前环境不支持直存相册，已改用 ZIP`
        : '当前环境不支持直存相册，已改用 ZIP 下载';
    }
  }

  // Write UTF-8 BOM manifest CSV (or direct single-image download when exporting 1 photo)
  const csvBytes = new TextEncoder().encode('\uFEFF' + csvRows.join('\r\n'));
  if (useDesktopDir) {
    await saveDesktopFile(desktopDir, '导出清单.csv', csvBytes, false);
    if (onProgress) onProgress(exported, photos.length, '完成');
    return { exported, failed, mode: 'desktop-folder', outDir: desktopDir, fallbackNotice };
  } else if (dirHandle) {
    const cfh = await dirHandle.getFileHandle('导出清单.csv', { create: true });
    const cwr = await cfh.createWritable();
    await cwr.write(csvBytes);
    await cwr.close();
    if (onProgress) onProgress(exported, photos.length, '完成');
    return { exported, failed, mode: 'folder', dirHandle, fallbackNotice };
  } else if (zipEntries.length === 1 && shareFiles.length === 1 && partIdx === 1) {
    triggerBlobDownload(shareFiles[0], shareFiles[0].name);
    if (onProgress) onProgress(exported, photos.length, '完成');
    return { exported, failed, mode: 'file', fallbackNotice };
  } else if (zipEntries.length > 0) {
    zipEntries.push({ name: partIdx > 1 ? `导出清单_part${partIdx}.csv` : '导出清单.csv', data: csvBytes });
    const zipName = partIdx > 1
      ? `SII_LAB_Export_${dateStr}_part${partIdx}.zip`
      : `SII_LAB_Export_${dateStr}.zip`;
    triggerZipDownload(zipEntries, zipName);
  }

  if (onProgress) onProgress(exported, photos.length, '完成');
  return { exported, failed, mode: partIdx > 1 ? 'batch-zip' : 'zip', fallbackNotice };
}
