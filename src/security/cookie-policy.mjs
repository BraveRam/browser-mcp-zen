/**
 * Pure session-scoped cookie authorization and Chrome -> WebDriver BiDi schema mapping.
 */

const BIDI_SAME_SITE = Object.freeze({
  no_restriction: 'none',
  none: 'none',
  lax: 'lax',
  strict: 'strict',
  default: 'default',
});

/**
 * Normalize a domain or URL hostname to punycode lowercase without leading dot.
 * @param {string} raw
 * @returns {string}
 */
export function normalizeDomain(raw) {
  const cleaned = String(raw || '').trim().replace(/^\.+/, '');
  if (!cleaned) return '';
  try {
    return new URL(`http://${cleaned}`).hostname.toLowerCase();
  } catch {
    return cleaned.toLowerCase();
  }
}

function isLoopbackHost(host) {
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1';
}

function hostsRelated(a, b) {
  if (!a || !b) return false;
  return a === b || a.endsWith(`.${b}`) || b.endsWith(`.${a}`);
}

function parseHttpTabs(ownedTabs) {
  const sites = [];
  for (const tab of ownedTabs) {
    if (!tab?.url) continue;
    try {
      const parsed = new URL(tab.url);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue;
      const host = parsed.hostname.toLowerCase();
      sites.push({
        url: parsed,
        host,
        userContext: tab.userContext || 'default',
        isSecureOrigin: parsed.protocol === 'https:' || isLoopbackHost(host),
      });
    } catch {}
  }
  return sites;
}

/**
 * Authorize `get_cookies` strictly against open http(s) tabs owned by the calling chat.
 * @param {Array<{ url: string, userContext?: string }>} ownedTabs
 * @param {string} rawDomain
 */
export function findAuthorizedTabsForRead(ownedTabs, rawDomain) {
  const domain = normalizeDomain(rawDomain);
  if (!domain) {
    return { ok: false, error: 'domain-missing', hint: 'Pass a non-empty domain like ".example.com".' };
  }

  const sites = parseHttpTabs(ownedTabs);
  const matching = sites.filter((s) => hostsRelated(s.host, domain));
  if (!matching.length) {
    return {
      ok: false,
      error: 'domain-not-in-session',
      openHosts: [...new Set(sites.map((s) => s.host))],
      hint: `Navigate to ${domain} first in this session before reading its cookies.`,
    };
  }

  return { ok: true, domain, sites: matching };
}

/**
 * Authorize `set_cookies` against open http(s) tabs in this session.
 * Parent-domain cookie writes (e.g. ".example.com" when "app.example.com" is open)
 * are allowed only when an explicit domain was provided.
 *
 * @param {Array<{ url: string, userContext?: string }>} ownedTabs
 * @param {{ domain?: string, url?: string }} spec
 */
export function findAuthorizedTabForWrite(ownedTabs, spec) {
  const sites = parseHttpTabs(ownedTabs);
  const openHosts = [...new Set(sites.map((s) => s.host))];

  let targetHost = '';
  let explicitDomain = false;
  if (spec?.url) {
    try {
      const u = new URL(spec.url);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') {
        return { ok: false, error: 'invalid-url', openHosts };
      }
      targetHost = u.hostname.toLowerCase();
    } catch {
      return { ok: false, error: 'invalid-url', openHosts };
    }
  }
  if (spec?.domain) {
    targetHost = normalizeDomain(spec.domain);
    explicitDomain = true;
  }

  if (!targetHost) {
    const first = sites[0];
    if (!first) return { ok: false, error: 'domain-not-in-session', openHosts };
    return { ok: true, host: first.host, origin: first.url.origin, userContext: first.userContext };
  }

  const match = sites.find((s) =>
    explicitDomain ? s.host === targetHost || s.host.endsWith(`.${targetHost}`) : s.host === targetHost,
  );
  if (!match) {
    return { ok: false, error: 'domain-not-in-session', openHosts };
  }
  return { ok: true, host: match.host, origin: match.url.origin, userContext: match.userContext };
}

const EXTENSION_SAME_SITE = Object.freeze({
  none: 'no_restriction',
  no_restriction: 'no_restriction',
  lax: 'lax',
  strict: 'strict',
  default: 'unspecified',
  unspecified: 'unspecified',
});

/**
 * Map Chrome `sameSite` enum (`no_restriction` | `lax` | `strict`) to strict Zen BiDi values.
 * @param {string|undefined} value
 * @returns {'none'|'lax'|'strict'|'default'}
 */
export function toBiDiSameSite(value) {
  const key = String(value || 'lax').toLowerCase();
  return BIDI_SAME_SITE[key] ?? 'lax';
}

/**
 * Map MCP/BiDi `sameSite` values (`none` | `lax` | `strict`) to WebExtension `cookies.set` values.
 * @param {string|undefined} value
 * @returns {'no_restriction'|'lax'|'strict'|'unspecified'}
 */
export function toExtensionSameSite(value) {
  const key = String(value || 'lax').toLowerCase();
  return EXTENSION_SAME_SITE[key] ?? 'lax';
}
