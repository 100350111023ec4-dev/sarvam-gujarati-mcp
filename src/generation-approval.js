import { countChars, validateLine } from './core.js';

export const voiceChoices = {
  ratan: { label: 'Ratan · male · Bulbul v3', model: 'bulbul:v3', rate: 3 },
  pooja_gu_conversational: { label: 'Pooja · female · Bulbul v4 Flash', model: 'bulbul:v4-flash', rate: 2 },
};

export function prepareGeneration(input) {
  if (!Array.isArray(input) || input.length < 1 || input.length > 8) throw new Error('Enter 1–8 dialogue lines.');
  const lines = input.map(item => {
    if (!item || typeof item.role !== 'string' || !item.role.trim() || item.role.trim().length > 40 ||
        !Object.hasOwn(voiceChoices, item.speaker)) throw new Error('Each line needs a role and an available voice.');
    return { ...validateLine({ ...item, model: voiceChoices[item.speaker].model }), role: item.role.trim() };
  });
  const characters = lines.reduce((sum, line) => sum + countChars(line.text), 0);
  if (characters > 2400) throw new Error('Maximum 2,400 characters per batch.');
  return { lines, characters, requests: lines.length, estimatedInr:
    lines.reduce((sum, line) => sum + countChars(line.text) * voiceChoices[line.speaker].rate, 0) / 1000 };
}

export async function generationFingerprint(lines) {
  const content = lines.map(({text,model,speaker,pace}) => [text.normalize('NFC'),model,speaker,pace]);
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(content)));
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
}

export function reserveGeneration(state, { id, fingerprint, chars, calls }, timestamp, limits) {
  const period = Math.floor(timestamp / 86400000);
  const usage = state?.period === period ? state : {period, chars:0, calls:0};
  const recent = (state?.recent ?? []).filter(entry => entry.at > timestamp - 86400000);
  if (recent.some(entry => entry.id === id || entry.fingerprint === fingerprint)) return { ok:false, reason:'duplicate' };
  if (usage.chars + chars > limits.chars || usage.calls + calls > limits.calls) return { ok:false, reason:'quota' };
  return { ok:true, used:{period, chars:usage.chars+chars, calls:usage.calls+calls,
    recent:[...recent,{id,fingerprint,at:timestamp}]} };
}
