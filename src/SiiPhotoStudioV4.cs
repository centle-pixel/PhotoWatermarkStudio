using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Collections.Specialized;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Runtime.Serialization;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;

[assembly: AssemblyTitle("萨传修图水印助手")]
[assembly: AssemblyDescription("萨里国际学院媒体部批量修图与自适应水印工具")]
[assembly: AssemblyCompany("SII Media · Surrey International Institute, DUFE")]
[assembly: AssemblyProduct("萨传修图水印助手")]
[assembly: AssemblyVersion("4.7.0.0")]
[assembly: AssemblyFileVersion("4.7.0.0")]

namespace SiiPhotoStudio
{
    public enum WatermarkMode { Auto = 0, White = 1, Black = 2, None = 3 }
    public enum WatermarkPosition { BottomLeft = 0, BottomRight = 1, TopLeft = 2, TopRight = 3 }
    public enum WatermarkStyle { Full = 0, Simple = 1 }
    public enum ExifPolicy { SafeWhitelist = 0, CopyrightOnly = 1, StripAll = 2 }

    public class ProcessSettings
    {
        public bool EnableRetouch = true;
        public bool AutoExposure = true;
        public bool AutoWB = true;
        public bool Monochrome = false;

        // Light & Tone
        public double ExposureEV = 0.0;
        public double Highlights = -0.08;
        public double Shadows = 0.10;
        public double Contrast = 0.14;
        public double Blacks = 0.0;
        public double Hdr = 0.0;

        // Tone Curves (semicolon-separated x,y pairs in 0..255)
        public string CurveRgb = "0,0;255,255";
        public string CurveR = "0,0;255,255";
        public string CurveG = "0,0;255,255";
        public string CurveB = "0,0;255,255";

        // Color
        public double Warmth = 0.0;
        public double Tint = 0.0;
        public double Vibrance = 0.12;

        // Detail
        public double Clarity = 0.08;
        public double Sharpen = 0.20;

        // Effects & Film
        public double Fade = 0.0;
        public double Vignette = 0.04;
        public double Grain = 0.0;

        // Watermark
        public WatermarkMode WmMode = WatermarkMode.Auto;
        public WatermarkPosition WmPosition = WatermarkPosition.BottomLeft;
        public WatermarkStyle WmStyle = WatermarkStyle.Full;
        public double WmScale = 0.14;
        public double WmMargin = 0.025;
        public double WmOpacity = 0.90;
        public double WmShadow = 1.0;

        // Export (global)
        public int ExportMaxSide = 0;
        public string ExportPrefix = "";
        public int JpegQuality = 95;
        public int MaxFileSizeKB = 0;
        public ExifPolicy ExifMode = ExifPolicy.SafeWhitelist;

        public string RetouchKey()
        {
            if (!EnableRetouch) return "OFF";
            return string.Format("{0}|{1}|{2}|{3:F2}|{4:F2}|{5:F2}|{6:F2}|{7:F2}|{8:F2}|{9:F2}|{10:F2}|{11:F2}|{12:F2}|{13:F2}|{14:F2}|{15:F2}|{16:F2}|{17}|{18}|{19}|{20}",
                AutoExposure ? 1 : 0, AutoWB ? 1 : 0, Monochrome ? 1 : 0,
                ExposureEV, Highlights, Shadows, Contrast, Blacks,
                Warmth, Tint, Vibrance, Clarity, Sharpen, Fade, Vignette, Grain, Hdr,
                CurveRgb ?? "", CurveR ?? "", CurveG ?? "", CurveB ?? "");
        }

        public ProcessSettings Clone() { return (ProcessSettings)MemberwiseClone(); }

        public object ToDto()
        {
            return new
            {
                enableRetouch = EnableRetouch,
                autoExposure = AutoExposure,
                autoWB = AutoWB,
                monochrome = Monochrome,
                exposureEV = (int)Math.Round(ExposureEV * 100),
                highlights = (int)Math.Round(Highlights * 100),
                shadows = (int)Math.Round(Shadows * 100),
                contrast = (int)Math.Round(Contrast * 100),
                blacks = (int)Math.Round(Blacks * 100),
                hdr = (int)Math.Round(Hdr * 100),
                curveRgb = CurveRgb ?? "0,0;255,255",
                curveR = CurveR ?? "0,0;255,255",
                curveG = CurveG ?? "0,0;255,255",
                curveB = CurveB ?? "0,0;255,255",
                warmth = (int)Math.Round(Warmth * 100),
                tint = (int)Math.Round(Tint * 100),
                vibrance = (int)Math.Round(Vibrance * 100),
                clarity = (int)Math.Round(Clarity * 100),
                sharpen = (int)Math.Round(Sharpen * 100),
                fade = (int)Math.Round(Fade * 100),
                vignette = (int)Math.Round(Vignette * 100),
                grain = (int)Math.Round(Grain * 100),
                wmMode = (int)WmMode,
                wmStyle = (int)WmStyle,
                wmPos = (int)WmPosition,
                wmScale = (int)Math.Round(WmScale * 100),
                wmMargin = (int)Math.Round(WmMargin * 1000),
                wmOpacity = (int)Math.Round(WmOpacity * 100),
                wmShadow = (int)Math.Round(WmShadow * 100),
                exportMaxSide = ExportMaxSide,
                jpegQuality = JpegQuality,
                maxFileSizeKB = MaxFileSizeKB,
                exifMode = (int)ExifMode
            };
        }
    }

    public class RetouchScratchBuffers
    {
        public byte[] Work;
        public byte[] LumMap;
        public byte[] BlurTmp;
        public byte[] BlurA;
        public byte[] BlurB;

        public float[] HdrGrid, HdrTmp, HdrMean, HdrMean2, HdrA, HdrB;

        public void EnsurePass2(int workBytes, int pixels)
        {
            if (Work == null || Work.Length < workBytes) Work = new byte[workBytes];
            if (LumMap == null || LumMap.Length < pixels) LumMap = new byte[pixels];
        }

        public void EnsureBlur(int pixels)
        {
            if (BlurTmp == null || BlurTmp.Length < pixels) BlurTmp = new byte[pixels];
            if (BlurA == null || BlurA.Length < pixels) BlurA = new byte[pixels];
            if (BlurB == null || BlurB.Length < pixels) BlurB = new byte[pixels];
        }

        public void EnsureHdr(int gridPixels)
        {
            if (HdrGrid == null || HdrGrid.Length < gridPixels) HdrGrid = new float[gridPixels];
            if (HdrTmp == null || HdrTmp.Length < gridPixels) HdrTmp = new float[gridPixels];
            if (HdrMean == null || HdrMean.Length < gridPixels) HdrMean = new float[gridPixels];
            if (HdrMean2 == null || HdrMean2.Length < gridPixels) HdrMean2 = new float[gridPixels];
            if (HdrA == null || HdrA.Length < gridPixels) HdrA = new float[gridPixels];
            if (HdrB == null || HdrB.Length < gridPixels) HdrB = new float[gridPixels];
        }
    }

    public static class PsdLoader
    {
        public static Bitmap LoadEmbeddedWatermark(string resourceName)
        {
            using (Stream st = Assembly.GetExecutingAssembly().GetManifestResourceStream(resourceName))
            {
                if (st == null) throw new FileNotFoundException("Embedded resource not found: " + resourceName);
                using (Image img = Image.FromStream(st, false, false)) return CopyToArgbBitmap(img);
            }
        }

        public static string LoadEmbeddedText(string resourceName)
        {
            using (Stream st = Assembly.GetExecutingAssembly().GetManifestResourceStream(resourceName))
            using (StreamReader sr = new StreamReader(st, Encoding.UTF8))
                return sr.ReadToEnd();
        }

        public static Bitmap LoadWatermarkFile(string path)
        {
            string ext = Path.GetExtension(path);
            if (ext != null && ext.Equals(".psd", StringComparison.OrdinalIgnoreCase))
                return LoadPsdComposite(path);
            using (FileStream fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read))
            using (Image img = Image.FromStream(fs, false, false))
                return CopyToArgbBitmap(img);
        }

        private static Bitmap CopyToArgbBitmap(Image src)
        {
            Bitmap bmp = new Bitmap(src.Width, src.Height, PixelFormat.Format32bppArgb);
            using (Graphics g = Graphics.FromImage(bmp))
            {
                g.CompositingMode = CompositingMode.SourceCopy;
                g.DrawImage(src, 0, 0, src.Width, src.Height);
            }
            return bmp;
        }

        private static ushort ReadUInt16BE(byte[] b, int offset) { return (ushort)((b[offset] << 8) | b[offset + 1]); }
        private static uint ReadUInt32BE(byte[] b, int offset) { return ((uint)b[offset] << 24) | ((uint)b[offset + 1] << 16) | ((uint)b[offset + 2] << 8) | b[offset + 3]; }

        private static byte[] DecodePackBits(byte[] buf, ref int offset, int rowLen)
        {
            byte[] dst = new byte[rowLen];
            int pos = offset, outPos = 0;
            while (outPos < rowLen && pos < buf.Length)
            {
                sbyte n = (sbyte)buf[pos++];
                if (n >= 0)
                {
                    int count = n + 1;
                    int copy = Math.Min(count, Math.Min(rowLen - outPos, buf.Length - pos));
                    if (copy > 0) Buffer.BlockCopy(buf, pos, dst, outPos, copy);
                    pos += count; outPos += count;
                }
                else if (n != -128)
                {
                    int count = -n + 1;
                    if (pos < buf.Length)
                    {
                        byte val = buf[pos++];
                        int end = Math.Min(rowLen, outPos + count);
                        for (int k = outPos; k < end; k++) dst[k] = val;
                    }
                    outPos += count;
                }
            }
            offset = pos;
            return dst;
        }

