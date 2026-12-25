// JSON files a panel saves and reads.
import { codedError } from '../util.js';

/** Offers `content` as a JSON download; returns the file name. */
export function saveJson(name, content) {
  const link = document.createElement('a');
  link.download = `${name.replace(/[^A-Za-z0-9._-]+/g, '-')}.json`;
  link.href = URL.createObjectURL(new Blob([`${JSON.stringify(content, null, 2)}\n`], { type: 'application/json' }));
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 10000);
  return link.download;
}

export function parseJson(text, name, code) {
  try { return JSON.parse(text); } catch { throw codedError(code, `${name} is not valid JSON`); }
}
