'use strict';

var { ExtensionCommon } = ChromeUtils.importESModule(
  'resource://gre/modules/ExtensionCommon.sys.mjs'
);

this.zenMcpInput = class extends ExtensionCommon.ExtensionAPI {
  onStartup() {}

  getAPI(context) {
    return {
      zenMcpInput: {
        async ping() {
          return {
            ok: true,
            pong: true,
            appName: Services.appinfo.name,
            appVersion: Services.appinfo.version,
            platform: Services.appinfo.OS,
          };
        },

        async evalInTab({ tabId, code }) {
          const tab = context.extension.tabManager.get(tabId);
          const options = {
            jsExecuteScriptSources: [{ code: String(code) }],
            cssPaths: [],
            removeCSS: false,
            extensionId: context.extension.id,
            hasActiveTabPermission: true,
            matches: tab.extension.allowedOrigins.patterns.map((host) => host.pattern),
            frameIds: [0],
            runAt: 'document_idle',
            world: 'MAIN',
            matchAboutBlank: true,
            matchOriginAsFallback: true,
            wantReturnValue: true,
            returnResultsWithFrameIds: true,
            cssOrigin: 'author',
          };

          const results = await tab.queryContent('Execute', options);
          const first = Array.isArray(results) ? results[0] : null;
          if (!first) {
            return { ok: false, error: `No execution result for tab ${tabId}` };
          }
          if (first.error !== undefined) {
            const msg = typeof first.error === 'object' && first.error !== null
              ? first.error.message || JSON.stringify(first.error)
              : String(first.error);
            return { ok: false, error: msg };
          }
          return {
            ok: true,
            frameId: first.frameId,
            result: first.result,
          };
        },
      },
    };
  }
};
