// imagePipeline.js – High-Performance Image Optimization & Variant Pipeline for Vachana Kranti
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const sharp = require("sharp");
sharp.cache({ files: 0 });

const TARGET_READING_WIDTH = 1400;
const WEBP_QUALITY = 75;
const THUMB_120_SIZE = 120;
const THUMB_60_SIZE = 60;
const MAX_IMAGE_PIXELS = 100_000_000;
const MAX_IMAGE_DIMENSION = 20_000;
const ALLOWED_SHARP_FORMATS = new Set(["jpeg", "png", "webp", "gif", "tiff"]);

const MIME_MAP = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".gif": "image/gif"
};

// Deduplicate concurrent image processing for the same page target
const inFlightProcessing = new Map();

function mimeForExtension(ext) {
  return MIME_MAP[(ext || "").toLowerCase()] || "image/jpeg";
}

function writeFileAtomicallyFromSharp(sharpInstance, targetPath) {
  const tempPath = `${targetPath}.${process.pid}-${crypto.randomBytes(4).toString("hex")}.tmp`;
  return sharpInstance
    .toFile(tempPath)
    .then((info) => {
      try {
        fs.renameSync(tempPath, targetPath);
      } catch (err) {
        if (!fs.existsSync(targetPath)) throw err;
        try { fs.unlinkSync(tempPath); } catch {}
      }
      return info;
    })
    .catch((err) => {
      try { if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath); } catch {}
      throw err;
    });
}

/**
 * Validates that a buffer is a genuine, safe, decodable raster image (within pixel/dimension limits).
 * Protects against MIME/extension spoofing, corrupted uploads, and decompression bombs.
 */
async function validateImageBuffer(buffer, expectedExt = "") {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new Error("Empty or invalid image buffer.");
  }

  const ext = (expectedExt || "").toLowerCase();
  if (ext === ".ico") {
    const isIco = buffer.length >= 6 && buffer[0] === 0 && buffer[1] === 0 && (buffer[2] === 1 || buffer[2] === 2) && buffer[3] === 0;
    const isPng = buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]));
    if (!isIco && !isPng) {
      throw new Error("Invalid ICO file signature.");
    }
    return { format: "ico", size: buffer.length };
  }

  const meta = await sharp(buffer, { limitInputPixels: MAX_IMAGE_PIXELS }).metadata();
  if (!meta || !ALLOWED_SHARP_FORMATS.has(meta.format)) {
    throw new Error(`Unsupported or disguised image format (${meta?.format || "unknown"}).`);
  }
  if (!meta.width || !meta.height || meta.width > MAX_IMAGE_DIMENSION || meta.height > MAX_IMAGE_DIMENSION) {
    throw new Error("Image dimensions exceed safety limits.");
  }
  if (ext && [".jpg", ".jpeg"].includes(ext) && meta.format !== "jpeg") {
    throw new Error(`File extension (${ext}) does not match actual content (${meta.format}).`);
  }
  if (ext && ext !== ".jpg" && ext !== ".jpeg") {
    const expectedFmt = ext.slice(1);
    if (meta.format !== expectedFmt) {
      throw new Error(`File extension (${ext}) does not match actual content (${meta.format}).`);
    }
  }
  return meta;
}

/**
 * Ensures the standard directory structure for an edition's media assets
 * /data/issues/<id>/
 *   ├── original/
 *   ├── optimized/
 *   ├── thumbnails/
 *   └── archive/
 */
function initIssueImageDirectories(issueDir) {
  const dirs = {
    original: path.join(issueDir, "original"),
    optimized: path.join(issueDir, "optimized"),
    thumbnails: path.join(issueDir, "thumbnails"),
    archive: path.join(issueDir, "archive")
  };

  for (const dir of Object.values(dirs)) {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }

  return dirs;
}

/**
 * Optimizes an input newspaper scan into standard reading WebP and dedicated thumbnails.
 * Never overwrites the original scan.
 * 
 * @param {Buffer|string} input - Image buffer or source file path
 * @param {string} issueDir - Destination issue directory
 * @param {string} filename - Base filename, e.g. "01.jpg"
 * @returns {Promise<object>} Metadata of generated variants
 */
