// Browser copy of src/lib/fileName.ts safeDisplayName; keep the two in sync (test/fileName.test.ts guards it).

const MAX_LENGTH = 200; // code points, so a surrogate pair is never split

// C0/C1 controls, bidi marks, embeddings, overrides and isolates, and characters file systems refuse
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069<>:"/\\|?*]/g;

export function safeDisplayName(name) {
  if (typeof name !== 'string') return 'file';
  const base = name.split(/[\\/]/).pop() ?? '';
  const cleaned = Array.from(base.replace(UNSAFE, '_').replace(/^\.+/, ''))
    .slice(0, MAX_LENGTH)
    .join('');
  return cleaned.trim() === '' ? 'file' : cleaned;
}
