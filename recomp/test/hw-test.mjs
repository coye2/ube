// Device-level tests for the hardware model (EXI clock/SRAM, DI reads incl. .ciso, ARAM DMA, DSP mail).
import { Hardware } from '../src/hw.js';
import { openDiscSync } from '../src/disc.js';
const mem = new Uint8Array(0x100000);
const ram = { read: (a, n) => mem.slice(a & 0xfffff, (a & 0xfffff) + n), write: (a, b) => mem.set(b, a & 0xfffff) };
const disc = new Uint8Array(0x20000); for (let k = 0; k < disc.length; k++) disc[k] = (k * 7) & 0xff;
const hw = new Hardware({ ram, disc: openDiscSync((a, b) => disc.slice(a, b)), now: () => Date.UTC(2000, 0, 1) + 1234 * 1000 });
let fail = 0; const ok = (name, cond, got) => { if (!cond) { fail++; console.log('FAIL', name, got ?? ''); } };
const exiImm = (data, rw, len) => { hw.write(0xcc006810, 4, data); hw.write(0xcc00680c, 4, 1 | (rw << 2) | ((len - 1) << 4)); return hw.read(0xcc006810, 4); };
// RTC: select IPL (CS1), command 0x20000000, read 4 bytes
hw.write(0xcc006800, 4, 0x100); exiImm(0x20000000, 1, 4); const rtc = exiImm(0, 0, 4);
ok('rtc', rtc === 1234, rtc); ok('exi tstart cleared', (hw.read(0xcc00680c, 4) & 1) === 0); ok('exi tcint', (hw.read(0xcc006800, 4) & 8) !== 0);
// SRAM: checksum words must validate
hw.write(0xcc006800, 4, 0); hw.write(0xcc006800, 4, 0x100); exiImm(0x20000100, 1, 4);
const s = []; for (let k = 0; k < 16; k++) s.push(exiImm(0, 0, 4));
const b = new Uint8Array(64); s.forEach((w, k) => new DataView(b.buffer).setUint32(k * 4, w)); const dv = new DataView(b.buffer);
let sum = 0, inv = 0; for (let i = 0x0c; i < 0x14; i += 2) { const w = dv.getUint16(i); sum = (sum + w) & 0xffff; inv = (inv + (~w & 0xffff)) & 0xffff; }
ok('sram checksum', dv.getUint16(0) === sum && dv.getUint16(2) === inv && sum !== 0, [dv.getUint16(0), sum]);
// DI read 0x40 bytes from disc offset 0x1000 to 0x2000
hw.write(0xcc006008, 4, 0xa8000000); hw.write(0xcc00600c, 4, 0x1000 >> 2); hw.write(0xcc006010, 4, 0x40); hw.write(0xcc006014, 4, 0x2000);
hw.write(0xcc006018, 4, 0x40); hw.write(0xcc00601c, 4, 3);
ok('di data', mem[0x2000] === disc[0x1000] && mem[0x203f] === disc[0x103f]); ok('di done', (hw.read(0xcc00601c, 4) & 1) === 0 && (hw.read(0xcc006000, 4) & 0x10) !== 0);
hw.write(0xcc006000, 4, 0x10); ok('di ack', (hw.read(0xcc006000, 4) & 0x10) === 0);
// ARAM DMA round trip
mem.set([1, 2, 3, 4], 0x3000); hw.write(0xcc005020, 4, 0x3000); hw.write(0xcc005024, 4, 0x100); hw.write(0xcc005028, 4, 0x20);
hw.write(0xcc005020, 4, 0x4000); hw.write(0xcc005024, 4, 0x100); hw.write(0xcc005028, 4, 0x80000020);
ok('aram', mem[0x4000] === 1 && mem[0x4003] === 4); ok('arint', (hw.read(0xcc00500a, 2) & 0x20) !== 0);
// ARAM DMA the way the SDK does it: 16-bit halves, high half (with the direction bit) first
mem.set([9, 8, 7, 6], 0x5000); hw.write(0xcc005020, 2, 0); hw.write(0xcc005022, 2, 0x5000); hw.write(0xcc005024, 2, 0); hw.write(0xcc005026, 2, 0x200);
hw.write(0xcc005028, 2, 0); hw.write(0xcc00502a, 2, 0x20);                                  // RAM -> ARAM, 32 bytes
mem.fill(0, 0x6000, 0x6040); hw.write(0xcc005020, 2, 0); hw.write(0xcc005022, 2, 0x6000); hw.write(0xcc005024, 2, 0); hw.write(0xcc005026, 2, 0x200);
hw.write(0xcc005028, 2, 0x8000); ok('aram dma waits for low half', mem[0x6000] === 0);
hw.write(0xcc00502a, 2, 0x20);                                                               // ARAM -> RAM
ok('aram dma 16-bit halves', mem[0x6000] === 9 && mem[0x6003] === 6 && mem[0x6020] === 0, [...mem.subarray(0x6000, 0x6004)]);
// DSP reset mail
hw.write(0xcc00500a, 2, 1); ok('dsp mail', hw.read(0xcc005004, 2) === 0x8071 && hw.read(0xcc005006, 2) === 0xfeed);
// causes follow device status + masks: enable masks, then they show in PI cause
hw.write(0xcc006000, 4, 0x18); hw.write(0xcc006008, 4, 0xe0000000); hw.write(0xcc00601c, 4, 1); // DI TC with mask
ok('di cause', (hw.read(0xcc003000, 4) & 0x4) !== 0, hw.read(0xcc003000, 4).toString(16));
hw.write(0xcc006000, 4, 0x18); ok('di ack clears cause', (hw.read(0xcc003000, 4) & 0x4) === 0);
// DSP halt -> release sends mail
hw.read(0xcc005006, 2); hw.write(0xcc00500a, 2, 4); hw.write(0xcc00500a, 2, 0); ok('dsp halt release mail', (hw.read(0xcc005004, 2) & 0x8000) !== 0);
// VI retrace interrupt
hw.write(0xcc002030, 4, 0x10000000 | 200); hw.update(0); hw.update(20);
ok('vi int', (hw.read(0xcc003000, 4) & 0x100) !== 0); hw.write(0xcc002030, 4, 0x10000000 | 200); ok('vi ack', (hw.read(0xcc003000, 4) & 0x100) === 0);
ok('aram ready', (hw.read(0xcc005016, 2) & 1) === 1);
// UART debug text: IPL device, write command 0xa0010000, then bytes
hw.write(0xcc006800, 4, 0); hw.write(0xcc006800, 4, 0x100); exiImm(0xa0010000, 1, 4); exiImm(0x48690a00, 1, 4);
ok('uart console', hw.console === 'Hi\n', JSON.stringify(hw.console));
console.log(fail ? `${fail} hardware tests failed` : 'hardware tests OK'); process.exit(fail ? 1 : 0);
