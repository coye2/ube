// Names of all pictures in Volcano Island's .ttl files, with how the renderer knows them. For finding the button pictures.
import { openImage, discFiles } from './gcdisc.mjs'; import { openDisc } from '../src/disc.js'; import { toshi, info } from './hd-pack.mjs';
const img = openImage(process.argv[2]), d = await openDisc(img.slice, img.size), all = new Map();
for (const f of await discFiles(img)) if (/\.ttl$/i.test(f.path)) for (const t of toshi(Buffer.from(await d.read(f.offset, f.offset + f.size)))) { const k = info(t); if (k && !all.has(k.name)) all.set(k.name, `${t.label} ${k.w}x${k.h} f${k.fmt} ${f.path.split('/').slice(-2).join('/')}`); }
console.log([...all.values()].sort().join('\n'));
