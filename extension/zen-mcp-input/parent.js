'use strict';

var { ExtensionUtils } = ChromeUtils.importESModule(
  'resource://gre/modules/ExtensionUtils.sys.mjs',
);
var { ExtensionCommon } = ChromeUtils.importESModule(
  'resource://gre/modules/ExtensionCommon.sys.mjs',
);
var { ExtensionParent } = ChromeUtils.importESModule(
  'resource://gre/modules/ExtensionParent.sys.mjs',
);
var { WebNavigationFrames } = ChromeUtils.importESModule(
  'resource://gre/modules/WebNavigationFrames.sys.mjs',
);

const ACTOR_NAME = 'ZenMcpInput';
const RESOURCE_HOST = 'zen-mcp-input';
const FILE_PICKER_CONTRACT_ID = '@mozilla.org/filepicker;1';

function getTabTracker() {
  return ExtensionParent.apiManager.global.tabTracker;
}

function getTabIdForBrowsingContext(browsingContext) {
  const browser = browsingContext?.top?.embedderElement;
  if (!browser) return null;
  const data = getTabTracker().getBrowserData(browser);
  return Number.isInteger(data?.tabId) ? data.tabId : null;
}

function formatContextId(tabId, frameId = 0) {
  return frameId && frameId > 0 ? `${tabId}:${frameId}` : String(tabId);
}

