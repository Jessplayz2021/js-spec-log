// A small, read-only GitHub client.
//
//   rest(path)        GET only, only to https://api.github.com
//   graphql(query)    POST to https://api.github.com/graphql, but only for read queries: any text
//                     containing "mutation" or "subscription" is refused before it leaves the PC
//
// The token is only referenced inside headersFor(). Error messages name the API path, never the
// token, the response body or the underlying network error text.

export const API_ORIGIN = 'https://api.github.com';
const GRAPHQL_URL = `${API_ORIGIN}/graphql`;

export class GitHubError extends Error {
  constructor(message, { status = 502, path = '' } = {}) {
    super(message);
    this.name = 'GitHubError';
    this.status = status;
    this.path = path;
  }
}

// The read-only guard. Deliberately blunt: the words "mutation" and "subscription" may not appear
// anywhere (not even in a comment, a string or a field alias), and the document must start with
// `query` or `{`. None of this tool's queries need either word, so a false alarm costs nothing,
// while a clever bypass (comments, odd spacing, mixed case) has nothing to hide behind.
export function assertReadOnlyQuery(query) {
  const text = String(query ?? '');
  if (/mutation|subscription/i.test(text)) {
    throw new GitHubError('Refused to send a GraphQL mutation or subscription: this tool only reads from GitHub.', { status: 400, path: '/graphql' });
  }
  const body = text.replace(/^(?:\s|#[^\n]*\n?)*/, '');
  if (!/^(?:query\b|\{)/.test(body)) {
    throw new GitHubError('Refused a GraphQL document that is not a plain read query.', { status: 400, path: '/graphql' });
  }
  return text;
}

// Turn "/repos/x/y?z=1" into a URL, refusing anything that isn't api.github.com.
export function apiUrl(pathOrUrl) {
  const url = new URL(pathOrUrl, API_ORIGIN);
  if (url.origin !== API_ORIGIN || url.username || url.password) throw new GitHubError('Refused a request outside api.github.com.', { status: 400 });
  return url;
}

export function parseLink(value) {
  const out = {};
  for (const part of String(value ?? '').split(',')) {
    const m = part.match(/<([^>]+)>\s*;\s*rel="([^"]+)"/);
    if (m) out[m[2]] = m[1];
  }
  return out;
}

const header = (headers, name) => (typeof headers?.get === 'function' ? headers.get(name) : headers?.[name.toLowerCase()]) ?? null;

export function createGitHub({ token, fetchImpl = globalThis.fetch, userAgent = 'js-spec-log', timeoutMs = 20_000 } = {}) {
  if (!token) throw new Error('A GitHub token is required.');
  let requests = 0;

  // `token` is only referenced here, inside the closure, when building request headers.
  const headersFor = (extra = {}) => ({
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': userAgent,
    ...extra,
  });

  async function send(url, init, path) {
    requests += 1;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      return await fetchImpl(url, { ...init, signal: ctrl.signal, redirect: 'follow' });
    } catch {
      // Not passing the original error on: its text is out of our control.
      throw new GitHubError(`Couldn't reach api.github.com (${path}). Check your internet connection.`, { status: 503, path });
    } finally {
      clearTimeout(timer);
    }
  }

  async function failure(res, path) {
    let message = '';
    try { message = String((await res.json())?.message ?? ''); } catch { /* not JSON */ }
    if (res.status === 401) return new GitHubError('GitHub rejected the token. Run "gh auth login" again.', { status: 401, path });
    if (res.status === 429 || (res.status === 403 && (header(res.headers, 'x-ratelimit-remaining') === '0' || /rate limit/i.test(message)))) {
      return new GitHubError(`GitHub rate limit reached (${path}). Try again later.`, { status: 429, path });
    }
    if (res.status === 404) return new GitHubError(`Not found on GitHub (or not visible to your account): ${path}`, { status: 404, path });
    return new GitHubError(`GitHub returned ${res.status} for ${path}.`, { status: res.status, path });
  }

  // GET a REST path. -> { data, link }. With allowMissing, 404/409/422 give { data: null }.
  async function rest(pathOrUrl, { allowMissing = false } = {}) {
    const url = apiUrl(pathOrUrl);
    const res = await send(url.href, { method: 'GET', headers: headersFor() }, url.pathname);
    if (res.ok) return { data: res.status === 204 ? null : await res.json(), link: parseLink(header(res.headers, 'link')) };
    if (allowMissing && [404, 409, 422].includes(res.status)) return { data: null, link: {} };
    throw await failure(res, url.pathname);
  }

  // Follows Link rel="next" up to maxPages. stop(pageItems) can end early (e.g. events older than we need).
  async function restAll(pathOrUrl, { maxPages = 3, stop = () => false } = {}) {
    const out = [];
    let next = pathOrUrl;
    for (let page = 0; next && page < maxPages; page++) {
      const { data, link } = await rest(next);
      const items = Array.isArray(data) ? data : [];
      out.push(...items);
      if (stop(items)) break;
      next = link.next ?? null;
    }
    return out;
  }

  async function graphql(query, variables = {}) {
    assertReadOnlyQuery(query);
    const res = await send(GRAPHQL_URL, {
      method: 'POST',
      headers: headersFor({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ query, variables }),
    }, '/graphql');
    if (!res.ok) throw await failure(res, '/graphql');
    const json = await res.json();
    if (Array.isArray(json?.errors) && json.errors.length) {
      const msgs = json.errors.map((e) => String(e?.message ?? 'error')).slice(0, 3).join('; ');
      throw new GitHubError(`GitHub GraphQL error: ${msgs}`, { status: 502, path: '/graphql' });
    }
    return json?.data ?? {};
  }

  return { rest, restAll, graphql, get requests() { return requests; } };
}
