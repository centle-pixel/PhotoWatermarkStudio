// Zero-dependency JPEG APP1 EXIF parser + privacy-safe EXIF writer (strip / copyright / whitelist)

function readAscii(view, offset, len) {
  let s = '';
  for (let i = 0; i < len && offset + i < view.byteLength; i++) {
    const c = view.getUint8(offset + i);
    if (c === 0) break;
    s += String.fromCharCode(c);
  }
  return s.trim();
}

function readRational(view, offset, le) {
  if (offset + 8 > view.byteLength) return 0;
  const num = view.getUint32(offset, le);
  const den = view.getUint32(offset + 4, le);
  return den === 0 ? 0 : num / den;
}

function parseExifDate(str) {
  if (!str) return null;
  const m = str.match(/^(\d{4}):(\d{2}):(\d{2})\s+(\d{2}):(\d{2}):(\d{2})/);
  if (!m) return null;
  return new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime();
}

function fmtShutter(sec) {
  if (!sec || !Number.isFinite(sec)) return '';
  if (sec >= 1) return `${sec.toFixed(sec >= 10 ? 0 : 1)}s`;
  const den = Math.round(1 / sec);
  return den > 0 ? `1/${den}s` : `${sec.toFixed(3)}s`;
}

export function formatExifSummary(info) {
  if (!info) return '';
  const parts = [];
  if (info.focalLength) parts.push(`${Math.round(info.focalLength)}mm`);
  if (info.fNumber) parts.push(`f/${info.fNumber % 1 === 0 ? info.fNumber : info.fNumber.toFixed(1)}`);
  if (info.exposureTime) parts.push(fmtShutter(info.exposureTime));
  if (info.iso) parts.push(`ISO ${info.iso}`);
  return parts.join(' ');
}

export function parseExifFromBuffer(buffer) {
  const result = {
    make: '',
    model: '',
    focalLength: 0,
    fNumber: 0,
    exposureTime: 0,
    iso: 0,
    dateTimeStr: '',
    timestamp: null,
    orientation: 1,
    colorSpace: 1,
    summary: '',
  };
  try {
    const view = new DataView(buffer);
    if (view.byteLength < 4 || view.getUint16(0, false) !== 0xFFD8) return result;
    let pos = 2;
    while (pos + 4 < view.byteLength) {
      const marker = view.getUint16(pos, false);
      if ((marker & 0xFF00) !== 0xFF00) break;
      if (marker === 0xFFDA || marker === 0xFFD9) break;
      const segLen = view.getUint16(pos + 2, false);
      if (marker === 0xFFE1 && segLen >= 16) {
        const exifHeader = readAscii(view, pos + 4, 4);
        if (exifHeader === 'Exif') {
          const tiff = pos + 10;
          const le = view.getUint16(tiff, false) === 0x4949;
          const ifd0Offset = tiff + view.getUint32(tiff + 4, le);
          let exifIfdOffset = 0;

          const scanIfd = (base, isSub) => {
            if (base + 2 > view.byteLength) return;
            const count = view.getUint16(base, le);
            for (let i = 0; i < count; i++) {
              const e = base + 2 + i * 12;
              if (e + 12 > view.byteLength) break;
              const tag = view.getUint16(e, le);
              const type = view.getUint16(e + 2, le);
              const cnt = view.getUint32(e + 4, le);
              const valOff = e + 8;
              const dataOff = (cnt * (type === 2 || type === 1 ? 1 : type === 3 ? 2 : type === 5 ? 8 : 4) > 4)
                ? tiff + view.getUint32(valOff, le)
                : valOff;

              if (!isSub) {
                if (tag === 0x010F && type === 2) result.make = readAscii(view, dataOff, cnt);
                else if (tag === 0x0110 && type === 2) result.model = readAscii(view, dataOff, cnt);
                else if (tag === 0x0112 && type === 3) result.orientation = view.getUint16(valOff, le);
                else if (tag === 0x0132 && type === 2 && !result.dateTimeStr) result.dateTimeStr = readAscii(view, dataOff, cnt);
                else if (tag === 0x8769) exifIfdOffset = tiff + view.getUint32(valOff, le);
              } else {
                if (tag === 0x829A && type === 5) result.exposureTime = readRational(view, dataOff, le);
                else if (tag === 0x829D && type === 5) result.fNumber = readRational(view, dataOff, le);
                else if (tag === 0x8827 && type === 3) result.iso = view.getUint16(valOff, le);
                else if (tag === 0x9003 && type === 2) result.dateTimeStr = readAscii(view, dataOff, cnt);
                else if (tag === 0x920A && type === 5) result.focalLength = readRational(view, dataOff, le);
                else if (tag === 0xA001 && type === 3) result.colorSpace = view.getUint16(valOff, le);
              }
            }
          };

          scanIfd(ifd0Offset, false);
          if (exifIfdOffset) scanIfd(exifIfdOffset, true);
          result.timestamp = parseExifDate(result.dateTimeStr);
          result.summary = formatExifSummary(result);
          break;
        }
      }
      pos += 2 + segLen;
    }
  } catch {}
  return result;
}

// Build a clean little-endian EXIF APP1 segment (strictly no GPS, no serial numbers, no MakerNotes)
function encodeAsciiBytes(str) {
  const bytes = [];
  for (let i = 0; i < str.length; i++) bytes.push(str.charCodeAt(i) & 0x7F);
  bytes.push(0);
  return new Uint8Array(bytes);
}

