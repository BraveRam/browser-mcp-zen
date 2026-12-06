import {
  findAuthorizedTabsForRead,
  findAuthorizedTabForWrite,
  normalizeDomain,
  toExtensionSameSite,
} from '../../security/cookie-policy.mjs';

function isAllowedFetchUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || ''));
  } catch {
    return false;
  }
  if (parsed.protocol === 'https:') return true;
  if (parsed.protocol === 'http:') {
    const h = parsed.hostname.toLowerCase();
    return h === '127.0.0.1' || h === 'localhost' || h === '[::1]';
  }
  return false;
}

function cookieMatchesSite(cookie, site) {
  const cookieDomain = normalizeDomain(cookie.domain);
  if (!cookieDomain) return false;
  const hostMatch = site.host === cookieDomain || site.host.endsWith(`.${cookieDomain}`);
  const secureMatch = !cookie.secure || site.isSecureOrigin;
  return hostMatch && secureMatch;
}

function domainRelated(a, b) {
  return Boolean(a && b && (a === b || a.endsWith(`.${b}`) || b.endsWith(`.${a}`)));
}

/**
 * Cookie storage and isolated background fetch handlers.
 */
export function createStorageHandlers(ctx) {
  const { transport, fetchImpl } = ctx;

  return {
    async get_cookies({ chatId, params }) {
      await ctx.ensureSession();
      const ownedTabs = ctx.registry.listTabsForChat ? ctx.registry.listTabsForChat(chatId) : [];
      const auth = findAuthorizedTabsForRead(ownedTabs, params.domain);
      if (!auth.ok) return auth;

      const sitesByUserContext = new Map();
      for (const site of auth.sites) {
        const list = sitesByUserContext.get(site.userContext) || [];
        list.push(site);
        sitesByUserContext.set(site.userContext, list);
      }

      const deduped = new Map();
      for (const [userContext, sites] of sitesByUserContext) {
        const storeId = userContext && userContext !== 'default' ? userContext : undefined;
        const res = await transport.send('cookies.get', storeId ? { storeId } : {});
        for (const cookie of res?.cookies || []) {
          const cd = normalizeDomain(cookie.domain);
          if (!domainRelated(cd, auth.domain)) continue;
          if (!sites.some((site) => cookieMatchesSite(cookie, site))) continue;

          const key = JSON.stringify([userContext, cookie.domain, cookie.path, cookie.name]);
          deduped.set(key, {
            name: cookie.name,
            value: typeof cookie.value === 'object' ? cookie.value.value : cookie.value,
            domain: cookie.domain,
            path: cookie.path || '/',
          });
        }
      }

      return { cookies: [...deduped.values()] };
    },

    async set_cookies({ chatId, params }) {
      await ctx.ensureSession();
      const ownedTabs = ctx.registry.listTabsForChat ? ctx.registry.listTabsForChat(chatId) : [];
      const cookieList = Array.isArray(params.cookies) ? params.cookies : [params];
      const results = [];

      for (const c of cookieList) {
        const auth = findAuthorizedTabForWrite(ownedTabs, { domain: c.domain, url: c.url });
        if (!auth.ok) {
          results.push({ ok: false, name: c.name, error: auth.error, openHosts: auth.openHosts });
          continue;
        }

        const targetTab = ownedTabs.find((t) => {
          try {
            const u = new URL(t.url);
            const hostname = u.hostname.toLowerCase();
            return (
              (hostname === auth.host || hostname.endsWith('.' + auth.host)) &&
              (t.userContext || 'default') === auth.userContext
            );
          } catch {
            return false;
          }
        });
        if (!targetTab) {
          results.push({ ok: false, name: c.name, error: 'domain-not-in-session' });
          continue;
        }

        const storeId = auth.userContext && auth.userContext !== 'default' ? auth.userContext : undefined;
        const targetUrl = c.url || auth.origin;
        const secure =
          c.secure !== undefined ? Boolean(c.secure) : String(targetUrl || '').startsWith('https://');
        const exp = c.expirationDate ?? c.expiry;

        try {
          const res = await transport.send('cookies.set', {
            ...(storeId ? { storeId } : {}),
            url: targetUrl,
            name: String(c.name),
            value: String(c.value ?? ''),
            ...(c.domain ? { domain: c.domain } : c.url ? {} : { domain: auth.host }),
            path: c.path || '/',
            secure,
            httpOnly: Boolean(c.httpOnly),
            sameSite: toExtensionSameSite(c.sameSite),
            ...(exp != null ? { expirationDate: exp } : {}),
          });
          if (res?.ok === false) {
            results.push({
              ok: false,
              name: c.name,
              error: res?.results?.[0]?.error || 'cookie-set-failed',
            });
          } else {
            results.push({ ok: true, name: c.name });
          }
        } catch (err) {
          results.push({ ok: false, name: c.name, error: err?.message || String(err) });
        }
      }

      return { results };
    },

    async fetch({ params }) {
      if (!isAllowedFetchUrl(params.url)) {
        return {
          ok: false,
          error: 'disallowed-url: only https: or http://127.0.0.1 / http://localhost are allowed',
        };
      }

      const options = {
        method: params.method || 'GET',
        headers: params.headers || {},
        credentials: 'omit',
      };
      if (params.body !== undefined && params.body !== null) {
        options.body = typeof params.body === 'string' ? params.body : JSON.stringify(params.body);
      }

      try {
        const resp = await fetchImpl(params.url, options);
        const text = await resp.text();
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {}
        return { ok: resp.ok, status: resp.status, body: json ?? text };
      } catch (err) {
        return { ok: false, error: err?.message || String(err) };
      }
    },
  };
}
