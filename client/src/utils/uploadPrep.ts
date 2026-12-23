/**
 * Picked files that Claude Code can't read as they are, made readable before
 * upload. Today: iPhone photos in HEIC/HEIF, re-encoded as JPEG in the browser
 * (Safari decodes HEIC natively). Every other file passes through untouched.
 */

const HEIC = /\.(heic|heif)$/i;

export function isHeic(file: File): boolean {
  return /^image\/hei[cf]/i.test(file.type) || HEIC.test(file.name);
}

/** The JPEG name for a HEIC file: `IMG_0001.HEIC` → `IMG_0001.jpg`. */
export function jpegName(name: string): string {
  return HEIC.test(name) ? name.replace(HEIC, '.jpg') : `${name}.jpg`;
}

/** Rejects when the browser cannot decode the photo: the upload then shows as failed. */
export async function prepareUpload(file: File): Promise<File> {
  if (!isHeic(file)) return file;
  const bitmap = await createImageBitmap(file);
  try {
    const canvas = document.createElement('canvas');
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('No 2D canvas');
    ctx.drawImage(bitmap, 0, 0);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.9));
    if (!blob) throw new Error('Could not encode the photo');
    return new File([blob], jpegName(file.name), { type: 'image/jpeg' });
  } finally {
    bitmap.close();
  }
}