        public static Bitmap LoadPsdComposite(string filePath)
        {
            byte[] data = File.ReadAllBytes(filePath);
            if (data.Length < 26 || data[0] != '8' || data[1] != 'B' || data[2] != 'P' || data[3] != 'S')
                throw new InvalidDataException("Not a valid PSD file.");
            ushort channels = ReadUInt16BE(data, 12);
            int height = (int)ReadUInt32BE(data, 14);
            int width = (int)ReadUInt32BE(data, 18);
            ushort depth = ReadUInt16BE(data, 22);
            ushort colorMode = ReadUInt16BE(data, 24);
            if (depth != 8 || colorMode != 3 || channels < 3)
                throw new NotSupportedException("Unsupported PSD (8-bit RGBA required).");
            int pos = 26;
            pos += 4 + (int)ReadUInt32BE(data, pos);
            pos += 4 + (int)ReadUInt32BE(data, pos);
            pos += 4 + (int)ReadUInt32BE(data, pos);
            ushort compression = ReadUInt16BE(data, pos); pos += 2;
            int chCount = Math.Min((int)channels, 4);
            byte[][] chData = new byte[chCount][];
            for (int c = 0; c < chCount; c++) chData[c] = new byte[width * height];
            if (compression == 0)
            {
                for (int c = 0; c < chCount; c++)
                {
                    int len = Math.Min(width * height, data.Length - pos);
                    if (len > 0) Buffer.BlockCopy(data, pos, chData[c], 0, len);
                    pos += width * height;
                }
            }
            else if (compression == 1)
            {
                int totalRows = channels * height;
                int[] rowCounts = new int[totalRows];
                for (int i = 0; i < totalRows; i++) { rowCounts[i] = ReadUInt16BE(data, pos); pos += 2; }
                for (int c = 0; c < channels; c++)
                {
                    for (int y = 0; y < height; y++)
                    {
                        int rowStart = pos;
                        int rowByteCount = rowCounts[c * height + y];
                        if (c < chCount)
                        {
                            int tmpPos = rowStart;
                            byte[] row = DecodePackBits(data, ref tmpPos, width);
                            Buffer.BlockCopy(row, 0, chData[c], y * width, width);
                        }
                        pos = rowStart + rowByteCount;
                    }
                }
            }
            else throw new NotSupportedException("Unsupported PSD compression: " + compression);

            Bitmap bmp = new Bitmap(width, height, PixelFormat.Format32bppArgb);
            BitmapData bd = bmp.LockBits(new Rectangle(0, 0, width, height), ImageLockMode.WriteOnly, PixelFormat.Format32bppArgb);
            byte[] outBuf = new byte[bd.Stride * height];
            for (int y = 0; y < height; y++)
            {
                int rowOff = y * bd.Stride, srcRow = y * width;
                for (int x = 0; x < width; x++)
                {
                    int idx = srcRow + x, dst = rowOff + x * 4;
                    outBuf[dst] = chData[2][idx];
                    outBuf[dst + 1] = chData[1][idx];
                    outBuf[dst + 2] = chData[0][idx];
                    outBuf[dst + 3] = chCount >= 4 ? chData[3][idx] : (byte)255;
                }
            }
            Marshal.Copy(outBuf, 0, bd.Scan0, outBuf.Length);
            bmp.UnlockBits(bd);
            return bmp;
        }
    }

    public static class PhotoEngine
    {
        // Named tuning constants (no scattered magic numbers)
        private const double AutoExposureMidTarget = 0.48;
        private const double AutoExposureDeadzone = 0.06;
        private const double AutoExposureStrength = 0.65;
        private const double ShadowCurveWeight = 3.8;
        private const double ShadowHighlightAmplitude = 0.26;
        private const double WmAutoLumaThreshold = 135.0;
        private const float SkinToneVibranceDampen = 0.35f;

        private static readonly ImageCodecInfo JpegCodec = FindJpegCodec();
        private static readonly float[] DitherTable = BuildDitherTable();
        private static readonly float[] AdobeToLinearLut = BuildGamma22Lut();
        private static readonly byte[] LinearToSrgbLut = BuildLinearToSrgbLut();

        // Strict EXIF Whitelist (excludes GPS 0x8825 & subtags, MakerNotes 0x927C, Camera Serials, Thumbnails)
        private static readonly HashSet<int> WhitelistSafeExifIds = new HashSet<int>
        {
            0x010F, 0x0110, // Make, Model
            0x0131,         // Software
            0x0132, 0x9003, 0x9004, // DateTime, DateTimeOriginal, DateTimeDigitized
            0x013B, 0x8298, // Artist, Copyright
            0x829A, 0x829D, 0x8822, 0x8827, // ExposureTime, FNumber, ExposureProgram, ISO
            0x9201, 0x9202, 0x9204, 0x9207, 0x9209, 0x920A, // Shutter, Aperture, EV Bias, Metering, Flash, FocalLength
            0xA405, 0xA433, 0xA434, // FocalLengthIn35mm, LensMake, LensModel
            0xA001          // ColorSpace (forced to sRGB=1 on export)
        };

        private static readonly HashSet<int> WhitelistCopyrightExifIds = new HashSet<int>
        {
            0x0132, 0x9003, // DateTime, DateTimeOriginal
            0x013B, 0x8298, // Artist, Copyright
            0xA001          // ColorSpace
        };

        private static ImageCodecInfo FindJpegCodec()
        {
            foreach (ImageCodecInfo c in ImageCodecInfo.GetImageEncoders())
                if (c.MimeType == "image/jpeg") return c;
            return null;
        }

        private static float[] BuildDitherTable()
        {
            float[] tbl = new float[32];
            for (int i = 0; i < 32; i++)
            {
                int idx = i & 15;
                int flip = i >> 4;
                tbl[i] = (float)((((idx ^ flip) / 15.0) - 0.5) * 0.9);
            }
            return tbl;
        }

        private static float[] BuildGamma22Lut()
        {
            float[] lut = new float[256];
            for (int i = 0; i < 256; i++)
                lut[i] = (float)Math.Pow(i / 255.0, 2.19921875);
            return lut;
        }

        private static byte[] BuildLinearToSrgbLut()
        {
            byte[] lut = new byte[4096];
            for (int i = 0; i < 4096; i++)
            {
                double x = i / 4095.0;
                double s = x <= 0.0031308 ? 12.92 * x : 1.055 * Math.Pow(x, 1.0 / 2.4) - 0.055;
                int v = (int)Math.Round(s * 255.0);
                lut[i] = (byte)(v < 0 ? 0 : (v > 255 ? 255 : v));
            }
            return lut;
        }

        private static bool DetectAdobeRgb(Image img)
        {
            try
            {
                // 0xA001 ColorSpace: 1=sRGB, 2=AdobeRGB, 65535=Uncalibrated
                if (Array.IndexOf(img.PropertyIdList, 0xA001) >= 0)
                {
                    ushort cs = BitConverter.ToUInt16(img.GetPropertyItem(0xA001).Value, 0);
                    if (cs == 2) return true;
                }
                // 0x8773 ICC Profile: check ASCII signature for Adobe RGB
                if (Array.IndexOf(img.PropertyIdList, 0x8773) >= 0)
                {
                    byte[] icc = img.GetPropertyItem(0x8773).Value;
                    if (icc != null && icc.Length > 32)
                    {
                        string ascii = Encoding.ASCII.GetString(icc, 0, Math.Min(icc.Length, 1024));
                        if (ascii.IndexOf("Adobe RGB", StringComparison.OrdinalIgnoreCase) >= 0) return true;
                    }
                }
            }
            catch { }
            return false;
        }

        private static unsafe void ConvertAdobeRgbToSrgbInPlace(Bitmap bmp, bool allowParallel)
        {
            int w = bmp.Width, h = bmp.Height;
            BitmapData bd = bmp.LockBits(new Rectangle(0, 0, w, h), ImageLockMode.ReadWrite, PixelFormat.Format24bppRgb);
            try
            {
                byte* basePtr = (byte*)bd.Scan0;
                int stride = bd.Stride;
                Action<int> rowFn = y =>
                {
                    byte* row = basePtr + y * stride;
                    for (int x = 0; x < w; x++)
                    {
                        byte* px = row + x * 3;
                        float b = AdobeToLinearLut[px[0]];
                        float g = AdobeToLinearLut[px[1]];
                        float r = AdobeToLinearLut[px[2]];
                        // Exact Adobe RGB (1998) linear -> sRGB linear 3x3 matrix
                        float sr = 1.3983f * r - 0.3983f * g;
                        float sg = 1.0000f * g;
                        float sb = -0.0429f * g + 1.0429f * b;

                        int ir = (int)(sr * 4095.0f + 0.5f); if (ir < 0) ir = 0; else if (ir > 4095) ir = 4095;
                        int ig = (int)(sg * 4095.0f + 0.5f); if (ig < 0) ig = 0; else if (ig > 4095) ig = 4095;
                        int ib = (int)(sb * 4095.0f + 0.5f); if (ib < 0) ib = 0; else if (ib > 4095) ib = 4095;

                        px[2] = LinearToSrgbLut[ir];
                        px[1] = LinearToSrgbLut[ig];
                        px[0] = LinearToSrgbLut[ib];
                    }
                };
                if (allowParallel && (long)w * h >= 200000) Parallel.For(0, h, rowFn);
                else for (int y = 0; y < h; y++) rowFn(y);
            }
            finally { bmp.UnlockBits(bd); }
        }

        private static List<PropertyItem> ExtractExifByPolicy(Image img, ExifPolicy policy)
        {
            if (policy == ExifPolicy.StripAll) return null;
            HashSet<int> allow = policy == ExifPolicy.CopyrightOnly ? WhitelistCopyrightExifIds : WhitelistSafeExifIds;
            List<PropertyItem> list = new List<PropertyItem>();
            try
            {
                PropertyItem[] items = img.PropertyItems;
                if (items != null)
                {
                    foreach (PropertyItem pi in items)
                    {
                        if (pi == null || !allow.Contains(pi.Id)) continue;
                        if (pi.Id == 0xA001)
                        {
                            // Always mark output ColorSpace as sRGB (1)
                            pi.Value = BitConverter.GetBytes((ushort)1);
                            pi.Len = 2;
                        }
                        list.Add(pi);
                    }
                }
            }
            catch { }
            return list;
        }

        public static Bitmap LoadUprightBitmap(string path, int maxSide, bool fastResize, ExifPolicy exifPolicy, out List<PropertyItem> safeExif, out bool wasAdobeRgb)
        {
            safeExif = null;
            wasAdobeRgb = false;
            using (FileStream fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read))
            using (Image img = Image.FromStream(fs, false, false))
            {
                wasAdobeRgb = DetectAdobeRgb(img);
                if (!fastResize) safeExif = ExtractExifByPolicy(img, exifPolicy);

                if (Array.IndexOf(img.PropertyIdList, 274) >= 0)
                {
                    ushort orient = BitConverter.ToUInt16(img.GetPropertyItem(274).Value, 0);
                    switch (orient)
                    {
                        case 2: img.RotateFlip(RotateFlipType.RotateNoneFlipX); break;
                        case 3: img.RotateFlip(RotateFlipType.Rotate180FlipNone); break;
                        case 4: img.RotateFlip(RotateFlipType.Rotate180FlipX); break;
                        case 5: img.RotateFlip(RotateFlipType.Rotate90FlipX); break;
                        case 6: img.RotateFlip(RotateFlipType.Rotate90FlipNone); break;
                        case 7: img.RotateFlip(RotateFlipType.Rotate270FlipX); break;
                        case 8: img.RotateFlip(RotateFlipType.Rotate270FlipNone); break;
                    }
                }
                int w = img.Width, h = img.Height;
                bool needsResize = (maxSide > 0 && (w > maxSide || h > maxSide));
                if (needsResize)
                {
                    double scale = Math.Min((double)maxSide / w, (double)maxSide / h);
                    w = Math.Max(1, (int)Math.Round(w * scale));
                    h = Math.Max(1, (int)Math.Round(h * scale));
                }

                Bitmap bmp = new Bitmap(w, h, PixelFormat.Format24bppRgb);
                using (Graphics g = Graphics.FromImage(bmp))
                {
                    g.CompositingMode = CompositingMode.SourceCopy;
                    if (!needsResize) g.InterpolationMode = InterpolationMode.NearestNeighbor;
                    else
                    {
                        g.InterpolationMode = fastResize ? InterpolationMode.Bilinear : InterpolationMode.HighQualityBicubic;
                        if (!fastResize) g.PixelOffsetMode = PixelOffsetMode.HighQuality;
                    }
                    g.DrawImage(img, 0, 0, w, h);
                }

                if (wasAdobeRgb) ConvertAdobeRgbToSrgbInPlace(bmp, !fastResize);
                return bmp;
            }
        }

        public static Bitmap LoadUprightBitmap(string path, int maxSide, bool fastResize = false)
        {
            List<PropertyItem> dummyExif; bool dummyRgb;
            return LoadUprightBitmap(path, maxSide, fastResize, ExifPolicy.StripAll, out dummyExif, out dummyRgb);
        }

        public static void ApplySafeExif(Bitmap dst, List<PropertyItem> exif)
        {
            if (exif == null || exif.Count == 0) return;
            foreach (PropertyItem pi in exif)
            {
                try { dst.SetPropertyItem(pi); } catch { }
            }
        }

        public static Bitmap Clone24bpp(Bitmap src)
        {
            return src.Clone(new Rectangle(0, 0, src.Width, src.Height), PixelFormat.Format24bppRgb);
        }

        public static unsafe string ComputeHistogramRGB48(Bitmap bmp)
        {
            int w = bmp.Width, h = bmp.Height;
            int[] rB = new int[48], gB = new int[48], bB = new int[48];
            BitmapData bd = bmp.LockBits(new Rectangle(0, 0, w, h), ImageLockMode.ReadOnly, PixelFormat.Format24bppRgb);
            try
            {
                byte* ptr = (byte*)bd.Scan0;
                int stride = bd.Stride;
                int stepX = Math.Max(1, w / 160), stepY = Math.Max(1, h / 160);
                for (int y = 0; y < h; y += stepY)
                {
                    byte* row = ptr + y * stride;
                    for (int x = 0; x < w; x += stepX)
                    {
                        byte* px = row + x * 3;
                        bB[(px[0] * 47) / 255]++;
                        gB[(px[1] * 47) / 255]++;
                        rB[(px[2] * 47) / 255]++;
                    }
                }
            }
            finally { bmp.UnlockBits(bd); }

            int max = 1;
            for (int i = 0; i < 48; i++)
            {
                if (rB[i] > max) max = rB[i];
                if (gB[i] > max) max = gB[i];
                if (bB[i] > max) max = bB[i];
            }
            StringBuilder sb = new StringBuilder(420);
            for (int c = 0; c < 3; c++)
            {
                if (c > 0) sb.Append(';');
                int[] arr = c == 0 ? rB : (c == 1 ? gB : bB);
                for (int i = 0; i < 48; i++)
                {
                    if (i > 0) sb.Append(',');
                    sb.Append((int)Math.Round(arr[i] * 100.0 / max));
                }
            }
            return sb.ToString();
        }

        public static unsafe Bitmap RetouchOnly(Bitmap src, ProcessSettings cfg, bool allowParallel = true, RetouchScratchBuffers scratch = null)
        {
            int w = src.Width, h = src.Height;
            if (!cfg.EnableRetouch) return Clone24bpp(src);

            Bitmap dst = new Bitmap(w, h, PixelFormat.Format24bppRgb);
            BitmapData srcBd = src.LockBits(new Rectangle(0, 0, w, h), ImageLockMode.ReadOnly, PixelFormat.Format24bppRgb);
            BitmapData dstBd = dst.LockBits(new Rectangle(0, 0, w, h), ImageLockMode.WriteOnly, PixelFormat.Format24bppRgb);
            try
            {
                ApplyRetouchUnsafe((byte*)srcBd.Scan0, (byte*)dstBd.Scan0, w, h, srcBd.Stride, dstBd.Stride, cfg, allowParallel, scratch);
            }
            finally
            {
                src.UnlockBits(srcBd);
                dst.UnlockBits(dstBd);
            }
            return dst;
        }

        public static unsafe void ApplyWatermarkInPlace(Bitmap target, Bitmap wmWhite, Bitmap wmBlack, ProcessSettings cfg, out string chosenWm, out double regionLum)
        {
            chosenWm = "NONE";
            regionLum = 128.0;
            Bitmap fallbackWm = wmWhite ?? wmBlack;
            if (cfg.WmMode == WatermarkMode.None || fallbackWm == null) return;

            int w = target.Width, h = target.Height;
            int wmH = Math.Max(8, (int)Math.Round(Math.Min(w, h) * cfg.WmScale));
            int wmW = Math.Max(8, (int)Math.Round((double)wmH * fallbackWm.Width / fallbackWm.Height));
            if (wmW > w)
            {
                wmW = Math.Max(4, w);
                wmH = Math.Max(4, Math.Min(h, (int)Math.Round((double)wmW * fallbackWm.Height / fallbackWm.Width)));
            }
            int mx = (int)Math.Round(w * cfg.WmMargin), my = (int)Math.Round(h * cfg.WmMargin);
            int wx = mx, wy = h - my - wmH;
            if (cfg.WmPosition == WatermarkPosition.BottomRight) { wx = w - mx - wmW; wy = h - my - wmH; }
            else if (cfg.WmPosition == WatermarkPosition.TopLeft) { wx = mx; wy = my; }
            else if (cfg.WmPosition == WatermarkPosition.TopRight) { wx = w - mx - wmW; wy = my; }
            wx = Math.Max(0, Math.Min(w - wmW, wx));
            wy = Math.Max(0, Math.Min(h - wmH, wy));
            Rectangle wmRect = new Rectangle(wx, wy, wmW, wmH);
            wmRect.Intersect(new Rectangle(0, 0, w, h));
            if (wmRect.Width < 2 || wmRect.Height < 2) return;

            double regionStdDev = 0.0;
            BitmapData bd = target.LockBits(wmRect, ImageLockMode.ReadOnly, PixelFormat.Format24bppRgb);
            try
            {
                byte* ptr = (byte*)bd.Scan0;
                int stride = bd.Stride;
                double lumSum = 0, lumSqSum = 0;
                long lumCount = 0;
                int step = Math.Max(1, Math.Min(wmW, wmH) / 40);
                for (int y = 0; y < wmRect.Height; y += step)
                {
                    byte* row = ptr + y * stride;
                    for (int x = 0; x < wmRect.Width; x += step)
                    {
                        byte* px = row + x * 3;
                        int lum = (77 * px[2] + 150 * px[1] + 29 * px[0]) >> 8;
                        lumSum += lum; lumSqSum += (double)lum * lum; lumCount++;
                    }
                }
                if (lumCount > 0)
                {
                    regionLum = lumSum / lumCount;
                    regionStdDev = Math.Sqrt(Math.Max(0.0, lumSqSum / lumCount - regionLum * regionLum));
                }
            }
            finally { target.UnlockBits(bd); }

            bool useWhite = regionLum < WmAutoLumaThreshold;
            if (cfg.WmMode == WatermarkMode.White) useWhite = true;
            else if (cfg.WmMode == WatermarkMode.Black) useWhite = false;
            Bitmap wm = (useWhite ? wmWhite : wmBlack) ?? fallbackWm;
            chosenWm = useWhite ? "WHITE" : "BLACK";
            float opacity = (float)Math.Max(0.1, Math.Min(1.0, cfg.WmOpacity));
            float busyFactor = (float)Math.Max(0.0, Math.Min(1.0, (regionStdDev - 12.0) / 50.0));
            float shMult = (float)Math.Max(0.0, Math.Min(1.5, cfg.WmShadow));
            int shadowOffset = Math.Max(1, (int)Math.Round(wmRect.Height / 140.0));

            using (Graphics g = Graphics.FromImage(target))
            {
                g.CompositingQuality = CompositingQuality.HighQuality;
                g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                g.SmoothingMode = SmoothingMode.HighQuality;

                if (shMult > 0.01f)
                {
                    if (useWhite && wmBlack != null)
                    {
                        float sa = Math.Min(0.85f, opacity * (0.18f + 0.30f * busyFactor) * shMult);
                        ColorMatrix scm = new ColorMatrix { Matrix33 = sa };
                        using (ImageAttributes sia = new ImageAttributes())
                        {
                            sia.SetColorMatrix(scm, ColorMatrixFlag.Default, ColorAdjustType.Bitmap);
                            g.DrawImage(wmBlack, new Rectangle(wmRect.X + shadowOffset, wmRect.Y + shadowOffset, wmRect.Width, wmRect.Height), 0, 0, wmBlack.Width, wmBlack.Height, GraphicsUnit.Pixel, sia);
                        }
                    }
                    else if (!useWhite && wmWhite != null && busyFactor > 0.12f)
                    {
                        float ha = Math.Min(0.75f, opacity * (0.12f + 0.22f * busyFactor) * shMult);
                        ColorMatrix hcm = new ColorMatrix { Matrix33 = ha };
                        using (ImageAttributes hia = new ImageAttributes())
                        {
                            hia.SetColorMatrix(hcm, ColorMatrixFlag.Default, ColorAdjustType.Bitmap);
                            g.DrawImage(wmWhite, new Rectangle(wmRect.X + shadowOffset, wmRect.Y + shadowOffset, wmRect.Width, wmRect.Height), 0, 0, wmWhite.Width, wmWhite.Height, GraphicsUnit.Pixel, hia);
                        }
                    }
                }

                ColorMatrix cm = new ColorMatrix { Matrix33 = opacity };
                using (ImageAttributes ia = new ImageAttributes())
                {
                    ia.SetColorMatrix(cm, ColorMatrixFlag.Default, ColorAdjustType.Bitmap);
                    g.DrawImage(wm, wmRect, 0, 0, wm.Width, wm.Height, GraphicsUnit.Pixel, ia);
                }
            }
        }

        public static Bitmap ProcessBitmap(Bitmap src, Bitmap wmWhite, Bitmap wmBlack, ProcessSettings cfg, out string chosenWm, out double regionLum, bool allowParallel = true, RetouchScratchBuffers scratch = null)
        {
            Bitmap dst = RetouchOnly(src, cfg, allowParallel, scratch);
            ApplyWatermarkInPlace(dst, wmWhite, wmBlack, cfg, out chosenWm, out regionLum);
            return dst;
        }

        private static void SeparableBoxBlur(byte[] src, byte[] dst, byte[] tmp, int w, int h, int radius, bool useParallel)
        {
            int diam = radius * 2 + 1;
            int inv = (1 << 16) / diam;

            Action<int> horiz = y =>
            {
                int row = y * w;
                int sum = 0;
                for (int k = -radius; k <= radius; k++)
                {
                    int xk = k < 0 ? 0 : (k >= w ? w - 1 : k);
                    sum += src[row + xk];
                }
                for (int x = 0; x < w; x++)
                {
                    tmp[row + x] = (byte)((sum * inv) >> 16);
                    int xOut = x - radius; if (xOut < 0) xOut = 0;
                    int xIn = x + radius + 1; if (xIn >= w) xIn = w - 1;
                    sum += src[row + xIn] - src[row + xOut];
                }
            };
            if (useParallel) Parallel.For(0, h, horiz);
            else for (int y = 0; y < h; y++) horiz(y);

            Action<int> vert = x =>
            {
                int sum = 0;
                for (int k = -radius; k <= radius; k++)
                {
                    int yk = k < 0 ? 0 : (k >= h ? h - 1 : k);
                    sum += tmp[yk * w + x];
                }
                for (int y = 0; y < h; y++)
                {
                    dst[y * w + x] = (byte)((sum * inv) >> 16);
                    int yOut = y - radius; if (yOut < 0) yOut = 0;
                    int yIn = y + radius + 1; if (yIn >= h) yIn = h - 1;
                    sum += tmp[yIn * w + x] - tmp[yOut * w + x];
                }
            };
            if (useParallel) Parallel.For(0, w, vert);
            else for (int x = 0; x < w; x++) vert(x);
        }

        private static unsafe void AnalyzeHistogramAndWb(byte* srcPtr, int w, int h, int srcStride, ProcessSettings cfg,
            out int p2, out int p50, out int p98, out double rGain, out double gGain, out double bGain)
        {
            int[] hist = new int[256];
            long rSum = 0, gSum = 0, bSum = 0, wbCount = 0;
            int stepX = Math.Max(1, w / 220), stepY = Math.Max(1, h / 220), totalSamples = 0;
            for (int y = 0; y < h; y += stepY)
            {
                byte* row = srcPtr + y * srcStride;
                for (int x = 0; x < w; x += stepX)
                {
                    byte* px = row + x * 3;
                    byte b = px[0], g = px[1], r = px[2];
                    int lum = (77 * r + 150 * g + 29 * b) >> 8;
                    hist[lum]++; totalSamples++;
                    if (lum >= 60 && lum <= 195) { rSum += r; gSum += g; bSum += b; wbCount++; }
                }
            }

            p2 = 0; p50 = 128; p98 = 255;
            int acc = 0, t2 = (int)(totalSamples * 0.02), t50 = (int)(totalSamples * 0.50), t98 = (int)(totalSamples * 0.98);
            bool got2 = false, got50 = false;
            for (int i = 0; i < 256; i++)
            {
                acc += hist[i];
                if (!got2 && acc >= t2) { p2 = i; got2 = true; }
                if (!got50 && acc >= t50) { p50 = i; got50 = true; }
                if (acc >= t98) { p98 = i; break; }
            }

            rGain = 1.0; gGain = 1.0; bGain = 1.0;
            if (cfg.AutoWB && wbCount > 100)
            {
                double rAvg = (double)rSum / wbCount, gAvg = (double)gSum / wbCount, bAvg = (double)bSum / wbCount;
                double gray = (rAvg + gAvg + bAvg) / 3.0;
                rGain = Math.Max(0.95, Math.Min(1.06, 1.0 + 0.28 * (gray / Math.Max(1.0, rAvg) - 1.0)));
                gGain = Math.Max(0.96, Math.Min(1.04, 1.0 + 0.28 * (gray / Math.Max(1.0, gAvg) - 1.0)));
                bGain = Math.Max(0.95, Math.Min(1.07, 1.0 + 0.28 * (gray / Math.Max(1.0, bAvg) - 1.0)));
            }
            rGain *= (1.0 + cfg.Warmth * 0.20) * (1.0 + cfg.Tint * 0.09);
            gGain *= (1.0 - cfg.Tint * 0.14);
            bGain *= (1.0 - cfg.Warmth * 0.20) * (1.0 + cfg.Tint * 0.09);
        }

        public static float[] BuildCurveLut256(string spec)
        {
            if (string.IsNullOrEmpty(spec) || spec == "0,0;255,255") return null;
            List<double> xs = new List<double>(), ys = new List<double>();
            foreach (string tok in spec.Split(';'))
            {
                string[] xy = tok.Split(',');
                if (xy.Length != 2) continue;
                double x, y;
                if (double.TryParse(xy[0].Trim(), System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out x) &&
                    double.TryParse(xy[1].Trim(), System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out y))
                {
                    xs.Add(Math.Max(0.0, Math.Min(255.0, x)));
                    ys.Add(Math.Max(0.0, Math.Min(255.0, y)));
                }
            }
            if (xs.Count < 2) return null;
            int[] ord = new int[xs.Count];
            for (int i = 0; i < ord.Length; i++) ord[i] = i;
            Array.Sort(ord, (a, b) => xs[a].CompareTo(xs[b]));
            List<double> sx = new List<double>(), sy = new List<double>();
            for (int i = 0; i < ord.Length; i++)
            {
                double x = xs[ord[i]], y = ys[ord[i]];
                if (sx.Count > 0 && Math.Abs(x - sx[sx.Count - 1]) < 0.5) sy[sy.Count - 1] = y;
                else { sx.Add(x); sy.Add(y); }
            }
            if (sx.Count < 2) return null;
            int n = sx.Count;
            double[] d = new double[n - 1], m = new double[n];
            for (int i = 0; i < n - 1; i++) d[i] = (sy[i + 1] - sy[i]) / Math.Max(1e-6, sx[i + 1] - sx[i]);
            m[0] = d[0]; m[n - 1] = d[n - 2];
            for (int i = 1; i < n - 1; i++)
            {
                if (d[i - 1] * d[i] <= 0.0) m[i] = 0.0;
                else m[i] = 2.0 / (1.0 / d[i - 1] + 1.0 / d[i]);
            }
            for (int i = 0; i < n - 1; i++)
            {
                if (Math.Abs(d[i]) < 1e-6) { m[i] = 0.0; m[i + 1] = 0.0; }
                else
                {
                    double a = m[i] / d[i], b = m[i + 1] / d[i];
                    double h2 = a * a + b * b;
                    if (h2 > 9.0) { double t = 3.0 / Math.Sqrt(h2); m[i] = t * a * d[i]; m[i + 1] = t * b * d[i]; }
                }
            }
            float[] lut = new float[256];
            int seg = 0;
            for (int i = 0; i < 256; i++)
            {
                if (i <= sx[0]) { lut[i] = (float)(sy[0] / 255.0); continue; }
                if (i >= sx[n - 1]) { lut[i] = (float)(sy[n - 1] / 255.0); continue; }
                while (seg < n - 2 && i > sx[seg + 1]) seg++;
                double h = Math.Max(1e-6, sx[seg + 1] - sx[seg]);
                double t = (i - sx[seg]) / h, t2 = t * t, t3 = t2 * t;
                double h00 = 2 * t3 - 3 * t2 + 1, h10 = t3 - 2 * t2 + t, h01 = -2 * t3 + 3 * t2, h11 = t3 - t2;
                double yv = h00 * sy[seg] + h10 * h * m[seg] + h01 * sy[seg + 1] + h11 * h * m[seg + 1];
                lut[i] = (float)Math.Max(0.0, Math.Min(1.0, yv / 255.0));
            }
            return lut;
        }

        private static float SampleLut256(float[] lut, double norm01)
        {
            if (lut == null) return (float)norm01;
            double f = Math.Max(0.0, Math.Min(255.0, norm01 * 255.0));
            int i0 = (int)f;
            int i1 = i0 < 255 ? i0 + 1 : 255;
            return lut[i0] + (lut[i1] - lut[i0]) * (float)(f - i0);
        }

        private static void BuildToneLut(ProcessSettings cfg, int p2, int p50, int p98, double rGain, double gGain, double bGain,
            float[] lutR, float[] lutG, float[] lutB)
        {
            double gamma = 1.0, blackLift = 0.0, whiteScale = 1.0;
            if (cfg.AutoExposure)
            {
                double medNorm = Math.Max(0.18, Math.Min(0.78, p50 / 255.0));
                if (Math.Abs(medNorm - AutoExposureMidTarget) > AutoExposureDeadzone)
                {
                    double rawGamma = Math.Log(AutoExposureMidTarget) / Math.Log(medNorm);
                    gamma = Math.Max(0.80, Math.Min(1.15, 1.0 + (rawGamma - 1.0) * AutoExposureStrength));
                }
                blackLift = Math.Min(6.0, p2 * 0.30);
                whiteScale = (p98 > 220 && p98 < 250) ? Math.Min(1.05, 255.0 / (p98 + 4.0)) : 1.0;
            }
            float[] cRgb = BuildCurveLut256(cfg.CurveRgb);
            float[] cR = BuildCurveLut256(cfg.CurveR);
            float[] cG = BuildCurveLut256(cfg.CurveG);
            float[] cB = BuildCurveLut256(cfg.CurveB);
            double evGain = Math.Pow(2.0, cfg.ExposureEV * 0.72);

            for (int i = 0; i < 256; i++)
            {
                double v = Math.Max(0.0, Math.Min(1.0, (i - blackLift) * whiteScale / 255.0));
                v = Math.Pow(v, gamma);
                if (Math.Abs(cfg.ExposureEV) > 0.005)
                {
                    double ev = v * evGain;
                    // Smooth highlight roll-off above 0.85 to protect highlights from hard clipping
                    v = ev > 0.85 ? 0.85 + 0.15 * Math.Tanh((ev - 0.85) / 0.15) : ev;
                    v = Math.Max(0.0, Math.Min(1.0, v));
                }
                if (Math.Abs(cfg.Shadows) > 0.005)
                {
                    double sw = (1.0 - v) * (1.0 - v) * v * ShadowCurveWeight;
                    v = Math.Max(0.0, Math.Min(1.0, v + cfg.Shadows * ShadowHighlightAmplitude * sw));
                }
                if (Math.Abs(cfg.Highlights) > 0.005)
                {
                    double hw = v * v * (1.0 - v) * ShadowCurveWeight;
                    v = Math.Max(0.0, Math.Min(1.0, v + cfg.Highlights * ShadowHighlightAmplitude * hw));
                }
                if (Math.Abs(cfg.Contrast) > 0.005)
                    v = Math.Max(0.0, Math.Min(1.0, v + cfg.Contrast * v * (1.0 - v) * (v - 0.5) * 1.4));
                if (Math.Abs(cfg.Blacks) > 0.005)
                {
                    double bw = (1.0 - v) * (1.0 - v) * (1.0 - v);
                    v = Math.Max(0.0, Math.Min(1.0, v + cfg.Blacks * 0.22 * bw));
                }
                if (cfg.Fade > 0.005)
                {
                    double fd = cfg.Fade * 0.28;
                    v = fd + v * (1.0 - fd * 0.82);
                }

                if (cRgb != null) v = SampleLut256(cRgb, v);
                double vN = Math.Max(0.0, Math.Min(1.0, v));
                double rN = Math.Max(0.0, Math.Min(1.5, vN * rGain));
                double gN = Math.Max(0.0, Math.Min(1.5, vN * gGain));
                double bN = Math.Max(0.0, Math.Min(1.5, vN * bGain));
                if (cR != null) rN = SampleLut256(cR, rN);
                if (cG != null) gN = SampleLut256(cG, gN);
                if (cB != null) bN = SampleLut256(cB, bN);
                lutR[i] = (float)(rN * 255.0);
                lutG[i] = (float)(gN * 255.0);
                lutB[i] = (float)(bN * 255.0);
            }
        }

        private static void SeparableBoxMeanFloat(float[] src, float[] dst, float[] tmp, int w, int h, int radius)
        {
            int win = radius * 2 + 1;
            float inv = 1.0f / win;
            for (int y = 0; y < h; y++)
            {
                int row = y * w;
                float sum = 0f;
                for (int k = -radius; k <= radius; k++)
                {
                    int xk = k < 0 ? 0 : (k >= w ? w - 1 : k);
                    sum += src[row + xk];
                }
                for (int x = 0; x < w; x++)
                {
                    tmp[row + x] = sum * inv;
                    int xOut = x - radius; if (xOut < 0) xOut = 0;
                    int xIn = x + radius + 1; if (xIn >= w) xIn = w - 1;
                    sum += src[row + xIn] - src[row + xOut];
                }
            }
            for (int x = 0; x < w; x++)
            {
                float sum = 0f;
                for (int k = -radius; k <= radius; k++)
                {
                    int yk = k < 0 ? 0 : (k >= h ? h - 1 : k);
                    sum += tmp[yk * w + x];
                }
                for (int y = 0; y < h; y++)
                {
                    dst[y * w + x] = sum * inv;
                    int yOut = y - radius; if (yOut < 0) yOut = 0;
                    int yIn = y + radius + 1; if (yIn >= h) yIn = h - 1;
                    sum += tmp[yIn * w + x] - tmp[yOut * w + x];
                }
            }
        }

        private static unsafe float[] BuildHdrBaseGrid(byte* srcPtr, int w, int h, int srcStride, float[] lutR, float[] lutG, float[] lutB,
            RetouchScratchBuffers scratch, out int gw, out int gh)
        {
            gw = Math.Max(16, Math.Min(640, (w + 7) / 8));
            gh = Math.Max(16, Math.Min(640, (h + 7) / 8));
            int n = gw * gh;
            scratch.EnsureHdr(n);
            float[] grid = scratch.HdrGrid, tmp = scratch.HdrTmp, mean = scratch.HdrMean, mean2 = scratch.HdrMean2, a = scratch.HdrA, b = scratch.HdrB;
            for (int gy = 0; gy < gh; gy++)
            {
                int sy = (gy * h) / gh;
                byte* sRow = srcPtr + sy * srcStride;
                int gRow = gy * gw;
                for (int gx = 0; gx < gw; gx++)
                {
                    int sx = (gx * w) / gw;
                    byte* sp = sRow + sx * 3;
                    float rv = lutR[sp[2]], gv = lutG[sp[1]], bv = lutB[sp[0]];
                    float lum = (0.299f * rv + 0.587f * gv + 0.114f * bv) * (1.0f / 255.0f);
                    if (lum < 0f) lum = 0f; else if (lum > 1f) lum = 1f;
                    grid[gRow + gx] = lum;
                    mean2[gRow + gx] = lum * lum;
                }
            }
            int rad = Math.Max(3, Math.Min(20, Math.Min(gw, gh) / 14));
            const float eps = 0.015f;
            SeparableBoxMeanFloat(grid, mean, tmp, gw, gh, rad);
            SeparableBoxMeanFloat(mean2, mean2, tmp, gw, gh, rad);
            for (int i = 0; i < n; i++)
            {
                float var = mean2[i] - mean[i] * mean[i];
                if (var < 0f) var = 0f;
                float av = var / (var + eps);
                a[i] = av;
                b[i] = (1.0f - av) * mean[i];
            }
            SeparableBoxMeanFloat(a, a, tmp, gw, gh, rad);
            SeparableBoxMeanFloat(b, b, tmp, gw, gh, rad);
            for (int i = 0; i < n; i++)
            {
                float baseL = a[i] * grid[i] + b[i];
                if (baseL < 0.01f) baseL = 0.01f; else if (baseL > 1.0f) baseL = 1.0f;
                grid[i] = baseL;
            }
            return grid;
        }

        private static unsafe void ApplyRetouchUnsafe(byte* srcPtr, byte* dstPtr, int w, int h, int srcStride, int dstStride, ProcessSettings cfg, bool allowParallel, RetouchScratchBuffers scratch)
        {
            int p2, p50, p98;
            double rGain, gGain, bGain;
            AnalyzeHistogramAndWb(srcPtr, w, h, srcStride, cfg, out p2, out p50, out p98, out rGain, out gGain, out bGain);

            float[] lutR = new float[256], lutG = new float[256], lutB = new float[256];
            BuildToneLut(cfg, p2, p50, p98, rGain, gGain, bGain, lutR, lutG, lutB);

            float cx = w * 0.5f, cy = h * 0.45f;
            float invRx2 = 1.0f / ((w * 0.55f) * (w * 0.55f)), invRy2 = 1.0f / ((h * 0.55f) * (h * 0.55f));
            float[] dx2Arr = new float[w];
            for (int x = 0; x < w; x++) { float dx = x - cx; dx2Arr[x] = dx * dx * invRx2; }

            float vigStrength = (float)(cfg.Vignette * (p50 > 205 ? 0.30 : 1.0));
            float vigCenterBoost = vigStrength > 0.01f ? 1.0f + vigStrength * 0.10f : 1.0f;
            bool doVig = vigStrength > 0.001f;
            float vibBase = (float)cfg.Vibrance;
            bool doVib = !cfg.Monochrome && Math.Abs(vibBase) > 0.002f;
            bool doMono = cfg.Monochrome;
            float grainAmt = (float)(cfg.Grain * 38.0);
            bool doGrain = grainAmt > 0.2f;
            bool doClarity = Math.Abs(cfg.Clarity) > 0.005;
            bool doSharpen = cfg.Sharpen > 0.005;
            bool doHdr = cfg.Hdr > 0.005;
            float hdrAmt = (float)Math.Max(0.0, Math.Min(1.0, cfg.Hdr));
            bool needPass2 = doClarity || doSharpen;
            bool useParallel = allowParallel && ((long)w * h >= 200000);

            if (scratch == null) scratch = new RetouchScratchBuffers();
            if (needPass2) scratch.EnsurePass2(dstStride * h, w * h);
            byte[] work = scratch.Work;
            byte[] lumMap = scratch.LumMap;

            int hdrW = 0, hdrH = 0;
            float[] hdrGrid = doHdr ? BuildHdrBaseGrid(srcPtr, w, h, srcStride, lutR, lutG, lutB, scratch, out hdrW, out hdrH) : null;
            float hdrScaleX = hdrW > 1 ? (float)(hdrW - 1) / Math.Max(1, w - 1) : 0f;
            float hdrScaleY = hdrH > 1 ? (float)(hdrH - 1) / Math.Max(1, h - 1) : 0f;
            float hdrPow = 1.0f - 0.38f * hdrAmt;

            fixed (float* hdrPtr = hdrGrid)
            {
                float* hdrBase = hdrPtr;
                Action<int> pass1Row = y =>
                {
                    float dy = y - cy, dy2 = dy * dy * invRy2;
                    byte* sRow = srcPtr + y * srcStride;
                    int ditherY = y & 3;
                    uint yHash = (uint)y * 668265263u;
                    byte* dRow = needPass2 ? null : (dstPtr + y * dstStride);
                    int wRow = y * dstStride, lRow = y * w;
                    int gy0 = 0, gy1 = 0; float fy = 0f;
                    if (doHdr)
                    {
                        float gyf = y * hdrScaleY;
                        gy0 = (int)gyf; if (gy0 >= hdrH - 1) gy0 = hdrH - 2;
                        gy1 = gy0 + 1; fy = gyf - gy0;
                    }

                    for (int x = 0; x < w; x++)
                    {
                        byte* sp = sRow + x * 3;
                        float b = lutB[sp[0]], g = lutG[sp[1]], r = lutR[sp[2]];

                        if (doHdr)
                        {
                            float gxf = x * hdrScaleX;
                            int gx0 = (int)gxf; if (gx0 >= hdrW - 1) gx0 = hdrW - 2;
                            float fx = gxf - gx0;
                            float* r0p = hdrBase + gy0 * hdrW + gx0;
                            float* r1p = hdrBase + gy1 * hdrW + gx0;
                            float h0 = r0p[0] + (r0p[1] - r0p[0]) * fx;
                            float h1 = r1p[0] + (r1p[1] - r1p[0]) * fx;
                            float baseL = h0 + (h1 - h0) * fy;
                            float curL = (0.299f * r + 0.587f * g + 0.114f * b) * (1.0f / 255.0f);
                            if (curL > 0.015f)
                            {
                                float comp = (float)Math.Pow(baseL, hdrPow);
                                if (baseL > 0.62f) comp -= (baseL - 0.62f) * 0.25f * hdrAmt;
                                float targetL = comp + (curL - baseL) * (1.0f + 0.42f * hdrAmt);
                                float gain = targetL / curL;
                                if (gain < 0.55f) gain = 0.55f; else if (gain > 2.15f) gain = 2.15f;
                                r *= gain; g *= gain; b *= gain;
                            }
                        }

                    if (doMono)
                    {
                        float m = r * 0.34f + g * 0.56f + b * 0.10f;
                        r = m; g = m; b = m;
                    }
                    else if (doVib)
                    {
                        float maxC = r > g ? (r > b ? r : b) : (g > b ? g : b);
                        float minC = r < g ? (r < b ? r : b) : (g < b ? g : b);
                        float sat = maxC > 1.0f ? (maxC - minC) / maxC : 0.0f;
                        // Dampen vibrance on skin/warm-orange hue range (r > g > b) to prevent oversaturated faces/stage lights
                        bool isWarmSkinHue = (vibBase > 0 && r > g && g > b && (r - b) > 15.0f && (r - g) < 85.0f);
                        float vibAmt = isWarmSkinHue ? vibBase * SkinToneVibranceDampen : vibBase;
                        float vibScale = 1.0f + vibAmt * (1.0f - sat);
                        float avg = (r + g + b) * 0.33333334f;
                        r = avg + (r - avg) * vibScale;
                        g = avg + (g - avg) * vibScale;
                        b = avg + (b - avg) * vibScale;
                    }

                    if (doVig)
                    {
                        float r2 = dx2Arr[x] + dy2;
                        if (r2 > 1.35f) r2 = 1.35f;
                        float vig = vigCenterBoost - vigStrength * r2;
                        r *= vig; g *= vig; b *= vig;
                    }

                    float addNoise = DitherTable[((x & 3) << 2) | ditherY | (((x >> 2) & 1) << 4)];
                    if (doGrain)
                    {
                        uint h0 = ((uint)x * 374761393u + yHash);
                        h0 = (h0 ^ (h0 >> 13)) * 1274126177u;
                        addNoise += (((int)(h0 ^ (h0 >> 16)) & 255) * 0.007843137f - 1.0f) * grainAmt;
                    }

                    int ri = (int)(r + addNoise + 0.5f); if (ri < 0) ri = 0; else if (ri > 255) ri = 255;
                    int gi = (int)(g + addNoise + 0.5f); if (gi < 0) gi = 0; else if (gi > 255) gi = 255;
                    int bi = (int)(b + addNoise + 0.5f); if (bi < 0) bi = 0; else if (bi > 255) bi = 255;

                    if (!needPass2)
                    {
                        byte* dp = dRow + x * 3;
                        dp[0] = (byte)bi; dp[1] = (byte)gi; dp[2] = (byte)ri;
                    }
                    else
                    {
                        int wi = wRow + x * 3;
                        work[wi] = (byte)bi; work[wi + 1] = (byte)gi; work[wi + 2] = (byte)ri;
                        lumMap[lRow + x] = (byte)((77 * ri + 150 * gi + 29 * bi) >> 8);
                    }
                }
            };

                if (useParallel) Parallel.For(0, h, pass1Row);
                else for (int y = 0; y < h; y++) pass1Row(y);
            }

            if (!needPass2) return;

            byte[] clarityBlur = null;
            if (doClarity)
            {
                scratch.EnsureBlur(w * h);
                // Two-pass box blur approximates a smooth Gaussian to eliminate halo artifacts
                int rad = Math.Max(2, Math.Min(18, Math.Min(w, h) / 135));
                SeparableBoxBlur(lumMap, scratch.BlurA, scratch.BlurTmp, w, h, rad, useParallel);
                SeparableBoxBlur(scratch.BlurA, scratch.BlurB, scratch.BlurTmp, w, h, rad, useParallel);
                clarityBlur = scratch.BlurB;
            }

            float sharpF = (float)cfg.Sharpen;
            float clarF = (float)(cfg.Clarity * 1.05);
            fixed (byte* workPtr = work)
            fixed (byte* lumPtr = lumMap)
            fixed (byte* clarPtr = clarityBlur)
            {
                byte* wBase = workPtr;
                byte* lBase = lumPtr;
                byte* cBase = clarPtr;
                Action<int> pass2Row = y =>
                {
                    byte* dRow = dstPtr + y * dstStride;
                    byte* wRow = wBase + y * dstStride;
                    if (y == 0 || y == h - 1)
                    {
                        Buffer.MemoryCopy(wRow, dRow, dstStride, w * 3);
                        return;
                    }
                    dRow[0] = wRow[0]; dRow[1] = wRow[1]; dRow[2] = wRow[2];
                    byte* lPrev = lBase + (y - 1) * w;
                    byte* lCurr = lBase + y * w;
                    byte* lNext = lBase + (y + 1) * w;
                    byte* cCurr = doClarity ? (cBase + y * w) : null;

                    for (int x = 1; x < w - 1; x++)
                    {
                        int c = lCurr[x];
                        int add = 0;
                        if (doClarity)
                        {
                            float midW = (c * (255 - c)) * 0.0000615f;
                            add += (int)((c - cCurr[x]) * clarF * midW);
                        }
                        if (doSharpen)
                        {
                            int blur = (lPrev[x - 1] + (lPrev[x] << 1) + lPrev[x + 1] +
                                        (lCurr[x - 1] << 1) + (c << 2) + (lCurr[x + 1] << 1) +
                                        lNext[x - 1] + (lNext[x] << 1) + lNext[x + 1]) >> 4;
                            int diff = c - blur;
                            if (diff > 3 || diff < -3) add += (int)(diff * sharpF);
                        }

                        int o = x * 3;
                        if (add != 0)
                        {
                            int b0 = wRow[o] + add; dRow[o] = (byte)(b0 < 0 ? 0 : (b0 > 255 ? 255 : b0));
                            int g0 = wRow[o + 1] + add; dRow[o + 1] = (byte)(g0 < 0 ? 0 : (g0 > 255 ? 255 : g0));
                            int r0 = wRow[o + 2] + add; dRow[o + 2] = (byte)(r0 < 0 ? 0 : (r0 > 255 ? 255 : r0));
                        }
                        else
                        {
                            dRow[o] = wRow[o]; dRow[o + 1] = wRow[o + 1]; dRow[o + 2] = wRow[o + 2];
                        }
                    }
                    int ro = (w - 1) * 3;
                    dRow[ro] = wRow[ro]; dRow[ro + 1] = wRow[ro + 1]; dRow[ro + 2] = wRow[ro + 2];
                };

                if (useParallel) Parallel.For(0, h, pass2Row);
                else for (int y = 0; y < h; y++) pass2Row(y);
            }
        }

        private static void WriteBytesAtomic(string dstPath, byte[] bytes)
        {
            string tmpPath = dstPath + "." + Process.GetCurrentProcess().Id + ".tmp";
            try
            {
                File.WriteAllBytes(tmpPath, bytes);
                if (File.Exists(dstPath)) File.Delete(dstPath);
                File.Move(tmpPath, dstPath);
            }
            catch
            {
                try { if (File.Exists(tmpPath)) File.Delete(tmpPath); } catch { }
                throw;
            }
        }

        public static void SaveJpeg(Bitmap bmp, string dstPath, int quality, int maxFileSizeKB = 0, List<PropertyItem> safeExif = null)
        {
            ApplySafeExif(bmp, safeExif);
            int qMax = Math.Max(50, Math.Min(100, quality));
            if (maxFileSizeKB <= 0)
            {
                WriteBytesAtomic(dstPath, ToJpegBytes(bmp, qMax));
                return;
            }

            long limitBytes = (long)maxFileSizeKB * 1024L;
            byte[] best = ToJpegBytes(bmp, qMax);
            if (best.Length <= limitBytes)
            {
                WriteBytesAtomic(dstPath, best);
                return;
            }

            int lo = 40, hi = qMax - 1;
            byte[] fit = null;
            while (lo <= hi)
            {
                int mid = (lo + hi) >> 1;
                byte[] cand = ToJpegBytes(bmp, mid);
                if (cand.Length <= limitBytes) { fit = cand; lo = mid + 1; }
                else hi = mid - 1;
            }
            if (fit != null)
            {
                WriteBytesAtomic(dstPath, fit);
                return;
            }

            byte[] q40 = ToJpegBytes(bmp, 40);
            double ratio = Math.Sqrt((double)limitBytes / Math.Max(1, q40.Length)) * 0.90;
            ratio = Math.Max(0.25, Math.Min(0.92, ratio));
            int nw = Math.Max(320, (int)Math.Round(bmp.Width * ratio));
            int nh = Math.Max(320, (int)Math.Round(bmp.Height * ratio));
            using (Bitmap small = new Bitmap(nw, nh, PixelFormat.Format24bppRgb))
            {
                using (Graphics g = Graphics.FromImage(small))
                {
                    g.CompositingMode = CompositingMode.SourceCopy;
                    g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                    g.PixelOffsetMode = PixelOffsetMode.HighQuality;
                    g.DrawImage(bmp, 0, 0, nw, nh);
                }
                ApplySafeExif(small, safeExif);
                byte[] finalBytes = ToJpegBytes(small, 78);
                if (finalBytes.Length > limitBytes)
                {
                    int slo = 35, shi = 77;
                    byte[] sfit = null;
                    while (slo <= shi)
                    {
                        int smid = (slo + shi) >> 1;
                        byte[] sc = ToJpegBytes(small, smid);
                        if (sc.Length <= limitBytes) { sfit = sc; slo = smid + 1; }
                        else shi = smid - 1;
                    }
                    finalBytes = sfit ?? ToJpegBytes(small, 35);
                }
                WriteBytesAtomic(dstPath, finalBytes);
            }
        }

        public static byte[] ToJpegBytes(Bitmap bmp, int quality)
        {
            using (MemoryStream ms = new MemoryStream(131072))
            using (EncoderParameters ep = new EncoderParameters(1))
            {
                ep.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, (long)quality);
                bmp.Save(ms, JpegCodec, ep);
                return ms.ToArray();
            }
        }

        public static List<string> PlanUniqueOutputNames(IList<string> srcPaths, string prefix, string outDir)
        {
            HashSet<string> used = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            if (!string.IsNullOrEmpty(outDir) && Directory.Exists(outDir))
            {
                try
                {
                    foreach (string existing in Directory.GetFiles(outDir))
                        used.Add(Path.GetFileName(existing));
                }
                catch { }
            }

            List<string> result = new List<string>(srcPaths.Count);
            for (int i = 0; i < srcPaths.Count; i++)
            {
                string baseName = string.IsNullOrEmpty(prefix)
                    ? Path.GetFileNameWithoutExtension(srcPaths[i])
                    : string.Format("{0}_{1:D3}", prefix, i + 1);
                string candidate = baseName + ".JPG";
                int suffix = 1;
                while (used.Contains(candidate))
                {
                    candidate = string.Format("{0}_{1}.JPG", baseName, suffix++);
                }
                used.Add(candidate);
                result.Add(candidate);
            }
            return result;
        }
    }

    internal class HwndOwner : IWin32Window
    {
        private readonly IntPtr hwnd;
        public HwndOwner(IntPtr h) { hwnd = h; }
        public IntPtr Handle { get { return hwnd; } }
    }

    internal static class WinFocus
    {
        [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
        [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
        [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
        [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder sb, int n);
        [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
        [DllImport("dwmapi.dll")] private static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int attrValue, int attrSize);
        public delegate bool EnumProc(IntPtr h, IntPtr l);

        public static void StyleTitleBar(IntPtr hwnd)
        {
            try
            {
                int dark = 1;
                DwmSetWindowAttribute(hwnd, 20, ref dark, 4);
                int col = 0x00212426; // #262421
                DwmSetWindowAttribute(hwnd, 35, ref col, 4);
            }
            catch { }
        }

        public static IntPtr FindAppWindow()
        {
            IntPtr found = IntPtr.Zero;
            EnumWindows((h, l) =>
            {
                if (!IsWindowVisible(h)) return true;
                StringBuilder sb = new StringBuilder(256);
                GetWindowText(h, sb, 256);
                if (sb.ToString().Contains("萨传修图水印助手")) { found = h; return false; }
                return true;
            }, IntPtr.Zero);
            return found;
        }

        public static IntPtr GetDialogOwner()
        {
            IntPtr app = FindAppWindow();
            if (app != IntPtr.Zero) return app;
            return GetForegroundWindow();
        }
    }

    internal static class ModernFolderPicker
    {
        [ComImport, Guid("DC1C5A9C-E88A-4dde-A5A1-60F82A20AEF7")]
        private class WinFileOpenDialog { }

        [ComImport, Guid("42f85136-db7e-439c-85f1-e4075d135fc8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        private interface IWinFileDialog
        {
            [PreserveSig] int Show(IntPtr owner);
            void SetFileTypes(); void SetFileTypeIndex(); void GetFileTypeIndex(); void Advise(); void Unadvise();
            void SetOptions(uint opts); void GetOptions(out uint opts);
            void SetDefaultFolder(IWinShellItem item); void SetFolder(IWinShellItem item); void GetFolder(out IWinShellItem item);
            void GetCurrentSelection(out IWinShellItem item);
            void SetFileName([MarshalAs(UnmanagedType.LPWStr)] string name);
            void GetFileName([MarshalAs(UnmanagedType.LPWStr)] out string name);
            void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string title);
            void SetOkButtonLabel([MarshalAs(UnmanagedType.LPWStr)] string label);
            void SetFileNameLabel([MarshalAs(UnmanagedType.LPWStr)] string label);
            void GetResult(out IWinShellItem item);
        }

        [ComImport, Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        private interface IWinShellItem
        {
            void BindToHandler(); void GetParent();
            void GetDisplayName(uint sigdn, [MarshalAs(UnmanagedType.LPWStr)] out string name);
        }

        [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
        private static extern int SHCreateItemFromParsingName(string path, IntPtr ctx, ref Guid riid, out IWinShellItem item);

        public static string Pick(IntPtr owner, string title, string initialDir)
        {
            IWinFileDialog dlg = null;
            try
            {
                dlg = (IWinFileDialog)new WinFileOpenDialog();
                uint opts; dlg.GetOptions(out opts);
                dlg.SetOptions(opts | 0x20u | 0x40u | 0x800u);
                if (!string.IsNullOrEmpty(title)) dlg.SetTitle(title);
                if (!string.IsNullOrEmpty(initialDir) && Directory.Exists(initialDir))
                {
                    Guid iid = new Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE");
                    IWinShellItem initItem;
                    if (SHCreateItemFromParsingName(initialDir, IntPtr.Zero, ref iid, out initItem) == 0 && initItem != null)
                        dlg.SetFolder(initItem);
                }
                if (dlg.Show(owner) != 0) return null;
                IWinShellItem res; dlg.GetResult(out res);
                if (res == null) return null;
                string path; res.GetDisplayName(0x80058000u, out path);
                return path;
            }
            catch
            {
                using (FolderBrowserDialog fbd = new FolderBrowserDialog { Description = title })
                {
                    if (!string.IsNullOrEmpty(initialDir) && Directory.Exists(initialDir)) fbd.SelectedPath = initialDir;
                    return fbd.ShowDialog() == DialogResult.OK ? fbd.SelectedPath : null;
                }
            }
            finally { if (dlg != null) Marshal.ReleaseComObject(dlg); }
        }
    }

    internal class BatchWorkerContext : IDisposable
    {
        public Bitmap WFull, BFull, WSimple, BSimple, WCustom, BCustom;
        public RetouchScratchBuffers Scratch = new RetouchScratchBuffers();
        public void Dispose()
        {
            if (WFull != null) WFull.Dispose();
            if (BFull != null) BFull.Dispose();
            if (WSimple != null) WSimple.Dispose();
            if (BSimple != null) BSimple.Dispose();
            if (WCustom != null) WCustom.Dispose();
            if (BCustom != null) BCustom.Dispose();
        }
        public Bitmap GetWhite(WatermarkStyle style) { return WCustom ?? (style == WatermarkStyle.Simple ? WSimple : WFull); }
        public Bitmap GetBlack(WatermarkStyle style) { return BCustom ?? (style == WatermarkStyle.Simple ? BSimple : BFull); }
    }

    internal sealed class LimitedReadStream : Stream
    {
        private readonly Stream inner;
        private long remaining;

        public LimitedReadStream(Stream inner, long length)
        {
            this.inner = inner;
            this.remaining = Math.Max(0L, length);
        }

        public override bool CanRead { get { return true; } }
        public override bool CanSeek { get { return false; } }
        public override bool CanWrite { get { return false; } }
        public override long Length { get { return remaining; } }
        public override long Position { get { return 0; } set { throw new NotSupportedException(); } }
        public override void Flush() { }
        public override long Seek(long offset, SeekOrigin origin) { throw new NotSupportedException(); }
        public override void SetLength(long value) { throw new NotSupportedException(); }
        public override void Write(byte[] buffer, int offset, int count) { throw new NotSupportedException(); }

        public override int Read(byte[] buffer, int offset, int count)
        {
            if (remaining <= 0 || count <= 0) return 0;
            int toRead = (int)Math.Min(count, remaining);
            int n = inner.Read(buffer, offset, toRead);
            if (n > 0) remaining -= n;
            return n;
        }
    }

    internal sealed class MiniHttpRequest
    {
        public Uri Url { get; set; }
        public NameValueCollection QueryString { get; set; }
        public NameValueCollection Headers { get; set; }
        public long ContentLength64 { get; set; }
        public bool HasEntityBody { get { return ContentLength64 > 0; } }
        public Stream InputStream { get; set; }
    }

    internal sealed class MiniHttpResponse
    {
        private readonly TcpClient client;
        private readonly Stream netStream;
        private readonly MemoryStream body = new MemoryStream();
        private bool closed;

        public int StatusCode { get; set; }
        public string ContentType { get; set; }
        public long ContentLength64 { get; set; }
        public NameValueCollection Headers { get; private set; }
        public Stream OutputStream { get { return body; } }

        public MiniHttpResponse(TcpClient client, Stream netStream)
        {
            this.client = client;
            this.netStream = netStream;
            this.StatusCode = 200;
            this.ContentLength64 = -1;
            this.Headers = new NameValueCollection(StringComparer.OrdinalIgnoreCase);
        }

        private static string ReasonPhrase(int code)
        {
            if (code == 200) return "OK";
            if (code == 400) return "Bad Request";
            if (code == 403) return "Forbidden";
            if (code == 404) return "Not Found";
            if (code == 413) return "Payload Too Large";
            if (code == 500) return "Internal Server Error";
            return "OK";
        }

        public void Close()
        {
            if (closed) return;
            closed = true;
            try
            {
                byte[] data = body.ToArray();
                StringBuilder sb = new StringBuilder();
                sb.Append("HTTP/1.1 ").Append(StatusCode).Append(' ').Append(ReasonPhrase(StatusCode)).Append("\r\n");
                if (!string.IsNullOrEmpty(ContentType))
                    sb.Append("Content-Type: ").Append(ContentType).Append("\r\n");
                sb.Append("Content-Length: ").Append(data.Length).Append("\r\n");
                sb.Append("Connection: close\r\n");
                foreach (string k in Headers.AllKeys)
                {
                    if (string.IsNullOrEmpty(k)) continue;
                    string v = Headers[k];
                    if (v != null) sb.Append(k).Append(": ").Append(v).Append("\r\n");
                }
                sb.Append("\r\n");
                byte[] hdrBytes = Encoding.ASCII.GetBytes(sb.ToString());
                netStream.Write(hdrBytes, 0, hdrBytes.Length);
                if (data.Length > 0) netStream.Write(data, 0, data.Length);
                netStream.Flush();
            }
            catch { }
            finally
            {
                try { body.Dispose(); } catch { }
                try { client.Close(); } catch { }
            }
        }
    }

    internal sealed class MiniHttpContext
    {
        public MiniHttpRequest Request { get; private set; }
        public MiniHttpResponse Response { get; private set; }

        private static string ReadAsciiLine(Stream s, int maxLen)
        {
            MemoryStream ms = new MemoryStream(128);
            int b;
            while ((b = s.ReadByte()) != -1)
            {
                if (b == '\n') break;
                if (b != '\r')
                {
                    if (ms.Length >= maxLen) throw new InvalidOperationException("Header too long");
                    ms.WriteByte((byte)b);
                }
            }
            if (b == -1 && ms.Length == 0) return null;
            return Encoding.ASCII.GetString(ms.ToArray());
        }

        private static NameValueCollection ParseQuery(string query)
        {
            NameValueCollection nvc = new NameValueCollection(StringComparer.OrdinalIgnoreCase);
            if (string.IsNullOrEmpty(query)) return nvc;
            string q = query[0] == '?' ? query.Substring(1) : query;
            if (q.Length == 0) return nvc;
            string[] parts = q.Split('&');
            foreach (string part in parts)
            {
                if (string.IsNullOrEmpty(part)) continue;
                int eq = part.IndexOf('=');
                string k = eq >= 0 ? part.Substring(0, eq) : part;
                string v = eq >= 0 ? part.Substring(eq + 1) : "";
                k = Uri.UnescapeDataString(k.Replace('+', ' '));
                v = Uri.UnescapeDataString(v.Replace('+', ' '));
                nvc.Add(k, v);
            }
            return nvc;
        }

        public static MiniHttpContext Parse(TcpClient client, int port)
        {
            client.ReceiveTimeout = 30000;
            client.SendTimeout = 30000;
            NetworkStream raw = client.GetStream();
            BufferedStream buf = new BufferedStream(raw, 65536);

            string reqLine = ReadAsciiLine(buf, 16384);
            if (string.IsNullOrEmpty(reqLine)) return null;
            string[] parts = reqLine.Split(' ');
            if (parts.Length < 2) return null;
            string rawTarget = parts[1];
            if (!rawTarget.StartsWith("/")) rawTarget = "/" + rawTarget;

            NameValueCollection headers = new NameValueCollection(StringComparer.OrdinalIgnoreCase);
            int totalHdrBytes = 0;
            while (true)
            {
                string line = ReadAsciiLine(buf, 16384);
                if (line == null || line.Length == 0) break;
                totalHdrBytes += line.Length;
                if (totalHdrBytes > 65536) throw new InvalidOperationException("Headers too large");
                int colon = line.IndexOf(':');
                if (colon > 0)
                {
                    string hk = line.Substring(0, colon).Trim();
                    string hv = line.Substring(colon + 1).Trim();
                    headers.Add(hk, hv);
                }
            }

            long contentLen = 0;
            string clStr = headers["Content-Length"];
            if (!string.IsNullOrEmpty(clStr)) long.TryParse(clStr, out contentLen);

            string expect = headers["Expect"];
            if (!string.IsNullOrEmpty(expect) && expect.IndexOf("100-continue", StringComparison.OrdinalIgnoreCase) >= 0)
            {
                byte[] cont = Encoding.ASCII.GetBytes("HTTP/1.1 100 Continue\r\n\r\n");
                raw.Write(cont, 0, cont.Length);
                raw.Flush();
            }

            Uri uri = new Uri("http://127.0.0.1:" + port + rawTarget);
            MiniHttpRequest req = new MiniHttpRequest
            {
                Url = uri,
                QueryString = ParseQuery(uri.Query),
                Headers = headers,
                ContentLength64 = contentLen,
                InputStream = new LimitedReadStream(buf, contentLen)
            };
            return new MiniHttpContext
            {
                Request = req,
                Response = new MiniHttpResponse(client, raw)
            };
        }
    }

    internal class StudioServer
    {
        private readonly object stateLock = new object();
        private readonly object cacheLock = new object();
        private readonly object retouchLock = new object();
        private readonly JavaScriptSerializer json = new JavaScriptSerializer { MaxJsonLength = 32 * 1024 * 1024 };
        private readonly string apiToken;
        private int activePort;
        private TcpListener listener;
        private readonly byte[] htmlBytes;
        private volatile bool shutdownRequested;
        private DateTime lastPing = DateTime.UtcNow;
        private bool clientConnected;

        private List<string> photoFiles = new List<string>();
        private HashSet<string> skippedFiles = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        private HashSet<string> pickedFiles = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        private HashSet<string> rejectedFiles = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        private bool exportPickedOnly;
        private string refPhotoPath = "";
        private double refLumMean = 0.5, refRG = 1.0, refBG = 1.0;
        private Dictionary<string, ProcessSettings> photoOverrides = new Dictionary<string, ProcessSettings>(StringComparer.OrdinalIgnoreCase);
        private List<Dictionary<string, object>> customPresets = new List<Dictionary<string, object>>();

        private int currentIndex = -1;
        private string inputDir = "";
        private string outputDir = "";
        private bool outputManuallyEdited;

        private readonly Dictionary<string, Bitmap> previewCache = new Dictionary<string, Bitmap>(StringComparer.OrdinalIgnoreCase);
        private readonly LinkedList<string> previewLru = new LinkedList<string>();
        private readonly ConcurrentDictionary<string, byte[]> thumbCache = new ConcurrentDictionary<string, byte[]>(StringComparer.OrdinalIgnoreCase);
        private readonly ConcurrentDictionary<string, int> prefetchInFlight = new ConcurrentDictionary<string, int>(StringComparer.OrdinalIgnoreCase);

        private string cachedRetouchPath;
        private string cachedRetouchKey;
        private Bitmap cachedRetouchBmp;
        private string cachedHist64;

        private volatile bool configDirty;
        private DateTime lastConfigSave = DateTime.UtcNow;

        private Bitmap wmWhiteFull, wmBlackFull, wmWhiteSimple, wmBlackSimple;
        private Bitmap wmCustomWhite, wmCustomBlack;
        private ProcessSettings globalSettings = new ProcessSettings();

        private volatile bool batchRunning;
        private volatile bool batchCancel;
        private int batchDone, batchTotal, batchFail;
        private volatile string batchStatus = "";
        private volatile string batchDoneMsg = "";
        private string dropTempDir;
        private readonly List<string> pendingDropFiles = new List<string>();

        private static string AppDir { get { return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "SiiPhotoStudio"); } }
        private static string ConfigPath { get { return Path.Combine(AppDir, "settings.ini"); } }
        private static string PresetsPath { get { return Path.Combine(AppDir, "presets.json"); } }

        public StudioServer(string initialPath)
        {
            byte[] rnd = new byte[16];
            using (RandomNumberGenerator rng = RandomNumberGenerator.Create()) rng.GetBytes(rnd);
            apiToken = BitConverter.ToString(rnd).Replace("-", "").ToLowerInvariant();

            htmlBytes = Encoding.UTF8.GetBytes(PsdLoader.LoadEmbeddedText("ui.html"));
            wmWhiteFull = PsdLoader.LoadEmbeddedWatermark("wm_white.png");
            wmBlackFull = PsdLoader.LoadEmbeddedWatermark("wm_black.png");
            wmWhiteSimple = PsdLoader.LoadEmbeddedWatermark("wm_white_simple.png");
            wmBlackSimple = PsdLoader.LoadEmbeddedWatermark("wm_black_simple.png");
            MigrateLegacyFiles();
            LoadConfig();
            LoadCustomPresets();

            if (!string.IsNullOrEmpty(initialPath))
            {
                if (Directory.Exists(initialPath)) LoadFolder(initialPath, null);
                else if (File.Exists(initialPath) && IsSupported(initialPath)) LoadFolder(Path.GetDirectoryName(initialPath), initialPath);
            }
        }

        private static void MigrateLegacyFiles()
        {
            try
            {
                string oldCfg = Path.Combine(AppDir, "settings_v42.ini");
                if (!File.Exists(ConfigPath) && File.Exists(oldCfg)) File.Copy(oldCfg, ConfigPath);
                string oldPre = Path.Combine(AppDir, "presets_v45.json");
                if (!File.Exists(PresetsPath) && File.Exists(oldPre)) File.Copy(oldPre, PresetsPath);
            }
            catch { }
        }

        private ProcessSettings GetEffectiveSettings()
        {
            if (currentIndex >= 0 && currentIndex < photoFiles.Count)
            {
                ProcessSettings ov;
                if (photoOverrides.TryGetValue(photoFiles[currentIndex], out ov)) return ov;
            }
            return globalSettings;
        }

        private bool IsCurrentOverridden()
        {
            return currentIndex >= 0 && currentIndex < photoFiles.Count && photoOverrides.ContainsKey(photoFiles[currentIndex]);
        }

        private static bool IsSupported(string p)
        {
            string e = Path.GetExtension(p);
            return e != null && (e.Equals(".jpg", StringComparison.OrdinalIgnoreCase) || e.Equals(".jpeg", StringComparison.OrdinalIgnoreCase) || e.Equals(".png", StringComparison.OrdinalIgnoreCase));
        }

        public void Run()
        {
            string url = null;
            TcpListener l = new TcpListener(IPAddress.Loopback, 0);
            l.Start();
            int port = ((IPEndPoint)l.LocalEndpoint).Port;
            listener = l;
            activePort = port;
            url = "http://127.0.0.1:" + port + "/?token=" + apiToken;

            Thread srvThread = new Thread(ListenLoop) { IsBackground = true };
            srvThread.Start();

            Process edgeProc = LaunchEdgeApp(url);

            bool fallbackOpened = false;
            while (!shutdownRequested)
            {
                Thread.Sleep(400);
                if (configDirty && (DateTime.UtcNow - lastConfigSave).TotalMilliseconds > 1500)
                {
                    configDirty = false;
                    lastConfigSave = DateTime.UtcNow;
                    lock (stateLock) SaveConfig();
                }
                if (clientConnected && (DateTime.UtcNow - lastPing).TotalSeconds > 15) break;
                if (edgeProc != null && edgeProc.HasExited && !clientConnected)
                {
                    double elapsed = (DateTime.UtcNow - lastPing).TotalSeconds;
                    if (!fallbackOpened && elapsed > 3)
                    {
                        fallbackOpened = true;
                        try { Process.Start(new ProcessStartInfo(url) { UseShellExecute = true }); } catch { }
                    }
                    if (elapsed > 25) break;
                }
            }

            if (configDirty) { lock (stateLock) SaveConfig(); }
            try { listener.Stop(); } catch { }
            Cleanup();
        }

        private Process LaunchEdgeApp(string url)
        {
            string[] candidates = new string[]
            {
                @"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
                @"C:\Program Files\Microsoft\Edge\Application\msedge.exe"
            };
            string edge = null;
            foreach (string c in candidates) if (File.Exists(c)) { edge = c; break; }

            if (edge != null)
            {
                string profileDir = Path.Combine(Path.GetTempPath(), "SiiPhotoStudio_EdgeApp");
                string args = string.Format("--app=\"{0}\" --window-size=1360,880 --user-data-dir=\"{1}\" --no-first-run --disable-features=msEdgeSidebarV2", url, profileDir);
                Process p = Process.Start(new ProcessStartInfo(edge, args) { UseShellExecute = false });
                ThreadPool.QueueUserWorkItem(delegate
                {
                    for (int i = 0; i < 25; i++)
                    {
                        Thread.Sleep(200);
                        IntPtr hw = WinFocus.FindAppWindow();
                        if (hw != IntPtr.Zero)
                        {
                            WinFocus.StyleTitleBar(hw);
                            WinFocus.ShowWindow(hw, 9);
                            WinFocus.SetForegroundWindow(hw);
                            break;
                        }
                    }
                });
                return p;
            }
            Process.Start(new ProcessStartInfo(url) { UseShellExecute = true });
            return null;
        }

        private void ListenLoop()
        {
            while (!shutdownRequested)
            {
                try
                {
                    TcpClient client = listener.AcceptTcpClient();
                    ThreadPool.QueueUserWorkItem(delegate { ProcessTcpClient(client); });
                }
                catch { break; }
            }
        }

        private void ProcessTcpClient(TcpClient client)
        {
            MiniHttpContext ctx = null;
            try
            {
                ctx = MiniHttpContext.Parse(client, activePort);
                if (ctx == null) { try { client.Close(); } catch { } return; }
                HandleRequest(ctx);
            }
            catch
            {
                try { if (ctx != null) ctx.Response.Close(); else client.Close(); } catch { }
            }
        }

        private T RunStaDialog<T>(Func<IntPtr, T> fn)
        {
            T result = default(T);
            IntPtr ownerHwnd = WinFocus.GetDialogOwner();
            Thread t = new Thread(() =>
            {
                Application.EnableVisualStyles();
                result = fn(ownerHwnd);
            });
            t.SetApartmentState(ApartmentState.STA);
            t.Start();
            t.Join();
            if (ownerHwnd != IntPtr.Zero) WinFocus.SetForegroundWindow(ownerHwnd);
            return result;
        }

        private Bitmap GetOrLoadPreviewClone(string path)
        {
            lock (cacheLock)
            {
                Bitmap existing;
                if (previewCache.TryGetValue(path, out existing))
                {
                    previewLru.Remove(path);
                    previewLru.AddFirst(path);
                    return PhotoEngine.Clone24bpp(existing);
                }
            }
            Bitmap loaded = PhotoEngine.LoadUprightBitmap(path, 1400, true);
            lock (cacheLock)
            {
                Bitmap existing;
                if (previewCache.TryGetValue(path, out existing))
                {
                    loaded.Dispose();
                    previewLru.Remove(path);
                    previewLru.AddFirst(path);
                    return PhotoEngine.Clone24bpp(existing);
                }
                previewCache[path] = loaded;
                previewLru.AddFirst(path);
                while (previewLru.Count > 6)
                {
                    string oldest = previewLru.Last.Value;
                    previewLru.RemoveLast();
                    Bitmap oldBmp;
                    if (previewCache.TryGetValue(oldest, out oldBmp))
                    {
                        previewCache.Remove(oldest);
                        oldBmp.Dispose();
                    }
                }
                return PhotoEngine.Clone24bpp(loaded);
            }
        }

        private void PrefetchNeighbors(int idx)
        {
            List<string> targets = new List<string>();
            lock (stateLock)
            {
                if (photoFiles.Count <= 1) return;
                int next = (idx + 1) % photoFiles.Count;
                int prev = (idx - 1 + photoFiles.Count) % photoFiles.Count;
                targets.Add(photoFiles[next]);
                if (prev != next) targets.Add(photoFiles[prev]);
            }
            foreach (string p in targets)
            {
                string pathCopy = p;
                lock (cacheLock) { if (previewCache.ContainsKey(pathCopy)) continue; }
                if (!prefetchInFlight.TryAdd(pathCopy, 1)) continue;
                ThreadPool.QueueUserWorkItem(delegate
                {
                    try { using (Bitmap b = GetOrLoadPreviewClone(pathCopy)) { } }
                    catch { }
                    finally { int dummy; prefetchInFlight.TryRemove(pathCopy, out dummy); }
                });
            }
        }

        private byte[] GetOrBuildThumb(string path)
        {
            byte[] cached;
            if (thumbCache.TryGetValue(path, out cached)) return cached;
            using (Bitmap b = PhotoEngine.LoadUprightBitmap(path, 160, true))
            {
                byte[] jpg = PhotoEngine.ToJpegBytes(b, 78);
                if (thumbCache.Count < 400) thumbCache[path] = jpg;
                return jpg;
            }
        }

        private bool IsAuthorizedApiRequest(MiniHttpRequest req)
        {
            string hdrToken = req.Headers["X-SII-Token"];
            string qToken = req.QueryString["token"];
            if (!string.Equals(hdrToken, apiToken, StringComparison.Ordinal) &&
                !string.Equals(qToken, apiToken, StringComparison.Ordinal))
                return false;

            string origin = req.Headers["Origin"];
            if (!string.IsNullOrEmpty(origin))
            {
                string expected = "http://127.0.0.1:" + activePort;
                if (!string.Equals(origin, expected, StringComparison.OrdinalIgnoreCase))
                    return false;
            }
            return true;
        }

        private void HandleRequest(MiniHttpContext ctx)
        {
            try
            {
                string path = ctx.Request.Url.AbsolutePath;
                if (path == "/" || path == "/index.html")
                {
                    ctx.Response.ContentType = "text/html; charset=utf-8";
                    ctx.Response.ContentLength64 = htmlBytes.Length;
                    ctx.Response.OutputStream.Write(htmlBytes, 0, htmlBytes.Length);
                    ctx.Response.Close();
                    return;
                }

                if (!IsAuthorizedApiRequest(ctx.Request))
                {
                    ctx.Response.StatusCode = 403;
                    byte[] forbidden = Encoding.UTF8.GetBytes("{\"ok\":false,\"error\":\"Unauthorized\"}");
                    ctx.Response.ContentType = "application/json; charset=utf-8";
                    ctx.Response.OutputStream.Write(forbidden, 0, forbidden.Length);
                    ctx.Response.Close();
                    return;
                }

                lastPing = DateTime.UtcNow;
                clientConnected = true;

                if (path == "/api/loupe")
                {
                    int idx = -1; int.TryParse(ctx.Request.QueryString["idx"], out idx);
                    double nx = 0.5, ny = 0.5;
                    double.TryParse(ctx.Request.QueryString["nx"], System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out nx);
                    double.TryParse(ctx.Request.QueryString["ny"], System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out ny);
                    nx = Math.Max(0.0, Math.Min(1.0, nx));
                    ny = Math.Max(0.0, Math.Min(1.0, ny));
                    string filePath = null; ProcessSettings cfg;
                    lock (stateLock)
                    {
                        if (idx >= 0 && idx < photoFiles.Count) filePath = photoFiles[idx];
                        cfg = GetEffectiveSettings().Clone();
                    }
                    if (filePath == null) { ctx.Response.StatusCode = 404; ctx.Response.Close(); return; }
                    List<PropertyItem> _; bool __;
                    using (Bitmap full = PhotoEngine.LoadUprightBitmap(filePath, 0, false, ExifPolicy.StripAll, out _, out __))
                    {
                        int cw = Math.Min(360, full.Width), ch = Math.Min(360, full.Height);
                        int cx = Math.Max(0, Math.Min(full.Width - cw, (int)Math.Round(nx * full.Width) - cw / 2));
                        int cy = Math.Max(0, Math.Min(full.Height - ch, (int)Math.Round(ny * full.Height) - ch / 2));
                        using (Bitmap crop = full.Clone(new Rectangle(cx, cy, cw, ch), PixelFormat.Format24bppRgb))
                        using (Bitmap finalCrop = cfg.EnableRetouch ? PhotoEngine.RetouchOnly(crop, cfg, false) : PhotoEngine.Clone24bpp(crop))
                        {
                            byte[] jpg = PhotoEngine.ToJpegBytes(finalCrop, 92);
                            ctx.Response.ContentType = "image/jpeg";
                            ctx.Response.ContentLength64 = jpg.Length;
                            ctx.Response.OutputStream.Write(jpg, 0, jpg.Length);
                            ctx.Response.Close();
                        }
                    }
                    return;
                }

                if (path == "/api/thumb")
                {
                    int idx = -1; int.TryParse(ctx.Request.QueryString["idx"], out idx);
                    string filePath = null;
                    lock (stateLock) { if (idx >= 0 && idx < photoFiles.Count) filePath = photoFiles[idx]; }
                    if (filePath == null) { ctx.Response.StatusCode = 404; ctx.Response.Close(); return; }
                    byte[] jpg = GetOrBuildThumb(filePath);
                    ctx.Response.ContentType = "image/jpeg";
                    ctx.Response.Headers["Cache-Control"] = "public, max-age=300";
                    ctx.Response.ContentLength64 = jpg.Length;
                    ctx.Response.OutputStream.Write(jpg, 0, jpg.Length);
                    ctx.Response.Close();
                    return;
                }

                if (path == "/api/preview-orig")
                {
                    int idx = -1; int.TryParse(ctx.Request.QueryString["idx"], out idx);
                    string filePath = null;
                    lock (stateLock)
                    {
                        if (idx < 0) idx = currentIndex;
                        if (idx >= 0 && idx < photoFiles.Count) filePath = photoFiles[idx];
                    }
                    if (filePath == null) { ctx.Response.StatusCode = 404; ctx.Response.Close(); return; }
                    using (Bitmap bmp = GetOrLoadPreviewClone(filePath))
                    {
                        byte[] jpg = PhotoEngine.ToJpegBytes(bmp, 88);
                        ctx.Response.ContentType = "image/jpeg";
                        ctx.Response.Headers["Cache-Control"] = "public, max-age=300";
                        ctx.Response.ContentLength64 = jpg.Length;
                        ctx.Response.OutputStream.Write(jpg, 0, jpg.Length);
                        ctx.Response.Close();
                    }
                    return;
                }

                if (path == "/api/preview-img")
                {
                    Stopwatch sw = Stopwatch.StartNew();
                    string bodyStr = "";
                    if (ctx.Request.HasEntityBody)
                        using (StreamReader sr = new StreamReader(ctx.Request.InputStream, Encoding.UTF8)) bodyStr = sr.ReadToEnd();
                    Dictionary<string, object> req = string.IsNullOrWhiteSpace(bodyStr) ? new Dictionary<string, object>() : json.Deserialize<Dictionary<string, object>>(bodyStr);

                    string filePath = null; int idxSnap = -1;
                    ProcessSettings cfg; Bitmap wmW, wmB; string wmInfo;
                    lock (stateLock)
                    {
                        ProcessSettings target = GetEffectiveSettings();
                        ParseSettingsInto(target, req);
                        globalSettings.ExportMaxSide = target.ExportMaxSide;
                        globalSettings.ExportPrefix = target.ExportPrefix;
                        globalSettings.JpegQuality = target.JpegQuality;
                        globalSettings.MaxFileSizeKB = target.MaxFileSizeKB;
                        globalSettings.ExifMode = target.ExifMode;
                        if (ReferenceEquals(target, globalSettings)) configDirty = true;

                        if (currentIndex < 0 || currentIndex >= photoFiles.Count) { ctx.Response.StatusCode = 204; ctx.Response.Close(); return; }
                        idxSnap = currentIndex;
                        filePath = photoFiles[currentIndex];
                        cfg = target.Clone();
                        wmW = new Bitmap(GetActiveWhite(cfg.WmStyle));
                        wmB = new Bitmap(GetActiveBlack(cfg.WmStyle));
                        wmInfo = GetWmInfoText(cfg.WmStyle);
                    }

                    try
                    {
                        string rKey = cfg.RetouchKey();
                        Bitmap retouchedCopy = null;
                        string histStr = null;
                        lock (retouchLock)
                        {
                            if (cachedRetouchBmp != null &&
                                string.Equals(cachedRetouchPath, filePath, StringComparison.OrdinalIgnoreCase) &&
                                cachedRetouchKey == rKey)
                            {
                                retouchedCopy = PhotoEngine.Clone24bpp(cachedRetouchBmp);
                                histStr = cachedHist64;
                            }
                        }

                        if (retouchedCopy == null)
                        {
                            using (Bitmap srcClone = GetOrLoadPreviewClone(filePath))
                            {
                                Bitmap freshRetouched = PhotoEngine.RetouchOnly(srcClone, cfg, true);
                                string freshHist = PhotoEngine.ComputeHistogramRGB48(freshRetouched);
                                lock (retouchLock)
                                {
                                    if (cachedRetouchBmp != null) cachedRetouchBmp.Dispose();
                                    cachedRetouchBmp = freshRetouched;
                                    cachedRetouchPath = filePath;
                                    cachedRetouchKey = rKey;
                                    cachedHist64 = freshHist;
                                    retouchedCopy = PhotoEngine.Clone24bpp(cachedRetouchBmp);
                                    histStr = freshHist;
                                }
                            }
                        }

                        using (retouchedCopy)
                        {
                            string chosen; double lum;
                            PhotoEngine.ApplyWatermarkInPlace(retouchedCopy, wmW, wmB, cfg, out chosen, out lum);
                            byte[] jpg = PhotoEngine.ToJpegBytes(retouchedCopy, 89);
                            sw.Stop();

                            string wmDesc = chosen == "WHITE" ? "白色水印" : (chosen == "BLACK" ? "黑色水印" : "无水印");
                            string info = string.Format("{0} · 亮度 {1:F0}", wmDesc, lum);
                            string fileMeta = "";
                            try
                            {
                                FileInfo fi = new FileInfo(filePath);
                                fileMeta = fi.Length >= 1048576
                                    ? string.Format("{0:F1} MB", fi.Length / 1048576.0)
                                    : string.Format("{0} KB", Math.Max(1, fi.Length / 1024));
                            }
                            catch { }
                            ctx.Response.ContentType = "image/jpeg";
                            ctx.Response.Headers["X-Preview-Info"] = Uri.EscapeDataString(info);
                            ctx.Response.Headers["X-Wm-Info"] = Uri.EscapeDataString(wmInfo);
                            ctx.Response.Headers["X-Wm-Chosen"] = chosen;
                            ctx.Response.Headers["X-Render-Ms"] = sw.ElapsedMilliseconds.ToString();
                            ctx.Response.Headers["X-File-Meta"] = Uri.EscapeDataString(fileMeta);
                            if (!string.IsNullOrEmpty(histStr)) ctx.Response.Headers["X-Hist"] = histStr;
                            ctx.Response.ContentLength64 = jpg.Length;
                            ctx.Response.OutputStream.Write(jpg, 0, jpg.Length);
                            ctx.Response.Close();
                        }
                        PrefetchNeighbors(idxSnap);
                    }
                    finally { wmW.Dispose(); wmB.Dispose(); }
                    return;
                }

                if (path == "/api/drop-upload")
                {
                    const long MaxDropBytes = 50L * 1024 * 1024;
                    if (ctx.Request.ContentLength64 > MaxDropBytes)
                    {
                        ctx.Response.StatusCode = 413;
                        ctx.Response.Close();
                        return;
                    }
                    string rawName = Uri.UnescapeDataString(ctx.Request.QueryString["name"] ?? "photo.jpg");
                    string name = Path.GetFileName(rawName);
                    foreach (char bad in Path.GetInvalidFileNameChars()) name = name.Replace(bad, '_');
                    if (!IsSupported(name))
                    {
                        ctx.Response.StatusCode = 400;
                        ctx.Response.Close();
                        return;
                    }
                    bool isFirst = ctx.Request.QueryString["first"] == "1";
                    lock (stateLock)
                    {
                        if (string.IsNullOrEmpty(dropTempDir))
                            dropTempDir = Path.Combine(Path.GetTempPath(), "SiiPhotoStudio_Drop_" + Process.GetCurrentProcess().Id);
                        Directory.CreateDirectory(dropTempDir);
                        if (isFirst) pendingDropFiles.Clear();
                    }
                    string dst = Path.Combine(dropTempDir, name);
                    using (FileStream fs = new FileStream(dst, FileMode.Create, FileAccess.Write))
                    {
                        byte[] buf = new byte[65536];
                        long total = 0;
                        int read;
                        while ((read = ctx.Request.InputStream.Read(buf, 0, buf.Length)) > 0)
                        {
                            total += read;
                            if (total > MaxDropBytes) throw new InvalidOperationException("文件超过 50MB 上限");
                            fs.Write(buf, 0, read);
                        }
                    }
                    lock (stateLock) pendingDropFiles.Add(dst);
                    byte[] okBytes = Encoding.UTF8.GetBytes("{\"ok\":true}");
                    ctx.Response.ContentType = "application/json; charset=utf-8";
                    ctx.Response.OutputStream.Write(okBytes, 0, okBytes.Length);
                    ctx.Response.Close();
                    return;
                }

                string body = "";
                if (ctx.Request.HasEntityBody)
                    using (StreamReader sr = new StreamReader(ctx.Request.InputStream, Encoding.UTF8)) body = sr.ReadToEnd();
                Dictionary<string, object> reqObj = string.IsNullOrWhiteSpace(body) ? new Dictionary<string, object>() : json.Deserialize<Dictionary<string, object>>(body);
                object respObj = DispatchApi(path, reqObj);
                byte[] outBytes = Encoding.UTF8.GetBytes(json.Serialize(respObj));
                ctx.Response.ContentType = "application/json; charset=utf-8";
                ctx.Response.ContentLength64 = outBytes.Length;
                ctx.Response.OutputStream.Write(outBytes, 0, outBytes.Length);
                ctx.Response.Close();
            }
            catch (Exception ex)
            {
                try
                {
                    byte[] err = Encoding.UTF8.GetBytes(json.Serialize(new { ok = false, error = ex.Message }));
                    ctx.Response.ContentType = "application/json; charset=utf-8";
                    ctx.Response.OutputStream.Write(err, 0, err.Length);
                    ctx.Response.Close();
                }
                catch { }
            }
        }

        private object DispatchApi(string path, Dictionary<string, object> req)
        {
            if (path == "/api/ping") return new { ok = true };
            if (path == "/api/shutdown") { shutdownRequested = true; return new { ok = true }; }

            if (path == "/api/init")
            {
                lock (stateLock)
                {
                    return BuildStatePayload(true);
                }
            }

            if (path == "/api/set-flag")
            {
                int idx = GetInt(req, "idx", -1);
                string flag = GetStr(req, "flag", "none");
                lock (stateLock)
                {
                    if (idx < 0 || idx >= photoFiles.Count) idx = currentIndex;
                    if (idx < 0 || idx >= photoFiles.Count) return new { ok = false };
                    string p = photoFiles[idx];
                    pickedFiles.Remove(p);
                    rejectedFiles.Remove(p);
                    if (flag == "pick") pickedFiles.Add(p);
                    else if (flag == "reject") rejectedFiles.Add(p);
                    return new
                    {
                        ok = true,
                        files = BuildFileListSummary(),
                        pickedCount = pickedFiles.Count,
                        rejectedCount = rejectedFiles.Count,
                        status = GetStatusText()
                    };
                }
            }

            if (path == "/api/set-export-picked")
            {
                lock (stateLock) { exportPickedOnly = GetBool(req, "pickedOnly", false); }
                return new { ok = true, exportPickedOnly = exportPickedOnly };
            }

            if (path == "/api/set-reference")
            {
                bool clear = GetBool(req, "clear", false);
                lock (stateLock)
                {
                    if (clear || currentIndex < 0 || currentIndex >= photoFiles.Count)
                    {
                        refPhotoPath = "";
                        return new { ok = true, refIndex = -1, refName = "", status = GetStatusText() };
                    }
                    refPhotoPath = photoFiles[currentIndex];
                    AnalyzeThumbLightStats(refPhotoPath, out refLumMean, out refRG, out refBG);
                    return new
                    {
                        ok = true,
                        refIndex = currentIndex,
                        refName = Path.GetFileName(refPhotoPath),
                        status = GetStatusText()
                    };
                }
            }

            if (path == "/api/align-all")
            {
                string mode = GetStr(req, "mode", "all");
                lock (stateLock)
                {
                    if (string.IsNullOrEmpty(refPhotoPath) || !File.Exists(refPhotoPath))
                        return new { ok = false, error = "请先选定一张参考基准图" };
                    int aligned = 0;
                    foreach (string p in photoFiles)
                    {
                        if (string.Equals(p, refPhotoPath, StringComparison.OrdinalIgnoreCase)) continue;
                        if (rejectedFiles.Contains(p)) continue;
                        if (mode == "unmodified" && photoOverrides.ContainsKey(p)) continue;
                        double lum, rG, bG;
                        AnalyzeThumbLightStats(p, out lum, out rG, out bG);
                        double dEv = Math.Log(Math.Max(0.05, refLumMean) / Math.Max(0.05, lum)) / Math.Log(2.0);
                        dEv = Math.Max(-1.20, Math.Min(1.20, dEv));
                        double dWarmth = Math.Max(-0.35, Math.Min(0.35, (refRG - rG) * 0.45 - (refBG - bG) * 0.45));
                        double dTint = Math.Max(-0.25, Math.Min(0.25, ((refRG + refBG) * 0.5 - (rG + bG) * 0.5) * 0.35));
                        ProcessSettings ov = photoOverrides.ContainsKey(p) ? photoOverrides[p].Clone() : globalSettings.Clone();
                        ov.ExposureEV = Math.Max(-2.0, Math.Min(2.0, globalSettings.ExposureEV + dEv));
                        ov.Warmth = Math.Max(-0.6, Math.Min(0.6, globalSettings.Warmth + dWarmth));
                        ov.Tint = Math.Max(-0.5, Math.Min(0.5, globalSettings.Tint + dTint));
                        photoOverrides[p] = ov;
                        aligned++;
                    }
                    object payload = BuildStatePayload(true);
                    return new { ok = true, aligned = aligned, state = payload };
                }
            }

            if (path == "/api/save-settings")
            {
                lock (stateLock)
                {
                    ProcessSettings eff = GetEffectiveSettings();
                    ParseSettingsInto(eff, req);
                    if (ReferenceEquals(eff, globalSettings)) { SaveConfig(); configDirty = false; }
                }
                return new { ok = true };
            }

            if (path == "/api/toggle-override")
            {
                lock (stateLock)
                {
                    if (currentIndex < 0 || currentIndex >= photoFiles.Count) return new { ok = false };
                    string p = photoFiles[currentIndex];
                    bool nowOv;
                    if (photoOverrides.ContainsKey(p)) { photoOverrides.Remove(p); nowOv = false; }
                    else { photoOverrides[p] = globalSettings.Clone(); nowOv = true; }
                    ProcessSettings eff = GetEffectiveSettings();
                    return new
                    {
                        ok = true, index = currentIndex, overridden = nowOv,
                        overrideCount = photoOverrides.Count, settings = eff.ToDto(), status = GetStatusText()
                    };
                }
            }

            if (path == "/api/sync-all")
            {
                lock (stateLock)
                {
                    ParseSettingsInto(globalSettings, req);
                    photoOverrides.Clear();
                    SaveConfig();
                    configDirty = false;
                    return new
                    {
                        ok = true, overridden = false, overrideCount = 0,
                        files = BuildFileListSummary(), settings = globalSettings.ToDto(), status = GetStatusText()
                    };
                }
            }

            if (path == "/api/save-preset")
            {
                string name = GetStr(req, "name", "").Trim();
                object valsObj;
                if (string.IsNullOrEmpty(name) || !req.TryGetValue("values", out valsObj) || valsObj == null)
                    return new { ok = false, error = "请输入预设名称" };
                lock (stateLock)
                {
                    customPresets.RemoveAll(d => string.Equals(Convert.ToString(d["name"]), name, StringComparison.OrdinalIgnoreCase));
                    Dictionary<string, object> entry = new Dictionary<string, object>();
                    entry["name"] = name;
                    entry["values"] = valsObj;
                    customPresets.Add(entry);
                    if (customPresets.Count > 12) customPresets.RemoveAt(0);
                    SaveCustomPresets();
                    return new { ok = true, customPresets = customPresets };
                }
            }

            if (path == "/api/delete-preset")
            {
                string name = GetStr(req, "name", "").Trim();
                lock (stateLock)
                {
                    customPresets.RemoveAll(d => string.Equals(Convert.ToString(d["name"]), name, StringComparison.OrdinalIgnoreCase));
                    SaveCustomPresets();
                    return new { ok = true, customPresets = customPresets };
                }
            }

            if (path == "/api/pick-folder")
            {
                string picked = RunStaDialog(hwnd => ModernFolderPicker.Pick(hwnd, "选择包含照片的输入文件夹", inputDir));
                if (picked == null) return new { ok = false };
                lock (stateLock) { LoadFolder(picked, null); return BuildStatePayload(true); }
            }

            if (path == "/api/pick-photos")
            {
                string[] picked = RunStaDialog(hwnd =>
                {
                    using (OpenFileDialog ofd = new OpenFileDialog { Title = "选择要处理的照片（可多选）", Filter = "图片文件 (*.jpg;*.jpeg;*.png)|*.jpg;*.jpeg;*.png|所有文件 (*.*)|*.*", Multiselect = true })
                        return ofd.ShowDialog(new HwndOwner(hwnd)) == DialogResult.OK ? ofd.FileNames : null;
                });
                if (picked == null || picked.Length == 0) return new { ok = false };
                lock (stateLock) { LoadExplicitList(new List<string>(picked)); return BuildStatePayload(true); }
            }

            if (path == "/api/drop-commit")
            {
                lock (stateLock)
                {
                    if (pendingDropFiles.Count == 0) return new { ok = false };
                    LoadExplicitList(new List<string>(pendingDropFiles));
                    pendingDropFiles.Clear();
                    if (!outputManuallyEdited) outputDir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory), "萨传成片");
                    return BuildStatePayload(true);
                }
            }

            if (path == "/api/pick-output")
            {
                string picked = RunStaDialog(hwnd => ModernFolderPicker.Pick(hwnd, "选择成片输出文件夹", outputDir));
                if (picked == null) return new { ok = false };
                lock (stateLock) { outputDir = picked; outputManuallyEdited = true; }
                return new { ok = true, outputDir = picked };
            }

            if (path == "/api/set-output")
            {
                lock (stateLock) { outputDir = GetStr(req, "outputDir", outputDir); outputManuallyEdited = true; }
                return new { ok = true };
            }

            if (path == "/api/pick-wm")
            {
                bool isWhite = GetBool(req, "isWhite", true);
                string picked = RunStaDialog(hwnd =>
                {
                    using (OpenFileDialog ofd = new OpenFileDialog { Title = isWhite ? "选择浅色/白色水印 (PNG / PSD)" : "选择深色/黑色水印 (PNG / PSD)", Filter = "水印图片 (*.png;*.psd)|*.png;*.psd|所有文件 (*.*)|*.*" })
                        return ofd.ShowDialog(new HwndOwner(hwnd)) == DialogResult.OK ? ofd.FileName : null;
                });
                if (picked == null) return new { ok = false };
                try
                {
                    Bitmap loaded = PsdLoader.LoadWatermarkFile(picked);
                    lock (stateLock)
                    {
                        if (isWhite) { if (wmCustomWhite != null) wmCustomWhite.Dispose(); wmCustomWhite = loaded; }
                        else { if (wmCustomBlack != null) wmCustomBlack.Dispose(); wmCustomBlack = loaded; }
                        return new { ok = true, wmInfo = GetWmInfoText(GetEffectiveSettings().WmStyle) };
                    }
                }
                catch (Exception ex) { return new { ok = false, error = "加载水印失败：" + ex.Message }; }
            }

            if (path == "/api/reset-wm")
            {
                lock (stateLock)
                {
                    if (wmCustomWhite != null) { wmCustomWhite.Dispose(); wmCustomWhite = null; }
                    if (wmCustomBlack != null) { wmCustomBlack.Dispose(); wmCustomBlack = null; }
                    return new { ok = true, wmInfo = GetWmInfoText(GetEffectiveSettings().WmStyle) };
                }
            }

            if (path == "/api/nav")
            {
                int delta = GetInt(req, "delta", 1);
                lock (stateLock)
                {
                    if (photoFiles.Count == 0) return new { ok = false };
                    currentIndex = (currentIndex + delta + photoFiles.Count) % photoFiles.Count;
                    return BuildStatePayload(false);
                }
            }

            if (path == "/api/select")
            {
                int idx = GetInt(req, "index", 0);
                lock (stateLock)
                {
                    if (photoFiles.Count == 0 || idx < 0 || idx >= photoFiles.Count) return new { ok = false };
                    currentIndex = idx;
                    return BuildStatePayload(false);
                }
            }

            if (path == "/api/toggle-skip")
            {
                lock (stateLock)
                {
                    if (currentIndex < 0 || currentIndex >= photoFiles.Count) return new { ok = false };
                    string p = photoFiles[currentIndex];
                    bool nowSkipped;
                    if (skippedFiles.Contains(p)) { skippedFiles.Remove(p); nowSkipped = false; }
                    else { skippedFiles.Add(p); nowSkipped = true; }
                    return new { ok = true, index = currentIndex, skipped = nowSkipped, status = GetStatusText() };
                }
            }

            if (path == "/api/open-output")
            {
                string dir = GetStr(req, "outputDir", outputDir);
                if (!string.IsNullOrEmpty(dir) && Directory.Exists(dir))
                {
                    Process.Start("explorer.exe", "\"" + dir + "\"");
                    return new { ok = true };
                }
                return new { ok = false, error = "输出目录尚未创建，请先批量导出或选择已有目录" };
            }

            if (path == "/api/start-batch")
            {
                lock (stateLock)
                {
                    if (batchRunning) return new { ok = false, error = "已有任务正在运行" };
                    ProcessSettings activeTarget = GetEffectiveSettings();
                    ParseSettingsInto(activeTarget, req);
                    globalSettings.ExportMaxSide = activeTarget.ExportMaxSide;
                    globalSettings.ExportPrefix = activeTarget.ExportPrefix;
                    globalSettings.JpegQuality = activeTarget.JpegQuality;
                    globalSettings.MaxFileSizeKB = activeTarget.MaxFileSizeKB;
                    globalSettings.ExifMode = activeTarget.ExifMode;
                    SaveConfig();
                    configDirty = false;

                    string outD = GetStr(req, "outputDir", outputDir);
                    if (string.IsNullOrEmpty(outD)) return new { ok = false, error = "请指定输出目录" };
                    if (!string.IsNullOrEmpty(inputDir) && string.Equals(Path.GetFullPath(outD).TrimEnd('\\'), Path.GetFullPath(inputDir).TrimEnd('\\'), StringComparison.OrdinalIgnoreCase))
                        return new { ok = false, error = "输出目录不能与输入目录相同，以免覆盖原图" };

                    List<string> toExport = new List<string>();
                    foreach (string f in photoFiles)
                    {
                        if (skippedFiles.Contains(f)) continue;
                        if (rejectedFiles.Contains(f)) continue;
                        if (exportPickedOnly && !pickedFiles.Contains(f)) continue;
                        toExport.Add(f);
                    }
                    if (toExport.Count == 0) return new { ok = false, error = "没有可导出的照片（请检查跳过/废片/仅导出精选设置）" };

                    Directory.CreateDirectory(outD);
                    ProcessSettings globalSnap = globalSettings.Clone();
                    List<string> plannedNames = PhotoEngine.PlanUniqueOutputNames(toExport, globalSnap.ExportPrefix, outD);
                    Dictionary<string, ProcessSettings> ovSnap = new Dictionary<string, ProcessSettings>(StringComparer.OrdinalIgnoreCase);
                    foreach (KeyValuePair<string, ProcessSettings> kv in photoOverrides)
                    {
                        ProcessSettings c = kv.Value.Clone();
                        c.ExportMaxSide = globalSnap.ExportMaxSide;
                        c.ExportPrefix = globalSnap.ExportPrefix;
                        c.JpegQuality = globalSnap.JpegQuality;
                        c.MaxFileSizeKB = globalSnap.MaxFileSizeKB;
                        c.ExifMode = globalSnap.ExifMode;
                        ovSnap[kv.Key] = c;
                    }

                    int skipCnt = skippedFiles.Count;
                    batchRunning = true; batchCancel = false;
                    Interlocked.Exchange(ref batchDone, 0);
                    Interlocked.Exchange(ref batchFail, 0);
                    batchTotal = toExport.Count;
                    batchStatus = "正在并行加速导出..."; batchDoneMsg = "";

                    ThreadPool.QueueUserWorkItem(delegate
                    {
                        Stopwatch sw = Stopwatch.StartNew();
                        int wc = 0, bc = 0, rgbConv = 0;
                        ConcurrentQueue<string> manifestRows = new ConcurrentQueue<string>();
                        ConcurrentQueue<string> errors = new ConcurrentQueue<string>();

                        // Dynamic concurrency cap to keep 24MP peak memory safe on 8GB laptops
                        int maxWorkers = Math.Max(2, Math.Min(4, Environment.ProcessorCount / 3));
                        if (globalSnap.ExportMaxSide == 0) maxWorkers = Math.Min(3, maxWorkers);
                        if (toExport.Count == 1) maxWorkers = 1;
                        bool innerParallel = (maxWorkers == 1);
                        object wmCloneLock = new object();

                        try
                        {
                            ParallelOptions opts = new ParallelOptions { MaxDegreeOfParallelism = maxWorkers };
                            Parallel.For(0, toExport.Count, opts,
                                () =>
                                {
                                    lock (wmCloneLock)
                                    {
                                        return new BatchWorkerContext
                                        {
                                            WFull = new Bitmap(wmWhiteFull),
                                            BFull = new Bitmap(wmBlackFull),
                                            WSimple = new Bitmap(wmWhiteSimple),
                                            BSimple = new Bitmap(wmBlackSimple),
                                            WCustom = wmCustomWhite != null ? new Bitmap(wmCustomWhite) : null,
                                            BCustom = wmCustomBlack != null ? new Bitmap(wmCustomBlack) : null
                                        };
                                    }
                                },
                                (i, loopState, tls) =>
                                {
                                    if (batchCancel) { loopState.Stop(); return tls; }
                                    string srcPath = toExport[i];
                                    string outName = plannedNames[i];
                                    string dstPath = Path.Combine(outD, outName);
                                    bool isOv = ovSnap.ContainsKey(srcPath);
                                    ProcessSettings itemCfg = isOv ? ovSnap[srcPath] : globalSnap;
                                    Stopwatch itemSw = Stopwatch.StartNew();

                                    try
                                    {
                                        List<PropertyItem> safeExif; bool wasAdobeRgb;
                                        using (Bitmap srcBmp = PhotoEngine.LoadUprightBitmap(srcPath, globalSnap.ExportMaxSide, false, globalSnap.ExifMode, out safeExif, out wasAdobeRgb))
                                        {
                                            if (wasAdobeRgb) Interlocked.Increment(ref rgbConv);
                                            string chosen; double lum;
                                            using (Bitmap outBmp = PhotoEngine.ProcessBitmap(srcBmp, tls.GetWhite(itemCfg.WmStyle), tls.GetBlack(itemCfg.WmStyle), itemCfg, out chosen, out lum, innerParallel, tls.Scratch))
                                            {
                                                PhotoEngine.SaveJpeg(outBmp, dstPath, globalSnap.JpegQuality, globalSnap.MaxFileSizeKB, safeExif);
                                                if (chosen == "WHITE") Interlocked.Increment(ref wc);
                                                else if (chosen == "BLACK") Interlocked.Increment(ref bc);
                                                itemSw.Stop();
                                                manifestRows.Enqueue(CsvLine(Path.GetFileName(srcPath), outName, "OK", itemSw.ElapsedMilliseconds, chosen, isOv, wasAdobeRgb ? "AdobeRGB->sRGB" : ""));
                                            }
                                        }
                                        int d = Interlocked.Increment(ref batchDone);
                                        batchStatus = string.Format("并行导出中 ({0}/{1}) · {2}", d, toExport.Count, Path.GetFileName(srcPath));
                                    }
                                    catch (Exception ex)
                                    {
                                        itemSw.Stop();
                                        Interlocked.Increment(ref batchFail);
                                        string msg = Path.GetFileName(srcPath) + ": " + ex.Message;
                                        errors.Enqueue(msg);
                                        manifestRows.Enqueue(CsvLine(Path.GetFileName(srcPath), outName, "FAIL", itemSw.ElapsedMilliseconds, "NONE", isOv, ex.Message));
                                    }
                                    return tls;
                                },
                                tls => tls.Dispose());

                            sw.Stop();
                            WriteExportManifest(outD, manifestRows);

                            int okCnt = Volatile.Read(ref batchDone);
                            int failCnt = Volatile.Read(ref batchFail);
                            string exifDesc = globalSnap.ExifMode == ExifPolicy.StripAll ? "已剥离EXIF" : (globalSnap.ExifMode == ExifPolicy.CopyrightOnly ? "仅保留版权" : "已去GPS并保留安全EXIF");
                            string rgbNote = rgbConv > 0 ? string.Format("，AdobeRGB转sRGB {0}张", rgbConv) : "";

                            if (batchCancel)
                            {
                                batchStatus = string.Format("已取消（已完成 {0} 张，已生成 导出清单.csv）", okCnt);
                                batchDoneMsg = "批量导出已取消，已生成 导出清单.csv";
                            }
                            else if (failCnt > 0)
                            {
                                string firstErr; errors.TryDequeue(out firstErr);
                                batchStatus = string.Format("完成：成功 {0} 张，失败 {1} 张（{2}）· 详见 导出清单.csv", okCnt, failCnt, firstErr);
                                batchDoneMsg = string.Format("导出结束：成功 {0} 张，失败 {1} 张（详见 导出清单.csv）", okCnt, failCnt);
                            }
                            else
                            {
                                batchStatus = string.Format("完成！{0} 张耗时 {1:F1}s（白 {2}，黑 {3}，跳过 {4}{5}，{6}）", okCnt, sw.Elapsed.TotalSeconds, wc, bc, skipCnt, rgbNote, exifDesc);
                                batchDoneMsg = string.Format("导出完成！共 {0} 张（{1}），耗时 {2:F1} 秒", okCnt, exifDesc, sw.Elapsed.TotalSeconds);
                            }
                        }
                        catch (Exception ex) { batchStatus = "处理出错：" + ex.Message; batchDoneMsg = batchStatus; }
                        finally { batchRunning = false; }
                    });
                    return new { ok = true };
                }
            }

            if (path == "/api/cancel-batch") { batchCancel = true; return new { ok = true }; }
            if (path == "/api/batch-status")
            {
                return new
                {
                    ok = true,
                    running = batchRunning,
                    done = Volatile.Read(ref batchDone) + Volatile.Read(ref batchFail),
                    total = batchTotal,
                    status = batchStatus,
                    doneMsg = batchDoneMsg
                };
            }

            return new { ok = false, error = "Unknown endpoint" };
        }

        private static string CsvEscape(string s)
        {
            if (s == null) return "";
            if (s.IndexOfAny(new char[] { ',', '"', '\r', '\n' }) >= 0)
                return "\"" + s.Replace("\"", "\"\"") + "\"";
            return s;
        }

        private static string CsvLine(string src, string dst, string status, long ms, string wm, bool ov, string note)
        {
            return string.Join(",", CsvEscape(src), CsvEscape(dst), status, ms.ToString(), wm, ov ? "是" : "否", CsvEscape(note));
        }

        private static void WriteExportManifest(string outDir, ConcurrentQueue<string> rows)
        {
            try
            {
                List<string> lines = new List<string>(rows.Count + 1);
                lines.Add("原文件,输出文件,状态,耗时ms,水印,单张微调,备注/失败原因");
                string r;
                while (rows.TryDequeue(out r)) lines.Add(r);
                File.WriteAllLines(Path.Combine(outDir, "导出清单.csv"), lines, new UTF8Encoding(true));
            }
            catch { }
        }

        private void AnalyzeThumbLightStats(string filePath, out double lumMean, out double rG, out double bG)
        {
            lumMean = 0.5; rG = 1.0; bG = 1.0;
            try
            {
                byte[] jpg = thumbCache.ContainsKey(filePath) ? thumbCache[filePath] : null;
                if (jpg == null)
                {
                    List<PropertyItem> _; bool __;
                    using (Bitmap tb = PhotoEngine.LoadUprightBitmap(filePath, 180, false, ExifPolicy.StripAll, out _, out __))
                    {
                        jpg = PhotoEngine.ToJpegBytes(tb, 80);
                        if (thumbCache.Count < 400) thumbCache[filePath] = jpg;
                    }
                }
                using (MemoryStream ms = new MemoryStream(jpg))
                using (Bitmap bmp = new Bitmap(ms))
                {
                    double lSum = 0, rSum = 0, gSum = 0, bSum = 0; int cnt = 0;
                    int sx = Math.Max(1, bmp.Width / 40), sy = Math.Max(1, bmp.Height / 40);
                    for (int y = 0; y < bmp.Height; y += sy)
                    {
                        for (int x = 0; x < bmp.Width; x += sx)
                        {
                            Color c = bmp.GetPixel(x, y);
                            lSum += (0.299 * c.R + 0.587 * c.G + 0.114 * c.B) / 255.0;
                            rSum += c.R; gSum += c.G; bSum += c.B;
                            cnt++;
                        }
                    }
                    if (cnt > 0)
                    {
                        lumMean = Math.Max(0.05, Math.Min(0.95, lSum / cnt));
                        double gAvg = Math.Max(8.0, gSum / cnt);
                        rG = (rSum / cnt) / gAvg;
                        bG = (bSum / cnt) / gAvg;
                    }
                }
            }
            catch { }
        }

        private List<object> BuildFileListSummary()
        {
            List<object> list = new List<object>(photoFiles.Count);
            for (int i = 0; i < photoFiles.Count; i++)
            {
                string p = photoFiles[i];
                string flag = pickedFiles.Contains(p) ? "pick" : (rejectedFiles.Contains(p) ? "reject" : "none");
                list.Add(new
                {
                    i = i,
                    name = Path.GetFileName(p),
                    skipped = skippedFiles.Contains(p),
                    overridden = photoOverrides.ContainsKey(p),
                    flag = flag,
                    isRef = !string.IsNullOrEmpty(refPhotoPath) && string.Equals(refPhotoPath, p, StringComparison.OrdinalIgnoreCase)
                });
            }
            return list;
        }

        private object BuildStatePayload(bool includeFiles)
        {
            ProcessSettings eff = GetEffectiveSettings();
            int refIdx = string.IsNullOrEmpty(refPhotoPath) ? -1 : photoFiles.FindIndex(p => string.Equals(p, refPhotoPath, StringComparison.OrdinalIgnoreCase));
            return new
            {
                ok = true,
                count = photoFiles.Count,
                index = currentIndex,
                fileName = currentIndex >= 0 && currentIndex < photoFiles.Count ? Path.GetFileName(photoFiles[currentIndex]) : "",
                skipped = currentIndex >= 0 && currentIndex < photoFiles.Count && skippedFiles.Contains(photoFiles[currentIndex]),
                overridden = IsCurrentOverridden(),
                overrideCount = photoOverrides.Count,
                pickedCount = pickedFiles.Count,
                rejectedCount = rejectedFiles.Count,
                exportPickedOnly = exportPickedOnly,
                refIndex = refIdx,
                refName = refIdx >= 0 ? Path.GetFileName(photoFiles[refIdx]) : "",
                customPresets = customPresets,
                settings = eff.ToDto(),
                files = includeFiles ? BuildFileListSummary() : null,
                outputDir = outputDir,
                wmInfo = GetWmInfoText(eff.WmStyle),
                status = GetStatusText()
            };
        }

        private void LoadFolder(string folder, string selectFile)
        {
            try
            {
                if (string.IsNullOrEmpty(folder) || !Directory.Exists(folder)) return;
                inputDir = folder;
                if (!outputManuallyEdited || string.IsNullOrEmpty(outputDir)) outputDir = Path.Combine(folder, "成片");
                List<string> list = new List<string>();
                foreach (string f in Directory.GetFiles(folder)) if (IsSupported(f)) list.Add(f);
                list.Sort(StringComparer.OrdinalIgnoreCase);
                photoFiles = list;
                skippedFiles.Clear();
                pickedFiles.Clear();
                rejectedFiles.Clear();
                refPhotoPath = "";
                photoOverrides.Clear();
                ResetCaches();
                currentIndex = photoFiles.Count > 0 ? 0 : -1;
                if (!string.IsNullOrEmpty(selectFile))
                {
                    int idx = photoFiles.FindIndex(p => string.Equals(p, selectFile, StringComparison.OrdinalIgnoreCase));
                    if (idx >= 0) currentIndex = idx;
                }
            }
            catch { }
        }

        private void LoadExplicitList(List<string> files)
        {
            if (files == null || files.Count == 0) return;
            files.Sort(StringComparer.OrdinalIgnoreCase);
            inputDir = Path.GetDirectoryName(files[0]);
            if (!outputManuallyEdited || string.IsNullOrEmpty(outputDir)) outputDir = Path.Combine(inputDir, "成片");
            photoFiles = files;
            skippedFiles.Clear();
            pickedFiles.Clear();
            rejectedFiles.Clear();
            refPhotoPath = "";
            photoOverrides.Clear();
            ResetCaches();
            currentIndex = photoFiles.Count > 0 ? 0 : -1;
        }

        private void ResetCaches()
        {
            lock (cacheLock) { foreach (Bitmap b in previewCache.Values) b.Dispose(); previewCache.Clear(); previewLru.Clear(); }
            lock (retouchLock) { if (cachedRetouchBmp != null) { cachedRetouchBmp.Dispose(); cachedRetouchBmp = null; } cachedRetouchPath = null; cachedRetouchKey = null; cachedHist64 = null; }
            thumbCache.Clear();
        }

        private Bitmap GetActiveWhite(WatermarkStyle style) { return wmCustomWhite ?? (style == WatermarkStyle.Simple ? wmWhiteSimple : wmWhiteFull); }
        private Bitmap GetActiveBlack(WatermarkStyle style) { return wmCustomBlack ?? (style == WatermarkStyle.Simple ? wmBlackSimple : wmBlackFull); }

        private string GetWmInfoText(WatermarkStyle style)
        {
            string st = style == WatermarkStyle.Simple ? "精简版" : "完整版";
            if (wmCustomWhite != null && wmCustomBlack != null) return "自定义浅色 + 深色水印";
            if (wmCustomWhite != null) return "自定义浅色 + 内置黑（" + st + "）";
            if (wmCustomBlack != null) return "内置白（" + st + "）+ 自定义深色";
            return "内置萨传黑白水印 · " + st;
        }

        private string GetStatusText()
        {
            if (photoFiles.Count == 0) return "READY · 导入照片文件夹或拖入图片即可开始";
            int active = 0;
            foreach (string f in photoFiles)
            {
                if (skippedFiles.Contains(f) || rejectedFiles.Contains(f)) continue;
                if (exportPickedOnly && !pickedFiles.Contains(f)) continue;
                active++;
            }
            string ovPart = photoOverrides.Count > 0 ? string.Format(" · 微调 {0}", photoOverrides.Count) : "";
            string cullPart = (pickedFiles.Count > 0 || rejectedFiles.Count > 0)
                ? string.Format(" · 精选 {0} · 废片 {1}", pickedFiles.Count, rejectedFiles.Count) : "";
            string refPart = !string.IsNullOrEmpty(refPhotoPath) ? " · 已设基准" : "";
            return (skippedFiles.Count > 0 || rejectedFiles.Count > 0 || exportPickedOnly)
                ? string.Format("共 {0} 帧 · 将导出 {1} 张{2}{3}{4}", photoFiles.Count, active, cullPart, ovPart, refPart)
                : string.Format("已载入 {0} 帧{1}{2}{3} · P精选 · X废片 · 空格放大镜", photoFiles.Count, cullPart, ovPart, refPart);
        }

        private static void ParseSettingsInto(ProcessSettings target, Dictionary<string, object> req)
        {
            target.EnableRetouch = GetBool(req, "enableRetouch", target.EnableRetouch);
            target.AutoExposure = GetBool(req, "autoExposure", target.AutoExposure);
            target.AutoWB = GetBool(req, "autoWB", target.AutoWB);
            target.Monochrome = GetBool(req, "monochrome", target.Monochrome);
            target.ExposureEV = GetInt(req, "exposureEV", 0) / 100.0;
            target.Highlights = GetInt(req, "highlights", -8) / 100.0;
            target.Shadows = GetInt(req, "shadows", 10) / 100.0;
            target.Contrast = GetInt(req, "contrast", 14) / 100.0;
            target.Blacks = GetInt(req, "blacks", 0) / 100.0;
            target.Hdr = Math.Max(0.0, Math.Min(1.0, GetInt(req, "hdr", 0) / 100.0));
            target.CurveRgb = GetStr(req, "curveRgb", target.CurveRgb ?? "0,0;255,255");
            target.CurveR = GetStr(req, "curveR", target.CurveR ?? "0,0;255,255");
            target.CurveG = GetStr(req, "curveG", target.CurveG ?? "0,0;255,255");
            target.CurveB = GetStr(req, "curveB", target.CurveB ?? "0,0;255,255");
            target.Warmth = GetInt(req, "warmth", 0) / 100.0;
            target.Tint = GetInt(req, "tint", 0) / 100.0;
            target.Vibrance = GetInt(req, "vibrance", 12) / 100.0;
            target.Clarity = GetInt(req, "clarity", 8) / 100.0;
            target.Sharpen = GetInt(req, "sharpen", 20) / 100.0;
            target.Fade = GetInt(req, "fade", 0) / 100.0;
            target.Vignette = GetInt(req, "vignette", 4) / 100.0;
            target.Grain = GetInt(req, "grain", 0) / 100.0;
            target.WmMode = (WatermarkMode)GetInt(req, "wmMode", 0);
            target.WmStyle = (WatermarkStyle)GetInt(req, "wmStyle", 0);
            target.WmPosition = (WatermarkPosition)GetInt(req, "wmPos", 0);
            target.WmScale = GetInt(req, "wmScale", 14) / 100.0;
            target.WmMargin = GetInt(req, "wmMargin", 25) / 1000.0;
            target.WmOpacity = GetInt(req, "wmOpacity", 90) / 100.0;
            target.WmShadow = GetInt(req, "wmShadow", 100) / 100.0;
            target.ExportMaxSide = GetInt(req, "exportMaxSide", 0);
            target.ExportPrefix = GetStr(req, "exportPrefix", "");
            target.JpegQuality = Math.Max(70, Math.Min(100, GetInt(req, "jpegQuality", 95)));
            target.MaxFileSizeKB = Math.Max(0, GetInt(req, "maxFileSizeKB", 0));
            target.ExifMode = (ExifPolicy)Math.Max(0, Math.Min(2, GetInt(req, "exifMode", 0)));
        }

        private static int GetInt(Dictionary<string, object> d, string k, int def) { object v; return d != null && d.TryGetValue(k, out v) && v != null ? Convert.ToInt32(v) : def; }
        private static bool GetBool(Dictionary<string, object> d, string k, bool def) { object v; return d != null && d.TryGetValue(k, out v) && v != null ? Convert.ToBoolean(v) : def; }
        private static string GetStr(Dictionary<string, object> d, string k, string def) { object v; return d != null && d.TryGetValue(k, out v) && v != null ? Convert.ToString(v) : def; }

        private void LoadCustomPresets()
        {
            try
            {
                if (!File.Exists(PresetsPath)) return;
                string raw = File.ReadAllText(PresetsPath, Encoding.UTF8);
                List<Dictionary<string, object>> loaded = json.Deserialize<List<Dictionary<string, object>>>(raw);
                if (loaded != null) customPresets = loaded;
            }
            catch { }
        }

        private void SaveCustomPresets()
        {
            try
            {
                Directory.CreateDirectory(AppDir);
                File.WriteAllText(PresetsPath, json.Serialize(customPresets), Encoding.UTF8);
            }
            catch { }
        }

        private void LoadConfig()
        {
            try
            {
                if (!File.Exists(ConfigPath)) return;
                foreach (string line in File.ReadAllLines(ConfigPath, Encoding.UTF8))
                {
                    int eq = line.IndexOf('='); if (eq <= 0) continue;
                    string k = line.Substring(0, eq).Trim(), v = line.Substring(eq + 1).Trim();
                    int iv;
                    if (k == "EnableRetouch") globalSettings.EnableRetouch = (v == "1");
                    else if (k == "AutoExposure") globalSettings.AutoExposure = (v == "1");
                    else if (k == "AutoWB") globalSettings.AutoWB = (v == "1");
                    else if (k == "Monochrome") globalSettings.Monochrome = (v == "1");
                    else if (k == "ExposureEV" && int.TryParse(v, out iv)) globalSettings.ExposureEV = iv / 100.0;
                    else if (k == "Highlights" && int.TryParse(v, out iv)) globalSettings.Highlights = iv / 100.0;
                    else if (k == "Shadows" && int.TryParse(v, out iv)) globalSettings.Shadows = iv / 100.0;
                    else if (k == "Contrast" && int.TryParse(v, out iv)) globalSettings.Contrast = iv / 100.0;
                    else if (k == "Blacks" && int.TryParse(v, out iv)) globalSettings.Blacks = iv / 100.0;
                    else if (k == "Hdr" && int.TryParse(v, out iv)) globalSettings.Hdr = Math.Max(0.0, Math.Min(1.0, iv / 100.0));
                    else if (k == "CurveRgb") globalSettings.CurveRgb = v;
                    else if (k == "CurveR") globalSettings.CurveR = v;
                    else if (k == "CurveG") globalSettings.CurveG = v;
                    else if (k == "CurveB") globalSettings.CurveB = v;
                    else if (k == "Warmth" && int.TryParse(v, out iv)) globalSettings.Warmth = iv / 100.0;
                    else if (k == "Tint" && int.TryParse(v, out iv)) globalSettings.Tint = iv / 100.0;
                    else if (k == "Vibrance" && int.TryParse(v, out iv)) globalSettings.Vibrance = iv / 100.0;
                    else if (k == "Clarity" && int.TryParse(v, out iv)) globalSettings.Clarity = iv / 100.0;
                    else if (k == "Sharpen" && int.TryParse(v, out iv)) globalSettings.Sharpen = iv / 100.0;
                    else if (k == "Fade" && int.TryParse(v, out iv)) globalSettings.Fade = iv / 100.0;
                    else if (k == "Vignette" && int.TryParse(v, out iv)) globalSettings.Vignette = iv / 100.0;
                    else if (k == "Grain" && int.TryParse(v, out iv)) globalSettings.Grain = iv / 100.0;
                    else if (k == "WmMode" && int.TryParse(v, out iv)) globalSettings.WmMode = (WatermarkMode)iv;
                    else if (k == "WmStyle" && int.TryParse(v, out iv)) globalSettings.WmStyle = (WatermarkStyle)iv;
                    else if (k == "WmPos" && int.TryParse(v, out iv)) globalSettings.WmPosition = (WatermarkPosition)iv;
                    else if (k == "WmScale" && int.TryParse(v, out iv)) globalSettings.WmScale = iv / 100.0;
                    else if (k == "WmMargin" && int.TryParse(v, out iv)) globalSettings.WmMargin = iv / 1000.0;
                    else if (k == "WmOpacity" && int.TryParse(v, out iv)) globalSettings.WmOpacity = iv / 100.0;
                    else if (k == "WmShadow" && int.TryParse(v, out iv)) globalSettings.WmShadow = iv / 100.0;
                    else if (k == "ExportMaxSide" && int.TryParse(v, out iv)) globalSettings.ExportMaxSide = iv;
                    else if (k == "JpegQuality" && int.TryParse(v, out iv)) globalSettings.JpegQuality = iv;
                    else if (k == "MaxFileSizeKB" && int.TryParse(v, out iv)) globalSettings.MaxFileSizeKB = iv;
                    else if (k == "ExifMode" && int.TryParse(v, out iv)) globalSettings.ExifMode = (ExifPolicy)Math.Max(0, Math.Min(2, iv));
                }
            }
            catch { }
        }

        private void SaveConfig()
        {
            try
            {
                Directory.CreateDirectory(AppDir);
                File.WriteAllLines(ConfigPath, new string[]
                {
                    "EnableRetouch=" + (globalSettings.EnableRetouch ? "1" : "0"),
                    "AutoExposure=" + (globalSettings.AutoExposure ? "1" : "0"),
                    "AutoWB=" + (globalSettings.AutoWB ? "1" : "0"),
                    "Monochrome=" + (globalSettings.Monochrome ? "1" : "0"),
                    "ExposureEV=" + (int)Math.Round(globalSettings.ExposureEV * 100),
                    "Highlights=" + (int)Math.Round(globalSettings.Highlights * 100),
                    "Shadows=" + (int)Math.Round(globalSettings.Shadows * 100),
                    "Contrast=" + (int)Math.Round(globalSettings.Contrast * 100),
                    "Blacks=" + (int)Math.Round(globalSettings.Blacks * 100),
                    "Hdr=" + (int)Math.Round(globalSettings.Hdr * 100),
                    "CurveRgb=" + (globalSettings.CurveRgb ?? "0,0;255,255"),
                    "CurveR=" + (globalSettings.CurveR ?? "0,0;255,255"),
                    "CurveG=" + (globalSettings.CurveG ?? "0,0;255,255"),
                    "CurveB=" + (globalSettings.CurveB ?? "0,0;255,255"),
                    "Warmth=" + (int)Math.Round(globalSettings.Warmth * 100),
                    "Tint=" + (int)Math.Round(globalSettings.Tint * 100),
                    "Vibrance=" + (int)Math.Round(globalSettings.Vibrance * 100),
                    "Clarity=" + (int)Math.Round(globalSettings.Clarity * 100),
                    "Sharpen=" + (int)Math.Round(globalSettings.Sharpen * 100),
                    "Fade=" + (int)Math.Round(globalSettings.Fade * 100),
                    "Vignette=" + (int)Math.Round(globalSettings.Vignette * 100),
                    "Grain=" + (int)Math.Round(globalSettings.Grain * 100),
                    "WmMode=" + (int)globalSettings.WmMode,
                    "WmStyle=" + (int)globalSettings.WmStyle,
                    "WmPos=" + (int)globalSettings.WmPosition,
                    "WmScale=" + (int)Math.Round(globalSettings.WmScale * 100),
                    "WmMargin=" + (int)Math.Round(globalSettings.WmMargin * 1000),
                    "WmOpacity=" + (int)Math.Round(globalSettings.WmOpacity * 100),
                    "WmShadow=" + (int)Math.Round(globalSettings.WmShadow * 100),
                    "ExportMaxSide=" + globalSettings.ExportMaxSide,
                    "JpegQuality=" + globalSettings.JpegQuality,
                    "MaxFileSizeKB=" + globalSettings.MaxFileSizeKB,
                    "ExifMode=" + (int)globalSettings.ExifMode
                }, Encoding.UTF8);
            }
            catch { }
        }

        private void Cleanup()
        {
            ResetCaches();
            if (wmWhiteFull != null) wmWhiteFull.Dispose();
            if (wmBlackFull != null) wmBlackFull.Dispose();
            if (wmWhiteSimple != null) wmWhiteSimple.Dispose();
            if (wmBlackSimple != null) wmBlackSimple.Dispose();
            if (wmCustomWhite != null) wmCustomWhite.Dispose();
            if (wmCustomBlack != null) wmCustomBlack.Dispose();
            try { if (!string.IsNullOrEmpty(dropTempDir) && Directory.Exists(dropTempDir)) Directory.Delete(dropTempDir, true); } catch { }
        }
    }

    internal static class Program
    {
        [DllImport("user32.dll")] private static extern bool SetProcessDpiAwarenessContext(IntPtr value);
        [DllImport("user32.dll")] private static extern bool SetProcessDPIAware();

        private static void EnableHiDpi()
        {
            try { if (SetProcessDpiAwarenessContext(new IntPtr(-4))) return; } catch { }
            try { SetProcessDPIAware(); } catch { }
        }

        private static int RunSelfTest(string inPath, string outPath, int maxKB)
        {
            try
            {
                // 1. Test GPS stripping + Safe EXIF + AdobeRGB->sRGB
                string tmpIn = Path.Combine(Path.GetTempPath(), "sii_selftest_gps_in.jpg");
                using (Image raw = Image.FromFile(inPath))
                using (Bitmap tmpBmp = new Bitmap(raw))
                {
                    PropertyItem piMake = (PropertyItem)FormatterServices.GetUninitializedObject(typeof(PropertyItem));
                    piMake.Id = 0x010F; piMake.Type = 2;
                    byte[] makeBytes = Encoding.ASCII.GetBytes("LEICA CAMERA AG\0");
                    piMake.Len = makeBytes.Length; piMake.Value = makeBytes;
                    tmpBmp.SetPropertyItem(piMake);

                    PropertyItem piGps = (PropertyItem)FormatterServices.GetUninitializedObject(typeof(PropertyItem));
                    piGps.Id = 0x8825; piGps.Type = 4;
                    byte[] gpsBytes = BitConverter.GetBytes(12345);
                    piGps.Len = gpsBytes.Length; piGps.Value = gpsBytes;
                    tmpBmp.SetPropertyItem(piGps);

                    tmpBmp.Save(tmpIn, ImageFormat.Jpeg);
                }

                List<PropertyItem> safeExif; bool wasAdobeRgb;
                using (Bitmap wmW = PsdLoader.LoadEmbeddedWatermark("wm_white.png"))
                using (Bitmap wmB = PsdLoader.LoadEmbeddedWatermark("wm_black.png"))
                using (Bitmap src = PhotoEngine.LoadUprightBitmap(tmpIn, 0, false, ExifPolicy.SafeWhitelist, out safeExif, out wasAdobeRgb))
                {
                    ProcessSettings cfg = new ProcessSettings { MaxFileSizeKB = maxKB };
                    string chosen; double lum;
                    using (Bitmap outBmp = PhotoEngine.ProcessBitmap(src, wmW, wmB, cfg, out chosen, out lum, true))
                    {
                        PhotoEngine.SaveJpeg(outBmp, outPath, cfg.JpegQuality, cfg.MaxFileSizeKB, safeExif);
                        using (Image verify = Image.FromFile(outPath))
                        {
                            bool hasGps = Array.IndexOf(verify.PropertyIdList, 0x8825) >= 0;
                            bool hasMake = Array.IndexOf(verify.PropertyIdList, 0x010F) >= 0;
                            if (hasGps) throw new Exception("ASSERT_FAIL: GPS tag 0x8825 leaked!");
                            if (!hasMake) throw new Exception("ASSERT_FAIL: Whitelisted Make 0x010F missing!");
                        }

                        // 2. Test same-name conflict planner (a.jpg + a.png -> a.JPG, a_1.JPG)
                        List<string> planned = PhotoEngine.PlanUniqueOutputNames(new[] { @"C:\in\a.jpg", @"C:\in\a.png" }, "", null);
                        if (planned.Count != 2 || planned[0] != "a.JPG" || planned[1] != "a_1.JPG")
                            throw new Exception("ASSERT_FAIL: Name collision planner returned " + string.Join(",", planned));

                        // 3. Test Tone Curve LUT + Local HDR
                        float[] cLut = PhotoEngine.BuildCurveLut256("0,0;64,50;192,210;255,255");
                        if (cLut == null || cLut.Length != 256 || cLut[64] >= 0.25f || cLut[192] <= 0.78f)
                            throw new Exception("ASSERT_FAIL: Tone curve LUT evaluation invalid!");
                        ProcessSettings hdrCfg = new ProcessSettings { Hdr = 0.45, CurveRgb = "0,0;64,50;192,210;255,255" };
                        string hdrChosen; double hdrLum;
                        using (Bitmap hdrOut = PhotoEngine.ProcessBitmap(src, wmW, wmB, hdrCfg, out hdrChosen, out hdrLum, true))
                        {
                            if (hdrOut.Width != src.Width || hdrOut.Height != src.Height)
                                throw new Exception("ASSERT_FAIL: HDR output dimension mismatch!");
                        }

                        Console.WriteLine(string.Format("SELFTEST_OK wm={0} lum={1:F1} gpsStripped=True collisionSafe=True curveHdr=True", chosen, lum));
                    }
                }
                try { File.Delete(tmpIn); } catch { }
                return 0;
            }
            catch (Exception ex)
            {
                Console.WriteLine("SELFTEST_ERR: " + ex.Message + "\n" + ex.StackTrace);
                return 1;
            }
        }

        [STAThread]
        private static int Main(string[] args)
        {
            EnableHiDpi();
            if (args != null && args.Length >= 3 && args[0] == "--selftest")
            {
                int maxKB = 0;
                if (args.Length >= 4) int.TryParse(args[3], out maxKB);
                return RunSelfTest(args[1], args[2], maxKB);
            }

            if (args != null && args.Length >= 3 && args[0] == "--bench")
            {
                try
                {
                    string inDir = args[1], outDir = args[2];
                    Directory.CreateDirectory(outDir);
                    string[] files = Directory.GetFiles(inDir, "*.jpg");
                    Stopwatch sw = Stopwatch.StartNew();
                    using (Bitmap wMaster = PsdLoader.LoadEmbeddedWatermark("wm_white.png"))
                    using (Bitmap bMaster = PsdLoader.LoadEmbeddedWatermark("wm_black.png"))
                    {
                        ProcessSettings cfg = new ProcessSettings();
                        int maxW = Math.Max(2, Math.Min(3, Environment.ProcessorCount / 3));
                        object wmCloneLock = new object();
                        Parallel.For(0, files.Length, new ParallelOptions { MaxDegreeOfParallelism = maxW },
                            () =>
                            {
                                lock (wmCloneLock)
                                {
                                    return new BatchWorkerContext
                                    {
                                        WFull = new Bitmap(wMaster),
                                        BFull = new Bitmap(bMaster),
                                        WSimple = new Bitmap(wMaster),
                                        BSimple = new Bitmap(bMaster)
                                    };
                                }
                            },
                            (i, st, tls) =>
                            {
                                List<PropertyItem> safeExif; bool wasAdobe;
                                using (Bitmap src = PhotoEngine.LoadUprightBitmap(files[i], 0, false, ExifPolicy.SafeWhitelist, out safeExif, out wasAdobe))
                                {
                                    string chosen; double lum;
                                    using (Bitmap outBmp = PhotoEngine.ProcessBitmap(src, tls.WFull, tls.BFull, cfg, out chosen, out lum, false, tls.Scratch))
                                        PhotoEngine.SaveJpeg(outBmp, Path.Combine(outDir, Path.GetFileName(files[i])), 95, 0, safeExif);
                                }
                                return tls;
                            },
                            tls => tls.Dispose());
                    }
                    sw.Stop();
                    Console.WriteLine(string.Format("BENCH_OK count={0} ms={1}", files.Length, sw.ElapsedMilliseconds));
                    return 0;
                }
                catch (Exception ex)
                {
                    Console.WriteLine("BENCH_ERR: " + ex.Message + "\n" + ex.StackTrace);
                    return 1;
                }
            }

            bool createdNew;
            using (Mutex singleInst = new Mutex(true, "SiiPhotoStudio_SingleInstance_Mutex", out createdNew))
            {
                if (!createdNew)
                {
                    IntPtr existing = WinFocus.FindAppWindow();
                    if (existing != IntPtr.Zero)
                    {
                        WinFocus.ShowWindow(existing, 9);
                        WinFocus.SetForegroundWindow(existing);
                    }
                    else
                    {
                        MessageBox.Show("萨传修图水印助手已在运行中。", "提示", MessageBoxButtons.OK, MessageBoxIcon.Information);
                    }
                    return 0;
                }

                try
                {
                    string initPath = (args != null && args.Length >= 1) ? args[0] : null;
                    StudioServer srv = new StudioServer(initPath);
                    srv.Run();
                    return 0;
                }
                catch (Exception ex)
                {
                    MessageBox.Show("启动失败：" + ex.Message, "萨传修图水印助手", MessageBoxButtons.OK, MessageBoxIcon.Error);
                    return 1;
                }
            }
        }
    }
}
