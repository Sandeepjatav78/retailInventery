// Hindi (Devanagari) typing -> plain English letters, so names, notes and
// searches are always stored and matched in English:
//   "पैरासिटामोल" -> "parasitamol", "राम मेडिकल" -> "ram medikal"
// Also trims and collapses extra spaces. Text without Hindi only gets the space clean-up.

const VOWELS = {
  'अ': 'a', 'आ': 'a', 'इ': 'i', 'ई': 'i', 'उ': 'u', 'ऊ': 'u', 'ऋ': 'ri',
  'ए': 'e', 'ऐ': 'ai', 'ओ': 'o', 'औ': 'au', 'ऑ': 'o', 'ऍ': 'e',
};
const MATRAS = {
  'ा': 'a', 'ि': 'i', 'ी': 'i', 'ु': 'u', 'ू': 'u', 'ृ': 'ri',
  'े': 'e', 'ै': 'ai', 'ो': 'o', 'ौ': 'au', 'ॉ': 'o', 'ॅ': 'e',
};
const CONSONANTS = {
  'क': 'k', 'ख': 'kh', 'ग': 'g', 'घ': 'gh', 'ङ': 'n',
  'च': 'ch', 'छ': 'chh', 'ज': 'j', 'झ': 'jh', 'ञ': 'n',
  'ट': 't', 'ठ': 'th', 'ड': 'd', 'ढ': 'dh', 'ण': 'n',
  'त': 't', 'थ': 'th', 'द': 'd', 'ध': 'dh', 'न': 'n',
  'प': 'p', 'फ': 'ph', 'ब': 'b', 'भ': 'bh', 'म': 'm',
  'य': 'y', 'र': 'r', 'ल': 'l', 'व': 'v', 'श': 'sh', 'ष': 'sh', 'स': 's', 'ह': 'h',
  'क़': 'q', 'ख़': 'kh', 'ग़': 'g', 'ज़': 'z', 'ड़': 'r', 'ढ़': 'rh', 'फ़': 'f', 'य़': 'y',
};
// Consonant + nukta (़) typed as two characters.
const NUKTA_FORMS = { 'क': 'q', 'ख': 'kh', 'ग': 'g', 'ज': 'z', 'ड': 'r', 'ढ': 'rh', 'फ': 'f', 'य': 'y' };
const SIGNS = { 'ं': 'n', 'ँ': 'n', 'ः': 'h', 'ॐ': 'om', '।': '.', '॥': '.' };
const VIRAMA = '्';
const NUKTA = '़';
const DEVANAGARI = /[ऀ-ॿ]/;

const isDevanagari = (ch) => DEVANAGARI.test(ch);

export const hasHindi = (text) => typeof text === 'string' && DEVANAGARI.test(text);

export const transliterateHindi = (text) => {
  if (!hasHindi(text)) return text;
  const chars = Array.from(text.normalize('NFC'));
  let out = '';
  let pendingA = false; // inherent "a" of the last consonant, not yet written
  let syllables = 0; // syllables in the current word, for dropping the final "a"

  const flushA = () => { if (pendingA) out += 'a'; pendingA = false; };

  for (let i = 0; i < chars.length; i += 1) {
    const ch = chars[i];
    const code = ch.charCodeAt(0);

    if (CONSONANTS[ch] !== undefined) {
      flushA();
      let latin = CONSONANTS[ch];
      if (chars[i + 1] === NUKTA) { latin = NUKTA_FORMS[ch] || latin; i += 1; }
      out += latin;
      pendingA = true;
      syllables += 1;
    } else if (MATRAS[ch] !== undefined) {
      pendingA = false;
      out += MATRAS[ch];
    } else if (ch === VIRAMA) {
      pendingA = false;
    } else if (ch === NUKTA) {
      // stray nukta: ignore
    } else if (VOWELS[ch] !== undefined) {
      flushA();
      out += VOWELS[ch];
      syllables += 1;
    } else if (SIGNS[ch] !== undefined) {
      flushA();
      out += SIGNS[ch];
    } else if (code >= 0x0966 && code <= 0x096F) {
      flushA();
      out += String(code - 0x0966); // Hindi digits ०-९
    } else {
      // Word ends: Hindi drops the last consonant's "a" ("राम" = ram), except one-letter words ("क" = ka).
      if (pendingA && syllables > 1) pendingA = false;
      flushA();
      syllables = 0;
      out += isDevanagari(ch) ? '' : ch;
    }
  }
  if (pendingA && syllables > 1) pendingA = false;
  flushA();
  return out;
};

// Hindi -> English, then remove extra spaces (newlines are kept for notes).
export const cleanTypedText = (text) => {
  if (typeof text !== 'string') return text;
  const converted = transliterateHindi(text);
  if (converted === text && !/[ \t]{2,}|^[ \t]|[ \t]$/m.test(text)) return text;
  return converted
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .join('\n')
    .trim();
};

// Applies cleanTypedText to every string inside plain objects / arrays.
// Keys never touched (secrets must reach the server exactly as typed).
const isSecretKey = (key) => /password|pin|secret|token/i.test(String(key || ''));

export const cleanTypedValue = (value, key = '') => {
  if (isSecretKey(key)) return value;
  if (typeof value === 'string') return cleanTypedText(value);
  if (Array.isArray(value)) return value.map((v) => cleanTypedValue(v));
  if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, cleanTypedValue(v, k)]));
  }
  return value;
};

// Same for multipart forms (bill uploads): only text fields change, files stay.
export const cleanFormData = (formData) => {
  const cleaned = new FormData();
  for (const [key, value] of formData.entries()) {
    cleaned.append(key, typeof value === 'string' && !isSecretKey(key) ? cleanJsonOrText(value) : value);
  }
  return cleaned;
};

// FormData fields like "items" carry JSON: clean the strings inside, keep it valid JSON.
const cleanJsonOrText = (text) => {
  const trimmed = text.trim();
  if ((trimmed.startsWith('[') || trimmed.startsWith('{')) && hasHindi(trimmed)) {
    try { return JSON.stringify(cleanTypedValue(JSON.parse(trimmed))); } catch { /* not JSON */ }
  }
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) return text;
  return cleanTypedText(text);
};

// While typing, Hindi keyboards build letters in steps, so the text is converted
// when the user leaves the box (blur), and React state is updated to match.
const SKIP_INPUT_TYPES = new Set(['password', 'file', 'date', 'time', 'datetime-local', 'month', 'number', 'checkbox', 'radio', 'hidden', 'range', 'color']);

export const installHindiToEnglishOnBlur = () => {
  if (typeof document === 'undefined' || window.__hindiBlurInstalled) return;
  window.__hindiBlurInstalled = true;
  document.addEventListener('focusout', (event) => {
    const el = event.target;
    const isInput = el instanceof HTMLInputElement && !SKIP_INPUT_TYPES.has(el.type);
    const isTextarea = el instanceof HTMLTextAreaElement;
    if (!isInput && !isTextarea) return;
    if (el.dataset.keepHindi !== undefined || !hasHindi(el.value)) return;
    const next = cleanTypedText(el.value);
    const proto = isTextarea ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, next);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }, true);
};
