// Who may be named in a public log.
//
// The rule, decided per repo at run time from what the GitHub API says right now:
//
//   NAMEABLE  = the API says the repo is public  AND  (you own it  OR  it's in extraPublicRepos)
//   otherwise = anonymous: counted, never named
//
// "Public" has to be stated by the API (GraphQL isPrivate === false, REST private === false or an
// event's public === true). Missing, unknown or contradictory answers count as private, so a gap in
// the data can only ever hide a name, never reveal one. extraPublicRepos can only add repos you
// don't own; it can never unmask a private one.
//
// classify() returns either { nameable: true, label, url } or { nameable: false, bucket, key }.
// Anonymous results deliberately carry no name, title, branch or URL. `key` is an opaque
// number used only to count distinct projects, and it never appears in the output.

const lower = (s) => String(s ?? '').toLowerCase();

export function createPrivacy({ login, extraPublicRepos = [] }) {
  const me = lower(login);
  const extra = new Set(extraPublicRepos.map(lower));
  const seen = new Map();        // lower(nameWithOwner) -> { isPrivate: true|false|null }
  const keys = new Map();        // lower(nameWithOwner) -> opaque counter
  const keyFor = (full) => {
    if (!keys.has(full)) keys.set(full, keys.size + 1);
    return keys.get(full);
  };

  // Remember what any API response said about a repo's visibility. If two answers disagree,
  // the private one wins.
  function observe(nameWithOwner, isPrivate) {
    const full = lower(nameWithOwner);
    if (!full.includes('/')) return;
    const value = isPrivate === false ? false : isPrivate === true ? true : null;
    const prev = seen.get(full);
    if (prev === undefined) seen.set(full, value);
    else if (prev === true || value === true) seen.set(full, true);
    else if (prev === null) seen.set(full, value);
  }

  // From a GraphQL Repository node: { nameWithOwner, isPrivate, owner { login } }
  function observeRepo(repo) {
    if (repo?.nameWithOwner) observe(repo.nameWithOwner, repo.isPrivate);
    return repo;
  }

  function classify(nameWithOwner) {
    const name = String(nameWithOwner ?? '');
    const full = lower(name);
    const [owner = '', repo = ''] = name.split('/');
    const isPublic = seen.get(full) === false; // only an explicit "public" from the API counts
    const allowed = owner && repo && (lower(owner) === me || extra.has(full));
    if (isPublic && allowed) {
      return { nameable: true, label: lower(owner) === me ? repo : name, url: `https://github.com/${owner}/${repo}`, full: name };
    }
    // public but someone else's -> "other"; private or unknown -> "private"
    return { nameable: false, bucket: isPublic ? 'other' : 'private', key: keyFor(full) };
  }

  return { observe, observeRepo, classify };
}

// Wording for anonymous groups. Never takes a name, only counts.
export const BUCKET_WORDS = {
  private: ['private project', 'private projects'],
  other: ["project owned by someone else", 'projects owned by other people'],
};
