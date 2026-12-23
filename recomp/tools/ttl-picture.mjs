// One picture out of Volcano Island's .ttl files as a PNG on grey, 640 wide without scaling: to find out where the buttons are on the button sheet.
// usage: node tools/ttl-picture.mjs <disc> <name part> <out.png>
import { writeFileSync } from 'node:fs'; import { openImage, discFiles } from './gcdisc.mjs'; import { openDisc } from '../src/disc.js'; import { toshi, info, png } from './hd-pack.mjs';
const [disc, part, out] = process.argv.slice(2), img = openImage(disc), d = await openDisc(img.slice, img.size);
for (const f of await discFiles(img)) if (/gui_.*\.ttl$/i.test(f.path)) for (const t of toshi(Buffer.from(await d.read(f.offset, f.offset + f.size)))) if (t.label.toLowerCase().includes(part.toLowerCase())) {
  const k = info(t), p = k.px(), o = Buffer.alloc(640 * k.h * 3, 110); for (let y = 0; y < k.h; y++) for (let x = 0; x < k.w; x++) for (let c = 0; c < 3; c++) { const a = p[4 * (y * k.w + x) + 3] / 255; o[3 * (y * 640 + x) + c] = p[4 * (y * k.w + x) + c] * a + 110 * (1 - a); }
  writeFileSync(out, png(o, 640, k.h, 3)); console.log(`${t.label} ${k.name} ${k.w}x${k.h} format ${k.fmt}, pair ${!!t.b2}`); process.exit(0);
}
console.log('not found'); process.exit(1);