this.zenMcpInput = class extends ExtensionCommon.ExtensionAPI {
  #initialized = false;
  #actorRegistered = false;
  #actorParentMod = null;

  #promptListeners = new Set();
  #promptClosedListeners = new Set();
  #consoleListeners = new Set();
  #filePickerListeners = new Set();

  #openDialogs = new Map();
  #closedWaiters = new Map();
  #promptObserver = null;
  #listeningPrompts = false;

  #filePickerRegistrar = null;
  #originalFilePickerCID = null;
  #mockFilePickerCID = null;
  #mockFilePickerFactory = null;
  #filePickerTimer = null;

  onStartup() {
    this.#ensureInitialized();
  }

  onShutdown(_isAppShutdown) {
    this.#disarmFilePicker();
    this.#stopPromptObserver();

    this.#promptListeners.clear();
    this.#promptClosedListeners.clear();
    this.#consoleListeners.clear();
    this.#filePickerListeners.clear();
    this.#openDialogs.clear();
    this.#closedWaiters.clear();

    if (this.#actorParentMod) {
      try {
        this.#actorParentMod.setZenMcpEventSink(null);
      } catch {}
      this.#actorParentMod = null;
    }

    if (this.#actorRegistered) {
      try {
        ChromeUtils.unregisterWindowActor(ACTOR_NAME);
      } catch {}
      this.#actorRegistered = false;
    }

    try {
      const resProto = Services.io
        .getProtocolHandler('resource')
        .QueryInterface(Ci.nsIResProtocolHandler);
      if (resProto.hasSubstitution(RESOURCE_HOST)) {
        resProto.setSubstitution(RESOURCE_HOST, null);
      }
    } catch {}

    this.#initialized = false;
  }

  #ensureInitialized() {
    if (this.#initialized) return;
    this.#initialized = true;

    const resProto = Services.io
      .getProtocolHandler('resource')
      .QueryInterface(Ci.nsIResProtocolHandler);
    const dirUri = Services.io.newURI('zen-mcp-input/', null, this.extension.rootURI);
    resProto.setSubstitution(RESOURCE_HOST, dirUri);

    try {
      ChromeUtils.unregisterWindowActor(ACTOR_NAME);
    } catch {}

    ChromeUtils.registerWindowActor(ACTOR_NAME, {
      parent: {
        esModuleURI: `resource://${RESOURCE_HOST}/actor-parent.sys.mjs`,
      },
      child: {
        esModuleURI: `resource://${RESOURCE_HOST}/actor-child.sys.mjs`,
        events: {
          DOMWindowCreated: {},
        },
      },
      allFrames: true,
      safeForUntrustedWebProcess: true,
    });
    this.#actorRegistered = true;

    this.#actorParentMod = ChromeUtils.importESModule(
      `resource://${RESOURCE_HOST}/actor-parent.sys.mjs`,
    );
    this.#actorParentMod.setZenMcpEventSink((name, data, browsingContext) => {
      this.#handleActorEvent(name, data, browsingContext);
    });

    this.#startPromptObserver();
  }

  #handleActorEvent(name, data, browsingContext) {
    const tabId = getTabIdForBrowsingContext(browsingContext);
    if (tabId === null) return;
    const frameId = WebNavigationFrames.getFrameId(browsingContext);
    const contextId = formatContextId(tabId, frameId);

    if (name === 'ZenMcpInput:ConsoleEntry') {
      const payload = {
        tabId,
        frameId,
        contextId,
        level: String(data?.level || 'log'),
        text: String(data?.text ?? ''),
        timestamp: Number(data?.timestamp) || Date.now(),
      };
      for (const fire of this.#consoleListeners) {
        fire.async(payload);
      }
      return;
    }

    if (name === 'ZenMcpInput:FilePickerOpening') {
      const payload = {
        tabId,
        frameId,
        contextId,
        token: String(data?.token || ''),
        multiple: Boolean(data?.multiple),
        accept: String(data?.accept || ''),
      };
      for (const fire of this.#filePickerListeners) {
        fire.async(payload);
      }
    }
  }

  #startPromptObserver() {
    if (this.#listeningPrompts) return;
    this.#listeningPrompts = true;

    const self = this;
    this.#promptObserver = {
      observe(subject, topic) {
        if (topic === 'common-dialog-loaded') {
          self.#onCommonDialogLoaded(subject);
        } else if (topic === 'domwindowopened') {
          subject.addEventListener('DOMModalDialogClosed', self.#promptObserver);
        }
      },
      handleEvent(event) {
        if (event.type === 'DOMModalDialogClosed') {
          self.#onModalDialogClosed(event);
        }
      },
    };

    Services.obs.addObserver(this.#promptObserver, 'common-dialog-loaded');
    Services.obs.addObserver(this.#promptObserver, 'domwindowopened');
    for (const win of Services.wm.getEnumerator(null)) {
      win.addEventListener('DOMModalDialogClosed', this.#promptObserver);
    }
  }

  #stopPromptObserver() {
    if (!this.#listeningPrompts || !this.#promptObserver) return;
    this.#listeningPrompts = false;

    try {
      Services.obs.removeObserver(this.#promptObserver, 'common-dialog-loaded');
    } catch {}
    try {
      Services.obs.removeObserver(this.#promptObserver, 'domwindowopened');
    } catch {}
    for (const win of Services.wm.getEnumerator(null)) {
      try {
        win.removeEventListener('DOMModalDialogClosed', this.#promptObserver);
      } catch {}
    }
    this.#promptObserver = null;
  }

  #resolveTabIdForDialog(dialogWin) {
    const args = dialogWin?.args || dialogWin?.Dialog?.args;
    const bc = args?.owningBrowsingContext;
    const directTabId = getTabIdForBrowsingContext(bc);
    if (directTabId !== null) return directTabId;

    const chromeHandler = dialogWin?.docShell?.chromeEventHandler;
    const chromeWin = dialogWin?.ownerGlobal?.top || Services.wm.getMostRecentWindow('navigator:browser');
    const gBrowser = chromeWin?.gBrowser;
    if (chromeHandler && gBrowser?.tabs) {
      for (const nativeTab of gBrowser.tabs) {
        const browser = nativeTab.linkedBrowser;
        const container = browser?.closest?.('.browserSidebarContainer');
        if (container && container.contains(chromeHandler)) {
          const data = getTabTracker().getBrowserData(browser);
          if (Number.isInteger(data?.tabId)) return data.tabId;
        }
      }
    }
    return null;
  }

  #onCommonDialogLoaded(dialogWin) {
    const args = dialogWin?.args || dialogWin?.Dialog?.args;
    const tabId = this.#resolveTabIdForDialog(dialogWin);
    if (tabId === null) return;

    this.#openDialogs.set(tabId, dialogWin);
    const type = args?.inPermitUnload ? 'beforeunload' : String(args?.promptType || 'alert');
    const ui = dialogWin?.Dialog?.ui;
    const message = String(ui?.infoBody?.textContent || '');
    const defaultValue = type === 'prompt' ? String(ui?.loginTextbox?.value ?? '') : undefined;

    const payload = {
      tabId,
      contextId: String(tabId),
      type,
      message,
      ...(defaultValue !== undefined ? { defaultValue } : {}),
    };
    for (const fire of this.#promptListeners) {
      fire.async(payload);
    }
  }

  #onModalDialogClosed(event) {
    const detail = event?.detail || {};
    const bc = detail.owningBrowsingContext;
    const browser = bc?.top?.embedderElement || event?.target;
    const tabData = browser ? getTabTracker().getBrowserData(browser) : null;
    const tabId = Number.isInteger(tabData?.tabId) ? tabData.tabId : null;
    if (tabId === null) return;

    this.#openDialogs.delete(tabId);
    const accepted = detail.areLeaving === undefined ? true : Boolean(detail.areLeaving);
    const payload = {
      tabId,
      contextId: String(tabId),
      accepted,
      ...(detail.promptType ? { promptType: String(detail.promptType) } : {}),
      ...(detail.value !== undefined && detail.value !== null && detail.value !== ''
        ? { userText: String(detail.value) }
        : {}),
    };
    for (const fire of this.#promptClosedListeners) {
      fire.async(payload);
    }
    const waiters = this.#closedWaiters.get(tabId);
    if (waiters) {
      this.#closedWaiters.delete(tabId);
      for (const resolve of waiters) {
        try {
          resolve(payload);
        } catch {}
      }
    }
  }

  #waitForPromptClosed(tabId, timeoutMs = 1500) {
    return new Promise((resolve) => {
      const { setTimeout, clearTimeout } = ChromeUtils.importESModule(
        'resource://gre/modules/Timer.sys.mjs',
      );
      let waiters = this.#closedWaiters.get(tabId);
      if (!waiters) {
        waiters = new Set();
        this.#closedWaiters.set(tabId, waiters);
      }
      const timer = setTimeout(() => {
        waiters.delete(onClosed);
        if (waiters.size === 0) this.#closedWaiters.delete(tabId);
        resolve(null);
      }, timeoutMs);
      const onClosed = (payload) => {
        clearTimeout(timer);
        resolve(payload);
      };
      waiters.add(onClosed);
    });
  }

  #findOpenDialog(context, tabId) {
    const tracked = this.#openDialogs.get(tabId);
    if (tracked && tracked.parent && tracked.Dialog?.ui) {
      return tracked;
    }
    this.#openDialogs.delete(tabId);

    const tab = context.extension.tabManager.get(tabId);
    const browser = tab?.nativeTab?.linkedBrowser;
    const box = browser?.tabDialogBox;
    if (!box) return null;

    const contentDialogs = box.getContentDialogManager()?.dialogs || [];
    for (const d of contentDialogs) {
      if (d?.frameContentWindow?.Dialog?.ui) return d.frameContentWindow;
    }
    const tabDialogs = box.getTabDialogManager()?.dialogs || [];
    for (const d of tabDialogs) {
      if (d?.frameContentWindow?.Dialog?.ui) return d.frameContentWindow;
    }
    return null;
  }

  #armFilePicker(timeoutMs = 10_000) {
    if (!this.#filePickerRegistrar) {
      this.#filePickerRegistrar = Components.manager.QueryInterface(Ci.nsIComponentRegistrar);
      this.#originalFilePickerCID = this.#filePickerRegistrar.contractIDToCID(
        FILE_PICKER_CONTRACT_ID,
      );
      this.#mockFilePickerCID = Services.uuid.generateUUID();
    }

    if (this.#filePickerTimer) {
      Services.tm.dispatchToMainThread(() => {});
      const { clearTimeout } = ChromeUtils.importESModule('resource://gre/modules/Timer.sys.mjs');
      clearTimeout(this.#filePickerTimer);
      this.#filePickerTimer = null;
    }

    if (!this.#mockFilePickerFactory) {
      const self = this;
      this.#mockFilePickerFactory = {
        createInstance(iid) {
          const proxy = {
            init() {},
            open(openCallback) {
              try {
                openCallback.done(Ci.nsIFilePicker.returnCancel);
              } finally {
                self.#disarmFilePicker();
              }
            },
            displayDirectory: null,
            file: null,
            QueryInterface: ChromeUtils.generateQI(['nsIFilePicker']),
          };
          return proxy.QueryInterface(iid);
        },
        QueryInterface: ChromeUtils.generateQI(['nsIFactory']),
      };

      this.#filePickerRegistrar.registerFactory(
        this.#mockFilePickerCID,
        'ZenMcpInput FilePicker Proxy',
        FILE_PICKER_CONTRACT_ID,
        this.#mockFilePickerFactory,
      );
    }

    const { setTimeout } = ChromeUtils.importESModule('resource://gre/modules/Timer.sys.mjs');
    this.#filePickerTimer = setTimeout(() => {
      this.#disarmFilePicker();
    }, Math.max(100, Number(timeoutMs) || 10_000));
  }

  #disarmFilePicker() {
    if (this.#filePickerTimer) {
      const { clearTimeout } = ChromeUtils.importESModule('resource://gre/modules/Timer.sys.mjs');
      clearTimeout(this.#filePickerTimer);
      this.#filePickerTimer = null;
    }
    if (!this.#mockFilePickerFactory || !this.#filePickerRegistrar) return;
    try {
      this.#filePickerRegistrar.unregisterFactory(
        this.#mockFilePickerCID,
        this.#mockFilePickerFactory,
      );
      this.#filePickerRegistrar.registerFactory(
        this.#originalFilePickerCID,
        '',
        FILE_PICKER_CONTRACT_ID,
        null,
      );
    } catch {}
    this.#mockFilePickerFactory = null;
  }

  #resolveTarget(context, tabId, frameId = 0) {
    const tab = context.extension.tabManager.get(tabId);
    const rootBc = tab?.browsingContext;
    if (!rootBc) {
      throw new ExtensionUtils.ExtensionError(`Tab ${tabId} has no browsingContext`);
    }

    let targetBc = rootBc;
    if (frameId && frameId > 0) {
      const queue = [...(rootBc.children || [])];
      let found = null;
      while (queue.length > 0) {
        const bc = queue.shift();
        if (WebNavigationFrames.getFrameId(bc) === frameId) {
          found = bc;
          break;
        }
        if (bc.children?.length) queue.push(...bc.children);
      }
      if (!found) {
        throw new ExtensionUtils.ExtensionError(`Frame ${frameId} not found in tab ${tabId}`);
      }
      targetBc = found;
    }

    const wgp = targetBc.currentWindowGlobal;
    if (!wgp) {
      throw new ExtensionUtils.ExtensionError(
        `Tab ${tabId} frame ${frameId} has no active WindowGlobalParent`,
      );
    }

    return {
      tab,
      browsingContext: targetBc,
      frameId: WebNavigationFrames.getFrameId(targetBc),
      actor: wgp.getActor(ACTOR_NAME),
    };
  }

  async #sendActorQuery(context, tabId, frameId, messageName, data) {
    const { setTimeout } = ChromeUtils.importESModule('resource://gre/modules/Timer.sys.mjs');
    let lastErr;
    for (let attempt = 0; attempt < 12; attempt++) {
      try {
        const target = this.#resolveTarget(context, tabId, frameId);
        const res = await target.actor.sendQuery(messageName, data);
        return { res, frameId: target.frameId };
      } catch (err) {
        lastErr = err;
        const msg = String(err?.message || err);
        const transient =
          msg.includes("Actor 'ZenMcpInput' destroyed") ||
          msg.includes('has no active WindowGlobalParent') ||
          msg.includes('has no browsingContext');
        if (!transient || attempt === 11) {
          throw err;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
    }
    throw lastErr;
  }

  getAPI(context) {
    this.#ensureInitialized();
    const self = this;

    const makeEvent = (set, name) =>
      new ExtensionCommon.EventManager({
        context,
        name: `zenMcpInput.${name}`,
        register: (fire) => {
          set.add(fire);
          return () => set.delete(fire);
        },
      }).api();

    const wrap = (fn) => async (...args) => {
      try {
        return await fn(...args);
      } catch (err) {
        if (err instanceof ExtensionUtils.ExtensionError) throw err;
        throw new ExtensionUtils.ExtensionError(err?.message || String(err));
      }
    };

    return {
      zenMcpInput: {
        ping: wrap(async () => {
          return {
            ok: true,
            pong: true,
            version: Services.appinfo.version,
            appName: Services.appinfo.name,
            appVersion: Services.appinfo.version,
            platform: Services.appinfo.OS,
          };
        }),

        evalInTab: wrap(async ({ tabId, frameId = 0, code, world = 'MAIN', sandbox, awaitPromise = true }) => {
          try {
            const { res, frameId: resolvedFrameId } = await self.#sendActorQuery(
              context,
              tabId,
              frameId,
              'ZenMcpInput:Eval',
              {
                code: String(code),
                world: world || 'MAIN',
                sandbox: sandbox || undefined,
                awaitPromise: awaitPromise !== false,
              },
            );
            return { ...res, frameId: resolvedFrameId };
          } catch (err) {
            return { ok: false, error: `evalInTab(${tabId}): ${err?.message || String(err)}` };
          }
        }),

        callInTab: wrap(async ({
          tabId,
          frameId = 0,
          fnSource,
          args = [],
          world = 'MAIN',
          sandbox,
          awaitPromise = true,
        }) => {
          try {
            const { res, frameId: resolvedFrameId } = await self.#sendActorQuery(
              context,
              tabId,
              frameId,
              'ZenMcpInput:Call',
              {
                fnSource: String(fnSource),
                args: Array.isArray(args) ? args : [],
                world: world || 'MAIN',
                sandbox: sandbox || undefined,
                awaitPromise: awaitPromise !== false,
              },
            );
            return { ...res, frameId: resolvedFrameId };
          } catch (err) {
            return { ok: false, error: `callInTab(${tabId}): ${err?.message || String(err)}` };
          }
        }),

        dispatchMouse: wrap(async ({ tabId, frameId = 0, mode = 'click', x, y, button, duration = 0 }) => {
          const target = self.#resolveTarget(context, tabId, frameId);
          return target.actor.sendQuery('ZenMcpInput:Mouse', {
            mode,
            x,
            y,
            button,
            duration,
          });
        }),

        dispatchWheel: wrap(async ({ tabId, frameId = 0, x = 10, y = 10, deltaX = 0, deltaY = 0 }) => {
          const target = self.#resolveTarget(context, tabId, frameId);
          return target.actor.sendQuery('ZenMcpInput:Wheel', {
            x,
            y,
            deltaX,
            deltaY,
          });
        }),

        dispatchKey: wrap(async ({ tabId, frameId = 0, key, text, modifiers = {} }) => {
          const target = self.#resolveTarget(context, tabId, frameId);
          return target.actor.sendQuery('ZenMcpInput:Key', {
            key,
            text,
            modifiers,
          });
        }),

        releaseModifiers: wrap(async ({ tabId, frameId = 0 }) => {
          const target = self.#resolveTarget(context, tabId, frameId);
          return target.actor.sendQuery('ZenMcpInput:ReleaseModifiers', {});
        }),

        setInputFiles: wrap(async ({ tabId, frameId = 0, selector, containerSelector, token, files }) => {
          const target = self.#resolveTarget(context, tabId, frameId);
          const chromeWin = Services.wm.getMostRecentWindow('navigator:browser');
          const FileCtor = typeof File !== 'undefined' ? File : chromeWin?.File;
          const fileObjs = [];
          for (const filePath of Array.isArray(files) ? files : []) {
            const nsiFile = Cc['@mozilla.org/file/local;1'].createInstance(Ci.nsIFile);
            nsiFile.initWithPath(String(filePath));
            fileObjs.push(await FileCtor.createFromNsIFile(nsiFile));
          }
          return target.actor.sendQuery('ZenMcpInput:SetFiles', {
            selector,
            containerSelector,
            token,
            files: Array.isArray(files) ? files : [],
            fileObjs,
          });
        }),

        armFilePicker: wrap(async ({ tabId, timeoutMs = 10_000 }) => {
          self.#resolveTarget(context, tabId, 0);
          self.#armFilePicker(timeoutMs);
          return { ok: true, armed: true, tabId, timeoutMs };
        }),

        handleUserPrompt: wrap(async ({ tabId, accept, userText }) => {
          const dialogWin = self.#findOpenDialog(context, tabId);
          if (!dialogWin) {
            return { ok: false, error: `No open prompt for tab ${tabId}` };
          }
          const args = dialogWin.args || dialogWin.Dialog?.args;
          const ui = dialogWin.Dialog?.ui;
          const promptType = args?.inPermitUnload ? 'beforeunload' : String(args?.promptType || 'alert');
          const message = String(ui?.infoBody?.textContent || '');

          if (userText !== undefined && ui?.loginTextbox) {
            ui.loginTextbox.value = String(userText);
          }

          const btn = accept ? ui?.button0 : ui?.button1 || ui?.button0;
          if (!btn) {
            return { ok: false, error: `Prompt UI buttons missing for tab ${tabId}` };
          }
          self.#openDialogs.delete(tabId);
          const closedPromise = self.#waitForPromptClosed(tabId, 1500);
          btn.click();
          await closedPromise;

          return {
            ok: true,
            tabId,
            promptType,
            message,
            accepted: Boolean(accept),
          };
        }),

        captureTab: wrap(async ({ tabId, format = 'png', quality = 92 }) => {
          const { tab, browsingContext } = self.#resolveTarget(context, tabId, 0);
          const browser = tab.nativeTab?.linkedBrowser;
          const chromeWin = browser?.ownerGlobal;
          const wgp = browsingContext.currentWindowGlobal;
          const dpr = chromeWin?.devicePixelRatio || 1;
          const zoom = chromeWin?.ZoomManager?.getZoomForBrowser?.(browser) || 1;

          const bitmap = await wgp.drawSnapshot(null, dpr * zoom, 'white', {});
          const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
          const ctx2d = canvas.getContext('bitmaprenderer', { alpha: false });
          ctx2d.transferFromImageBitmap(bitmap);

          const mime = format === 'jpeg' ? 'image/jpeg' : 'image/png';
          const blob = await canvas.convertToBlob({
            type: mime,
            ...(format === 'jpeg' ? { quality: Math.max(0, Math.min(1, quality / 100)) } : {}),
          });
          const bytes = new Uint8Array(await blob.arrayBuffer());
          let bin = '';
          const CHUNK = 0x8000;
          for (let i = 0; i < bytes.length; i += CHUNK) {
            bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
          }
          const dataUrl = `data:${mime};base64,${btoa(bin)}`;
          return { dataUrl };
        }),

        onPromptOpened: makeEvent(self.#promptListeners, 'onPromptOpened'),
        onPromptClosed: makeEvent(self.#promptClosedListeners, 'onPromptClosed'),
        onConsoleEntry: makeEvent(self.#consoleListeners, 'onConsoleEntry'),
        onFilePickerOpening: makeEvent(self.#filePickerListeners, 'onFilePickerOpening'),
      },
    };
  }
};
