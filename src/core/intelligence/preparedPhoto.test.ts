import { describe, expect, it } from 'vitest';
import { createPreparedPhoto, photoAnalysisDataUrl, photoPreviewSource } from './preparedPhoto';
import { LANDSCAPE_JPEG_DATA_URL, readJpegDimensions } from './__fixtures__/jpegFixtures';

describe('PreparedPhoto identity boundary', () => {
  it('freezes the normalized image reference and returns it unchanged for preview and analysis', () => {
    const dimensions = readJpegDimensions(LANDSCAPE_JPEG_DATA_URL);
    const photo = createPreparedPhoto({
      dataUrl: LANDSCAPE_JPEG_DATA_URL,
      width: dimensions.width,
      height: dimensions.height,
    });

    expect(Object.isFrozen(photo)).toBe(true);
    expect(photoPreviewSource(photo).uri).toBe(photo.dataUrl);
    expect(photoAnalysisDataUrl(photo)).toBe(photo.dataUrl);
    expect(photoPreviewSource(photo).uri).toBe(LANDSCAPE_JPEG_DATA_URL);
  });

  it('rejects non-JPEG data and local file URIs at the prepared-photo boundary', () => {
    expect(() => createPreparedPhoto({
      dataUrl: 'data:image/png;base64,Zm9v',
      width: 16,
      height: 24,
    })).toThrow('Prepared photo must be a normalized JPEG data URL.');

    expect(() => createPreparedPhoto({
      dataUrl: 'file:///photos/source.jpg',
      width: 16,
      height: 24,
    })).toThrow('Prepared photo must be a normalized JPEG data URL.');
  });

  it('rejects invalid or unexpectedly large normalized dimensions', () => {
    for (const [width, height] of [[0, 24], [16, Number.NaN], [4096, 2048]]) {
      expect(() => createPreparedPhoto({
        dataUrl: LANDSCAPE_JPEG_DATA_URL,
        width,
        height,
      })).toThrow('Prepared photo dimensions are invalid.');
    }
  });
});
