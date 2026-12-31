/**
 * Generate portrait iPhone launch images on the app background using sharp.
 *
 * Usage: node --import tsx scripts/generate-splash.ts
 */
import sharp from 'sharp';
import { mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { IPHONE_SCREENS } from '../src/lib/pwa/startupImages';

const PUBLIC = join(dirname(fileURLToPath(import.meta.url)), '..', 'public');

async function main() {
  await mkdir(join(PUBLIC, 'splash'), { recursive: true });
  for (const { width, height, ratio } of IPHONE_SCREENS) {
    const icon = await sharp(join(PUBLIC, 'icons/icon-512x512.png'))
      .resize(96 * ratio, 96 * ratio)
      .toBuffer();
    await sharp({
      create: {
        width: width * ratio,
        height: height * ratio,
        channels: 3,
        background: '#131313',
      },
    })
      .composite([{ input: icon, gravity: 'centre' }])
      .png({ palette: true })
      .toFile(join(PUBLIC, 'splash', `launch-${width * ratio}x${height * ratio}.png`));
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
