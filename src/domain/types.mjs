/**
 * Core domain constants, branded types, and error types for browser-mcp-zen.
 */

/**
 * @typedef {number} TabId
 * @typedef {string} ContextId
 * @typedef {string} ChatId
 * @typedef {string} UserContextId
 * @typedef {'alert'|'confirm'|'prompt'|'beforeunload'} PromptType
 *
 * @typedef {Object} BrowserGateway
 * @property {ChatId} chatId
 * @property {(method: string, params?: Record<string, unknown>, timeoutMs?: number) => Promise<unknown>} call
 * @property {() => Promise<void>} close
 */

export const MAX_TABS_PER_SESSION = 20;
export const MAX_CONSOLE_LOGS = 200;
export const MAX_NETWORK_ENTRIES = 500;
export const DEFAULT_TOOL_TIMEOUT_MS = 30_000;

export const OAUTH_DOMAINS = Object.freeze([
  'accounts.google.com',
  'login.microsoftonline.com',
  'github.com/login/oauth',
  'slack.com/oauth',
  'app.hubspot.com/oauth',
]);

/** Error codes whose `ok: false` payloads must be promoted to MCP `isError: true`. */
export const NAV_DIALOG_ERRORS = new Set([
  'navigation-in-progress',
  'dialog-open',
  'tab-not-responding',
  'navigation-failed',
  'beforeunload-blocked',
  'dialog-unconfirmed',
  'navigation-unconfirmed',
  'dialog-being-answered',
  'tab-closed',
  'session-changed',
]);

export class PathConfinementError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = 'PathConfinementError';
  }
}

export class BiDiSessionError extends Error {
  /**
   * @param {'session-limit'|'connection-closed'|'protocol'|'timeout'|'tab-not-responding'} code
   * @param {string} message
   * @param {Record<string, unknown>=} details
   */
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'BiDiSessionError';
    this.code = code;
    this.details = details;
  }
}

export class ZenCapabilityError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   */
  constructor(code, message) {
    super(message);
    this.name = 'ZenCapabilityError';
    this.code = code;
  }
}
