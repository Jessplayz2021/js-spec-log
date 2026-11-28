// Making outside text safe to drop into Markdown.
//
// Titles, branch names and car names come from other systems. Without escaping, a PR titled
// "[click](https://evil.example)" would become a link, "<img src=x>" raw HTML, "| a | b |" a table,
// "$x$" maths and "@someone" a mention. CommonMark lets any ASCII punctuation be backslash-escaped,
// so we escape every character that has a meaning, flatten whitespace and cap the length.
// ("/" and "?" are left alone: they mean nothing to Markdown once ":" is escaped, which already
// stops "https://..." being turned into a link.)

const SPECIAL = /[\\`*_{}[\]()<>#+\-.!|~&:@$^]/g;

export function escapeMd(text, { max = 140 } = {}) {
  let s = String(text ?? '')
    .replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ') // control characters and line breaks -> space
    .replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, '') // zero-width and bidi-override characters
    .replace(/\s+/g, ' ')
    .trim();
  if ([...s].length > max) s = `${[...s].slice(0, max - 1).join('').trimEnd()}…`;
  return s.replace(SPECIAL, (ch) => `\\${ch}`);
}

// Only plain https://github.com/<owner>/<repo> links, optionally ending /pull/<n> or /issues/<n>, get through.
const GITHUB_URL = /^https:\/\/github\.com\/[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}(?:\/(?:pull|issues)\/\d{1,9})?$/;
export const isSafeGitHubUrl = (url) => typeof url === 'string' && GITHUB_URL.test(url);

// [text](url) with escaped text, or just the escaped text when the URL isn't one we trust.
export function mdLink(text, url) {
  const label = escapeMd(text);
  return isSafeGitHubUrl(url) ? `[${label}](${url})` : label;
}

// "1 commit" / "3 commits"
export const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
