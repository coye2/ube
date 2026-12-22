import { readFileSync } from 'node:fs';
import { Runtime } from '/home/claude/ube/recomp/src/runtime.js';
const dol = new Uint8Array(readFileSync('/home/claude/tww-src/orig/GZLE01/sys/main.dol'));
const rt = new Runtime({ onUnimpl: (pc, w) => { throw new Error('unimpl ' + w?.toString(16) + ' @' + pc.toString(16)); } });
rt.loadDolBytes(dol);
rt.compileAll([0x80003278, 0x80317390]);
rt.spr('MSR', 0x2032);
rt.call(0x80003278);                   // __init_registers: r1, r2, r13
rt.reg(3, 0x80300000); rt.reg(4, 1);   // ARInit(stack index buffer, 1 entry)
rt.call(0x80317390);
console.log('ARInit ->', (rt.reg(3) >>> 0).toString(16), '__AR_Size', (rt.read32(0x803F7BFC) >>> 0).toString(16));
