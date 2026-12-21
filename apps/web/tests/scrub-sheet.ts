import type { Page } from '@playwright/test';

// An owned scrub-preview sheet (#673): `columns` × `rows` tiles of
// `width` × `height`, each a flat colour from its index (see sheetColour),
// as PNG bytes drawn by the page.
export async function scrubSheet(page: Page, columns: number, rows: number, width: number, height: number): Promise<Buffer> {
  const encoded = await page.evaluate(async ({ columns, rows, width, height }) => {
    const canvas = new OffscreenCanvas(columns * width, rows * height), context = canvas.getContext('2d')!;
    for (let index = 0; index < columns * rows; index++) {
      context.fillStyle = `rgb(${index * 4 % 256}, ${index * 7 % 256}, 200)`;
      context.fillRect((index % columns) * width, Math.floor(index / columns) * height, width, height);
    }
    const bytes = new Uint8Array(await (await canvas.convertToBlob({ type: 'image/png' })).arrayBuffer());
    let text = ''; for (const byte of bytes) text += String.fromCharCode(byte);
    return btoa(text);
  }, { columns, rows, width, height });
  return Buffer.from(encoded, 'base64');
}

// A tile's colour in scrubSheet, by its index in the sheet.
export const sheetColour = (index: number): number[] => [index * 4 % 256, index * 7 % 256, 200];