async function processPageImage(input, issueDir, filename) {
  const parsed = path.parse(filename);
  const baseName = parsed.name;
  const originalExt = (parsed.ext || ".jpg").toLowerCase();
  const dedupeKey = `${path.resolve(issueDir)}::${baseName}`;

  if (inFlightProcessing.has(dedupeKey)) {
    return inFlightProcessing.get(dedupeKey);
  }

  const work = (async () => {
    const dirs = initIssueImageDirectories(issueDir);

    const originalTarget = path.join(dirs.original, `${baseName}${originalExt}`);
    const optimizedTarget = path.join(dirs.optimized, `${baseName}.webp`);
    const thumb120Target = path.join(dirs.thumbnails, `${baseName}-120.webp`);
    const thumb60Target = path.join(dirs.thumbnails, `${baseName}-60.webp`);

    // Validate image BEFORE saving to original/
    const checkInput = fs.existsSync(originalTarget) ? originalTarget : input;
    const meta = await sharp(checkInput, { limitInputPixels: MAX_IMAGE_PIXELS }).metadata();
    if (!meta || !ALLOWED_SHARP_FORMATS.has(meta.format)) {
      throw new Error("Input buffer contains unsupported image format");
    }
    const originalWidth = meta.width || 2500;
    const originalHeight = meta.height || 4000;
    if (originalWidth > MAX_IMAGE_DIMENSION || originalHeight > MAX_IMAGE_DIMENSION) {
      throw new Error("Image dimensions exceed maximum allowed limits");
    }

    // 1. Preserve original file safely (never overwrite existing master scan)
    if (typeof input === "string") {
      if (path.resolve(input) !== path.resolve(originalTarget) && !fs.existsSync(originalTarget)) {
        fs.copyFileSync(input, originalTarget);
      }
    } else if (Buffer.isBuffer(input) && !fs.existsSync(originalTarget)) {
      const tmpOrig = `${originalTarget}.${process.pid}-${crypto.randomBytes(4).toString("hex")}.tmp`;
      fs.writeFileSync(tmpOrig, input);
      fs.renameSync(tmpOrig, originalTarget);
    }

    const pipelineInput = fs.existsSync(originalTarget) ? originalTarget : input;

    // 2. Generate Optimized WebP for standard reading (~1400px width)
    let optimizedMeta;
    if (!fs.existsSync(optimizedTarget)) {
      const optBuffer = await writeFileAtomicallyFromSharp(
        sharp(pipelineInput, { limitInputPixels: MAX_IMAGE_PIXELS })
          .rotate()
          .resize({
            width: Math.min(originalWidth, TARGET_READING_WIDTH),
            withoutEnlargement: true
          })
          .webp({ quality: WEBP_QUALITY, effort: 4 }),
        optimizedTarget
      );

      optimizedMeta = {
        path: path.relative(issueDir, optimizedTarget).replace(/\\/g, "/"),
        diskPath: optimizedTarget,
        width: optBuffer.width,
        height: optBuffer.height,
        size: optBuffer.size,
        mime: "image/webp"
      };
    } else {
      const stat = fs.statSync(optimizedTarget);
      optimizedMeta = {
        path: path.relative(issueDir, optimizedTarget).replace(/\\/g, "/"),
        diskPath: optimizedTarget,
        width: Math.min(originalWidth, TARGET_READING_WIDTH),
        height: Math.round((Math.min(originalWidth, TARGET_READING_WIDTH) / originalWidth) * originalHeight),
        size: stat.size,
        mime: "image/webp"
      };
    }

    // 3. Generate 120x120 Thumbnail (for carousel preview & cards)
    let thumb120Meta;
    if (!fs.existsSync(thumb120Target)) {
      const t120Buffer = await writeFileAtomicallyFromSharp(
        sharp(pipelineInput, { limitInputPixels: MAX_IMAGE_PIXELS })
          .rotate()
          .resize({
            width: THUMB_120_SIZE,
            height: THUMB_120_SIZE,
            fit: "cover",
            position: "top"
          })
          .webp({ quality: 75 }),
        thumb120Target
      );

      thumb120Meta = {
        path: path.relative(issueDir, thumb120Target).replace(/\\/g, "/"),
        diskPath: thumb120Target,
        width: THUMB_120_SIZE,
        height: THUMB_120_SIZE,
        size: t120Buffer.size,
        mime: "image/webp"
      };
    } else {
      thumb120Meta = {
        path: path.relative(issueDir, thumb120Target).replace(/\\/g, "/"),
        diskPath: thumb120Target,
        width: THUMB_120_SIZE,
        height: THUMB_120_SIZE,
        size: fs.statSync(thumb120Target).size,
        mime: "image/webp"
      };
    }

    // 4. Generate 60x60 Micro-Thumbnail (for quick dates & pagination)
    let thumb60Meta;
    if (!fs.existsSync(thumb60Target)) {
      const t60Buffer = await writeFileAtomicallyFromSharp(
        sharp(pipelineInput, { limitInputPixels: MAX_IMAGE_PIXELS })
          .rotate()
          .resize({
            width: THUMB_60_SIZE,
            height: THUMB_60_SIZE,
            fit: "cover",
            position: "top"
          })
          .webp({ quality: 75 }),
        thumb60Target
      );

      thumb60Meta = {
        path: path.relative(issueDir, thumb60Target).replace(/\\/g, "/"),
        diskPath: thumb60Target,
        width: THUMB_60_SIZE,
        height: THUMB_60_SIZE,
        size: t60Buffer.size,
        mime: "image/webp"
      };
    } else {
      thumb60Meta = {
        path: path.relative(issueDir, thumb60Target).replace(/\\/g, "/"),
        diskPath: thumb60Target,
        width: THUMB_60_SIZE,
        height: THUMB_60_SIZE,
        size: fs.statSync(thumb60Target).size,
        mime: "image/webp"
      };
    }

    return {
      original: {
        path: path.relative(issueDir, originalTarget).replace(/\\/g, "/"),
        diskPath: originalTarget,
        width: originalWidth,
        height: originalHeight,
        size: fs.existsSync(originalTarget) ? fs.statSync(originalTarget).size : 0,
        mime: mimeForExtension(originalExt)
      },
      optimized: optimizedMeta,
      thumbnail: thumb120Meta,
      thumbnailSmall: thumb60Meta
    };
  })();

  inFlightProcessing.set(dedupeKey, work);
  try {
    return await work;
  } finally {
    inFlightProcessing.delete(dedupeKey);
  }
}

