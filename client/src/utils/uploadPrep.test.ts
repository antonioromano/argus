import { describe, it, expect } from 'vitest';
import { isHeic, jpegName, prepareUpload } from './uploadPrep.js';

describe('uploadPrep', () => {
  it('recognises HEIC by type or by name', () => {
    expect(isHeic(new File(['x'], 'IMG_1.HEIC', { type: '' }))).toBe(true);
    expect(isHeic(new File(['x'], 'photo', { type: 'image/heif' }))).toBe(true);
    expect(isHeic(new File(['x'], 'IMG_1.jpg', { type: 'image/jpeg' }))).toBe(false);
  });

  it('renames a HEIC photo to .jpg', () => {
    expect(jpegName('IMG_0001.HEIC')).toBe('IMG_0001.jpg');
    expect(jpegName('photo')).toBe('photo.jpg');
  });

  it('passes every other file through as is', async () => {
    const pdf = new File(['%PDF-'], 'a.pdf', { type: 'application/pdf' });
    expect(await prepareUpload(pdf)).toBe(pdf);
  });
});
