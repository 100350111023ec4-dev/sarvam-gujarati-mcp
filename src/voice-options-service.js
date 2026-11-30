import { verify, voices } from './core.js';

export const voiceOptionsPath = '/service/voice-options';
export const voiceOptions = {
  language: 'gu-IN',
  examples: voices,
  notes: 'V4 Pooja Gujarati personas are dedicated Gujarati voices. Other V4 examples are cross-language; audition them. V3 ratan is a documented Gujarati male recommendation. Use distinct speakers and pace 0.9. See https://docs.sarvam.ai/api/api-guides-tutorials/text-to-speech/how-to/change-the-speaker-voice',
};

const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };

export async function serveVoiceOptions(request, env, resource) {
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.pathname !== voiceOptionsPath || url.search) {
    return new Response(null, { status: 404, headers });
  }

  const key = env.SARVAM_VOICE_OPTIONS_SERVICE_KEY;
  const proof = /^SarvamVoiceOptions v1\.(\d{10})\.([A-Za-z0-9_-]{43})$/.exec(
    request.headers.get('Authorization') ?? '',
  );
  if (typeof key !== 'string' || !/^[a-f0-9]{64}$/.test(key) || !proof) {
    return new Response(null, { status: 401, headers });
  }

  const [, timestamp, signature] = proof;
  const age = Math.floor(Date.now() / 1000) - Number(timestamp);
  const message = ['sarvam-voice-options-v1', 'GET', new URL(voiceOptionsPath, resource).href, timestamp].join('\n');
  if (age < -5 || age > 30 || !await verify(key, message, signature)) {
    return new Response(null, { status: 401, headers });
  }

  return Response.json(voiceOptions, { headers });
}
