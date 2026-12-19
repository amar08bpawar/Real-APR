/**
 * Client-side upload optimization & elapsed progress timer.
 * Downscales large phone/camera images before upload (keeping PDFs untouched)
 * to shrink network transfer and Gemini ingestion latency.
 */

const MIN_COMPRESS_BYTES = 300 * 1024; // 300 KB
const MAX_IMAGE_DIM = 1600;
const JPEG_QUALITY = 0.84;
const MIN_SAVINGS_RATIO = 0.92;

async function decodeImage(file) {
  if (typeof createImageBitmap === 'function') {
    const bitmap = await createImageBitmap(file);
    return {
      source: bitmap,
      width: bitmap.width,
      height: bitmap.height,
      cleanup: () => bitmap.close?.(),
    };
  }

  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      resolve({
        source: img,
        width: img.naturalWidth || img.width,
        height: img.naturalHeight || img.height,
        cleanup: () => URL.revokeObjectURL(url),
      });
    };
    img.onerror = (err) => {
      URL.revokeObjectURL(url);
      reject(err);
    };
    img.src = url;
  });
}

function canvasToJpegBlob(canvas, quality) {
  return new Promise((resolve) => {
    canvas.toBlob((blob) => resolve(blob), 'image/jpeg', quality);
  });
}

/**
 * Compresses large images (>300 KB) to JPEG max 1600px on the longest edge.
 * Falls back silently to the original File on PDFs, small images, or decode errors.
 */
export async function prepareFileForUpload(file) {
  const originalSize = file?.size || 0;
  if (
    !file ||
    file.type === 'application/pdf' ||
    !String(file.type || '').startsWith('image/') ||
    originalSize <= MIN_COMPRESS_BYTES
  ) {
    return { file, optimized: false, originalSize, finalSize: originalSize };
  }

  let decoded = null;
  try {
    decoded = await decodeImage(file);
    const { source, width, height } = decoded;
    if (!width || !height) {
      return { file, optimized: false, originalSize, finalSize: originalSize };
    }

    const scale = Math.min(1, MAX_IMAGE_DIM / Math.max(width, height));
    const targetW = Math.max(1, Math.round(width * scale));
    const targetH = Math.max(1, Math.round(height * scale));

    const canvas = document.createElement('canvas');
    canvas.width = targetW;
    canvas.height = targetH;

    const ctx = canvas.getContext('2d');
    if (!ctx) {
      return { file, optimized: false, originalSize, finalSize: originalSize };
    }

    // White backdrop ensures transparent PNG screenshots stay crisp as JPEG
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, targetW, targetH);
    ctx.drawImage(source, 0, 0, targetW, targetH);

    const blob = await canvasToJpegBlob(canvas, JPEG_QUALITY);
    if (!blob || blob.size >= originalSize * MIN_SAVINGS_RATIO) {
      return { file, optimized: false, originalSize, finalSize: originalSize };
    }

    const baseName = String(file.name || 'loan-offer').replace(/\.[^.]+$/, '');
    const optimizedFile = new File([blob], `${baseName}.jpg`, {
      type: 'image/jpeg',
      lastModified: file.lastModified || Date.now(),
    });

    return {
      file: optimizedFile,
      optimized: true,
      originalSize,
      finalSize: optimizedFile.size,
    };
  } catch {
    return { file, optimized: false, originalSize, finalSize: originalSize };
  } finally {
    decoded?.cleanup?.();
  }
}

/**
 * Updates a status text element every 200ms with live elapsed seconds.
 * Returns a stop() function to clear the interval and restore base text if needed.
 */
export function startElapsedTimer(el, baseText) {
  if (!el) return () => {};
  const startedAt = performance.now();
  el.textContent = `${baseText} (0.0s)`;

  const timerId = window.setInterval(() => {
    const secs = ((performance.now() - startedAt) / 1000).toFixed(1);
    el.textContent = `${baseText} (${secs}s)`;
  }, 200);

  return () => {
    window.clearInterval(timerId);
    el.textContent = baseText;
  };
}
