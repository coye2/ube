// Which textures of Volcano Island are which hero, as keys the program recognizes them by (native/gxa.c hash()): for names over the players' heads.
// usage: node tools/ttl-people.mjs <disc> <out.txt>
import { writeFileSync } from 'node:fs'; import { openImage, discFiles } from './gcdisc.mjs'; import { openDisc } from '../src/disc.js'; import { toshi } from './hd-pack.mjs';
const WHO = { danny: 0, danny_bonus: 0, dannygoggles: 0, sb2: 1, sb3: 1, bobbonus: 1, timmy: 2, timmybonus: 2, samantha: 3, samsuit: 3, samprom: 3, sandy: 4, sandybikini: 4, sandybonus: 4, patrick: 5, patrickbonus: 5, 'ingame\\ui_faces': 100 };
const M = (1n << 64n) - 1n; export const hash = (b) => { let h = (BigInt(b.length) * 0x9e3779b97f4a7c15n) & M, k = 0; for (; k + 8 <= b.length; k += 8) { h = ((h ^ b.readBigUInt64LE(k)) * 0xff51afd7ed558ccdn) & M; h ^= h >> 32n; } for (; k < b.length; k++) h = ((h ^ BigInt(b[k])) * 0x100000001b3n) & M; return h; };
const [disc, out] = process.argv.slice(2), img = openImage(disc), d = await openDisc(img.slice, img.size), all = new Map();
for (const f of await discFiles(img)) if (/\.ttl$/i.test(f.path)) for (const t of toshi(Buffer.from(await d.read(f.offset, f.offset + f.size)))) { const w = WHO[t.label.toLowerCase().replace(/\.tga$/, '')]; if (w === undefined) continue; const at = t.b.readUInt32BE(0x1c); all.set(hash(t.b.subarray(at)).toString(16), w); }
writeFileSync(out, [...all].map(([h, w]) => `${h} ${w}`).join('\n') + '\n'); console.log(`${all.size} pictures of heroes: ${[...new Set(all.values())].sort((a, b) => a - b).join(' ')}`);
