const LANDSCAPE_JPEG_BASE64 =
  '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAAYACADASIAAhEBAxEB/8QAGAAAAwEBAAAAAAAAAAAAAAAAAAUHBgT/xAAxEAABAwMCAQgLAQAAAAAAAAABAgMRAAQFBiESExcyQVFVpNIUIjE0NWFidIGhsbL/xAAWAQEBAQAAAAAAAAAAAAAAAAAAAQT/xAAcEQACAgIDAAAAAAAAAAAAAAAAAQIREiExQVH/2gAMAwEAAhEDEQA/AKtd3b7V0tCFwkRAgdlZznBxXefh1eWnt/765+P4Kjulcc1lcyiyUEF5wHkg50NgSZ2PUNqzdN+CKcp43RRecHFd5+HV5a0GNyK71TDiXeNl1PGk8MSCJB9k1INYYUYLKNWyg2HHGg4eS6ESQOob+qf1VN0r8OxX2rf+KvKTEk4zxuxlesuru1qS2sgxuEnsFZvC6MtcHl2Miwm+ccZ4oSsiDKSnqT86KKhGt2dGo9LsakyDd5covGloaDQS2REAkzun6qb4ixVY+isJQ7ybLYbCljeAmBNFFBW7P//Z';

const PORTRAIT_JPEG_BASE64 =
  '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAAgABgDASIAAhEBAxEB/8QAGAAAAwEBAAAAAAAAAAAAAAAAAAUGBwP/xAAyEAAABAMFBQUJAAAAAAAAAAAAAQIDBBESBQcUFTETITVRshcyU3SDIiRBYWJxosHx/8QAFwEBAQEBAAAAAAAAAAAAAAAAAAECBP/EABwRAAMBAAIDAAAAAAAAAAAAAAECEQADMRIhQf/aAAwDAQACEQMRAD8A1aLi32opaELkkpSKRchxx8T4v4kEV4PAbR9LqSMwyh/LsXUmcq6Pp5z/AF/BzEgdmYqcjk+Pubb2Y2IW+2lTkyNREfslzAIy7bhSvOn0oALIZiG5neDwG0fS6khHgYbsizPZ++U0bSo9NtRKWnd3aC8tGzVRrjqXIdDzK5TSsiMjlL4H8yHPLVZVlmXw2D8KhNPeq00136CEA9j7isyEyi6Qu24Urzp9KACugbIwK0JYhGmG6yUpLZJSU92+RfYA1abiCb//2Q==';

export const LANDSCAPE_JPEG_DATA_URL = `data:image/jpeg;base64,${LANDSCAPE_JPEG_BASE64}`;
export const PORTRAIT_JPEG_DATA_URL = `data:image/jpeg;base64,${PORTRAIT_JPEG_BASE64}`;

function isStartOfFrameMarker(marker: number): boolean {
  return [0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker);
}

function isStandaloneMarker(marker: number): boolean {
  return marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7);
}

function findFrameDimensions(bytes: Uint8Array): { width: number; height: number } {
  let offset = 2;
  while (offset + 8 < bytes.length) {
    if (bytes[offset] !== 0xff) {
      offset += 1;
      continue;
    }

    const marker = bytes[offset + 1];
    offset += 2;
    if (marker === 0xd9 || marker === 0xda) break;
    if (isStandaloneMarker(marker)) continue;

    const segmentLength = (bytes[offset] << 8) | bytes[offset + 1];
    if (segmentLength < 2 || offset + segmentLength > bytes.length) {
      throw new Error('JPEG segment is malformed.');
    }
    if (isStartOfFrameMarker(marker)) {
      return {
        height: (bytes[offset + 3] << 8) | bytes[offset + 4],
        width: (bytes[offset + 5] << 8) | bytes[offset + 6],
      };
    }
    offset += segmentLength;
  }
  throw new Error('JPEG frame dimensions could not be decoded.');
}

export function readJpegDimensions(dataUrl: string): { width: number; height: number } {
  const match = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
  if (!match) throw new Error('Expected a base64 JPEG data URL.');

  const binary = atob(match[1]);
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  const hasJpegBounds = bytes.length >= 4 &&
    bytes[0] === 0xff && bytes[1] === 0xd8 &&
    bytes[bytes.length - 2] === 0xff && bytes[bytes.length - 1] === 0xd9;
  if (!hasJpegBounds) throw new Error('JPEG boundary markers are invalid.');

  return findFrameDimensions(bytes);
}