/**
 * Resolves or lazily generates an image variant on demand.
 * 
 * @param {string} issueDir - Root issue directory
 * @param {string} variant - 'original' | 'optimized' | 'thumb-120' | 'thumb-60'
 * @param {string} pageFile - Base filename e.g. "01.jpg"
 * @param {string} fallbackOriginalPath - Path to master scan if variant is missing
 * @returns {Promise<{ diskPath: string, mime: string, size: number } | null>}
 */
async function resolveImageVariant(issueDir, variant, pageFile, fallbackOriginalPath) {
  const dirs = initIssueImageDirectories(issueDir);
  const parsed = path.parse(pageFile);
  const baseName = parsed.name.replace(/-(120|60)$/, "");

  let targetPath;
  let mime = "image/webp";

  if (variant === "optimized") {
    targetPath = path.join(dirs.optimized, `${baseName}.webp`);
  } else if (variant === "thumb-120" || variant === "thumbnail" || variant === "thumbnails") {
    targetPath = path.join(dirs.thumbnails, `${baseName}-120.webp`);
  } else if (variant === "thumb-60") {
    targetPath = path.join(dirs.thumbnails, `${baseName}-60.webp`);
  } else {
    // Original master scan
    const possibleExts = [parsed.ext, ".jpg", ".jpeg", ".png", ".webp", ".gif"].filter(Boolean);
    for (const ext of possibleExts) {
      const p = path.join(dirs.original, `${baseName}${ext}`);
      if (fs.existsSync(p)) {
        targetPath = p;
        mime = mimeForExtension(ext);
        break;
      }
    }
    if (!targetPath) {
      const ext = parsed.ext || ".jpg";
      targetPath = path.join(dirs.original, `${baseName}${ext}`);
      mime = mimeForExtension(ext);
    }
  }

  // If the variant already exists on disk, return it immediately
  if (fs.existsSync(targetPath)) {
    const stat = fs.statSync(targetPath);
    return { diskPath: targetPath, mime, size: stat.size };
  }

  // If not found, attempt on-demand generation from master source if available
  let masterSource = null;
  if (fallbackOriginalPath && fs.existsSync(fallbackOriginalPath)) {
    masterSource = fallbackOriginalPath;
  } else {
    // Check if original exists in original/
    const possibleExts = [".jpg", ".jpeg", ".png", ".webp", ".gif"];
    for (const ext of possibleExts) {
      const origCandidate = path.join(dirs.original, `${baseName}${ext}`);
      if (fs.existsSync(origCandidate)) {
        masterSource = origCandidate;
        break;
      }
    }
    // Check if original exists directly in issueDir
    if (!masterSource) {
      for (const ext of possibleExts) {
        const legacyCandidate = path.join(issueDir, `${baseName}${ext}`);
        if (fs.existsSync(legacyCandidate)) {
          masterSource = legacyCandidate;
          break;
        }
      }
    }
  }

  if (!masterSource) {
    return null;
  }

  const masterExt = path.parse(masterSource).ext || parsed.ext || ".jpg";
  await processPageImage(masterSource, issueDir, `${baseName}${masterExt}`);

  if (fs.existsSync(targetPath)) {
    return { diskPath: targetPath, mime, size: fs.statSync(targetPath).size };
  }

  return null;
}

module.exports = {
  TARGET_READING_WIDTH,
  WEBP_QUALITY,
  THUMB_120_SIZE,
  THUMB_60_SIZE,
  initIssueImageDirectories,
  processPageImage,
  resolveImageVariant,
  validateImageBuffer
};