function buildSafeApp1Segment(info, mode) {
  const ifd0 = [];
  const exifIfd = [];
  const pushStr = (arr, tag, val) => { if (val) arr.push({ tag, type: 2, data: encodeAsciiBytes(String(val)) }); };
  const pushShort = (arr, tag, val) => { arr.push({ tag, type: 3, val: val & 0xFFFF }); };
  const pushRat = (arr, tag, num, den = 1000) => {
    const buf = new Uint8Array(8);
    const dv = new DataView(buf.buffer);
    dv.setUint32(0, Math.max(0, Math.round(num)), true);
    dv.setUint32(4, Math.max(1, Math.round(den)), true);
    arr.push({ tag, type: 5, data: buf });
  };

  pushStr(ifd0, 0x0131, 'SII LAB M-5.1');
  pushStr(ifd0, 0x8298, 'DUFE-SII Photography');

  if (mode === 'whitelist' && info) {
    if (info.make) pushStr(ifd0, 0x010F, info.make);
    if (info.model) pushStr(ifd0, 0x0110, info.model);
    if (info.dateTimeStr) pushStr(ifd0, 0x0132, info.dateTimeStr);
    if (info.exposureTime > 0) pushRat(exifIfd, 0x829A, info.exposureTime * 100000, 100000);
    if (info.fNumber > 0) pushRat(exifIfd, 0x829D, info.fNumber * 100, 100);
    if (info.iso > 0) pushShort(exifIfd, 0x8827, info.iso);
    if (info.dateTimeStr) pushStr(exifIfd, 0x9003, info.dateTimeStr);
    if (info.focalLength > 0) pushRat(exifIfd, 0x920A, info.focalLength * 100, 100);
    pushShort(exifIfd, 0xA001, info.colorSpace === 2 ? 2 : 1);
  }

  ifd0.sort((a, b) => a.tag - b.tag);
  exifIfd.sort((a, b) => a.tag - b.tag);
  const hasExifSub = exifIfd.length > 0;
  if (hasExifSub) ifd0.push({ tag: 0x8769, type: 4, val: 0 });
  ifd0.sort((a, b) => a.tag - b.tag);

  // Measure TIFF size
  const ifd0Offset = 8;
  const ifd0Size = 2 + ifd0.length * 12 + 4;
  let extraOffset = ifd0Offset + ifd0Size;
  const exifSubOffset = hasExifSub ? extraOffset : 0;
  if (hasExifSub) extraOffset += 2 + exifIfd.length * 12 + 4;

  const extraChunks = [];
  const layoutEntries = (entries) => {
    for (const e of entries) {
      if (e.data && e.data.length > 4) {
        e._offset = extraOffset;
        extraChunks.push(e.data);
        extraOffset += e.data.length;
        if (extraOffset & 1) { extraChunks.push(new Uint8Array([0])); extraOffset++; }
      }
    }
  };
  layoutEntries(ifd0);
  if (hasExifSub) layoutEntries(exifIfd);

  const tiffLen = extraOffset;
  const app1Len = 2 + 6 + tiffLen; // length(2) + "Exif\0\0"(6) + tiff
  const out = new Uint8Array(2 + app1Len); // marker(2) + app1Len
  const dv = new DataView(out.buffer);
  dv.setUint16(0, 0xFFE1, false);
  dv.setUint16(2, app1Len, false);
  out.set([0x45, 0x78, 0x69, 0x66, 0x00, 0x00], 4);
  const base = 10;
  dv.setUint16(base, 0x4949, false); // little-endian "II"
  dv.setUint16(base + 2, 42, true);
  dv.setUint32(base + 4, ifd0Offset, true);

  const writeIfd = (offset, entries) => {
    dv.setUint16(base + offset, entries.length, true);
    let ep = base + offset + 2;
    for (const e of entries) {
      dv.setUint16(ep, e.tag, true);
      dv.setUint16(ep + 2, e.type, true);
      if (e.data) {
        dv.setUint32(ep + 4, e.data.length, true);
        if (e.data.length <= 4) out.set(e.data, ep + 8);
        else dv.setUint32(ep + 8, e._offset, true);
      } else {
        dv.setUint32(ep + 4, 1, true);
        if (e.type === 3) dv.setUint16(ep + 8, e.val, true);
        else dv.setUint32(ep + 8, e.tag === 0x8769 ? exifSubOffset : e.val, true);
      }
      ep += 12;
    }
    dv.setUint32(ep, 0, true); // no next IFD
  };

  writeIfd(ifd0Offset, ifd0);
  if (hasExifSub) writeIfd(exifSubOffset, exifIfd);
  let wp = base + (exifSubOffset ? exifSubOffset + 2 + exifIfd.length * 12 + 4 : ifd0Offset + ifd0Size);
  for (const ch of extraChunks) { out.set(ch, wp); wp += ch.length; }
  return out;
}

/**
 * Applies EXIF privacy policy to a canvas-encoded JPEG Blob buffer.
 * mode: 'strip' | 'copyright' | 'whitelist'
 */
export function injectSafeExifJpeg(jpegBytes, exifInfo, mode = 'whitelist') {
  if (mode === 'strip') return jpegBytes;
  if (jpegBytes.byteLength < 4 || jpegBytes[0] !== 0xFF || jpegBytes[1] !== 0xD8) return jpegBytes;
  const app1 = buildSafeApp1Segment(exifInfo, mode);
  const out = new Uint8Array(jpegBytes.byteLength + app1.byteLength);
  out.set(jpegBytes.subarray(0, 2), 0);
  out.set(app1, 2);
  out.set(jpegBytes.subarray(2), 2 + app1.byteLength);
  return out;
}
