/* What may be typed. 0: fine. 1: a bad word. 2: asking for or giving out something private, or a way to be reached elsewhere. 3: hate, or luring */
import { SOFT, HARD } from './list.js';
const hash = (s) => { let h = 2166136261; for (const c of 'pop' + s) h = Math.imul(h ^ c.charCodeAt(0), 16777619); return (h >>> 0).toString(36); };
const LEET = { 0: 'o', 1: 'i', 3: 'e', 4: 'a', 5: 's', 7: 't', 8: 'b', '@': 'a', $: 's', '!': 'i', '|': 'i', '€': 'e', '+': 't' }, NUM = { zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, oh: 0 };
const flat = (s) => s.normalize('NFKD').replace(/[\u0300-\u036f\u200b-\u200f\u2060\ufeff]/g, '').toLowerCase();
const bad = (w) => { let r = 0; for (const x of new Set([w, w.replace(/(.)\1+/g, '$1'), w.replace(/(.)\1{2,}/g, '$1$1'), w.replace(/(s|es|ed|er|ers|ing|in|y)$/, '')])) { const h = hash(x); if (HARD.has(h)) return 3; if (SOFT.has(h)) r = 1; } return r; };
export function check(text) {
  const t = flat(text), plain = t.replace(/[013457 8@$!|€+]/g, (c) => LEET[c] ?? c); let worst = 0; const see = (n) => { worst = Math.max(worst, n); };
  for (const s of [t, plain]) { for (const w of s.split(/[^a-z]+/)) if (w.length > 2) see(bad(w)); const one = s.match(/(?:\b[a-z]\b[^a-z]*){3,}/g) || []; for (const o of one) see(bad(o.replace(/[^a-z]/g, ''))); for (const o of s.split(/\s+/)) if (/[^a-z']/.test(o)) see(bad(o.replace(/[^a-z]/g, ''))); }
  const said = t.replace(/\b(zero|one|two|three|four|five|six|seven|eight|nine|oh)\b/g, (w) => NUM[w]); if (/(\d[\s().\-_]*){7,}/.test(said)) see(2);
  if (/https?:|www\.|\b[\w-]+\s*(\.|\bdot\b)\s*(com|net|org|gg|io|me|tv|co|app|link|xyz)\b|[\w.]+\s*(@|\bat\b)\s*(gmail|yahoo|hotmail|outlook|icloud)/.test(t)) see(2);
  if (/\b(snap ?chat|(my|(yo)?ur|on|add( me)?( on)?) snap|insta(gram)?|discord|whats ?app|telegram|tik ?tok|kik|skype|face ?time|signal me|text me|call me at|dm me|my number|phone number|cell number)\b/.test(t)) see(2);
  if (/\b(where (do|d|r|are) (yo)?u (live|stay|from)|(what|whats|wat)('?s| is)? (yo)?ur (real name|last name|full name|address|school|city|number)|(my|our) (address|school|street) is|i live (at|on|in)|how old (are|r) (yo)?u|\basl\b|a\/s\/l|what grade)\b/.test(t)) see(2);
  if (/(send|show|got)( me)?( a| some| ur| your)? ?(pic|pics|photo|photos|selfie|nude)|\b(turn|put) (yo)?ur cam|in real life|\bmeet (up|irl|me at)\b|\birl\b.*\bmeet/.test(t)) see(3);
  if (/(don'?t|do not|dont) tell (yo)?ur? ?(mom|mum|dad|parents|anyone)|are (yo)?u (home )?alone|home alone|our (little )?secret|keep (this|it) (a )?secret|kill (yo)?ur ?self|\bkys\b/.test(t)) see(3);
  return worst;
}
export const nameOk = (n) => /^[A-Za-z][A-Za-z' -]{0,23}$/.test(n) && !check(n);
