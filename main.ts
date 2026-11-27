// png-squeeze: squeeze the set's screenshots into the smallest lossless PNGs.
// The compressor lives in squeeze.ts; this file is only the runner: read each
// instance of the set from the input directory, write its answer alongside.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { decodeToRgba, squeeze } from './squeeze.ts';

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const { rgba, width, height } = decodeToRgba(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), squeeze(rgba, width, height));
}
