#!/usr/bin/env node
// Watches a local inspection run (scripts/inspect.sh, #1207) through
// Chromium's DevTools protocol on 127.0.0.1 and prints its console messages
// and network events, redacted: a request is its method, scheme, host and
// path without query, then its status or error code. Headers, cookies, query
// strings and request and response bodies are never read or printed, so
// license payloads and media never are either. Console text keeps no URL
// query, token-shaped value or secret-named field.
//
//   node apps/desktop/scripts/inspect-watch.mjs [--port 9222]
//
// Its output still describes a signed-in session: keep it out of issues and
// commits, and delete any saved copy when the session ends.
import { pathToFileURL } from 'node:url';

const REDACTED = '[redacted]';
const MAX_TEXT = 600;
// Text beyond this is never examined, which also bounds the patterns' work.
const MAX_INPUT = 4000;

// Field names whose values are secrets wherever they appear in console text.
const SECRET_NAME = String.raw`[\w.-]{0,40}(?:token|secret|passw(?:or)?d|auth|cookie|session|sig(?:nature)?|key|code|credential|ticket|grant|bearer|license|nonce|jwt)[\w.-]{0,40}`;
const SECRET_FIELD = new RegExp(String.raw`(["']?)(${SECRET_NAME})\1(\s*[:=]\s*)("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s,;&}\]]+)`, 'gi');
const SCHEME_URL = /\b(?:https?|wss?|tachiai|blob|data|file):[^\s"'<>`)\]]+/gi;
const AUTH_SCHEME = /\b(Bearer|Basic|Digest|Negotiate)\s+[\w.~+/=-]+/gi;
const JWT = /\beyJ[\w-]{4,}\.[\w-]{4,}\.[\w-]*/g;
// A long run of letters and digits, as tokens, keys, signatures and ids are.
const OPAQUE = /[\w+/=%~-]{32,}/g;
const opaque = text => /[0-9]/.test(text) && /[A-Za-z]/.test(text);

// One path segment, unless it looks like a token or an id (#1207): a JWT, or
// a long opaque run with digits. A file extension stays.
export function redactPathSegment(segment) {
  if (/^[\w-]+\.[\w-]+\.[\w-]+$/.test(segment) && segment.length >= 40) return REDACTED;
  const [, base, extension = ''] = /^(.*?)((?:\.[A-Za-z0-9]{1,5})?)$/.exec(segment);
  return /^[\w+=%~-]{24,}$/.test(base) && opaque(base) ? `${REDACTED}${extension}` : segment;
}

// A URL as scheme, host and path: no credentials, query or fragment, and no
// token-shaped path segment. data: and blob: URLs keep only their scheme.
export function redactUrl(raw) {
  let url;
  try { url = new URL(String(raw)); } catch { return '[url]'; }
  if (!url.host && url.protocol !== 'file:') return `${url.protocol}${REDACTED}`;
  // The app's own origins serve only its built files, whose hashed names stay.
  if (url.protocol === 'tachiai:') return `${url.protocol}//${url.host}${url.pathname}`;
  const path = url.pathname.split('/').map(redactPathSegment).join('/');
  return `${url.protocol}//${url.host}${path}`;
}

// Text outside URLs: authorization values, secret-named fields, JWTs and
// long opaque runs are replaced. A field keeps a short number or a literal,
// such as an error code.
function redactPlain(text) {
  return text
    .replace(AUTH_SCHEME, (_match, scheme) => `${scheme} ${REDACTED}`)
    .replace(SECRET_FIELD, (match, quote, name, separator, value) =>
      /^["']?(?:-?\d{1,4}|true|false|null|undefined)["']?$/.test(value) ? match : `${quote}${name}${quote}${separator}${REDACTED}`)
    .replace(JWT, REDACTED)
    .replace(OPAQUE, run => opaque(run) && !run.includes(REDACTED) ? REDACTED : run);
}

// Free text, as console messages and exceptions are: URLs lose their query
// and token-shaped path segments, and the rest is redacted as above. Long
// text is cut.
export function redactText(raw) {
  const text = String(raw).slice(0, MAX_INPUT);
  let redacted = '';
  let last = 0;
  for (const match of text.matchAll(SCHEME_URL)) {
    redacted += redactPlain(text.slice(last, match.index)) + redactUrl(match[0]);
    last = match.index + match[0].length;
  }
  redacted += redactPlain(text.slice(last));
  return redacted.length > MAX_TEXT ? `${redacted.slice(0, MAX_TEXT)}…` : redacted;
}

// A console argument: primitives by value, objects only by their type and
// class or error description. Object previews, which can hold any page data,
// are never read.
export function describeArgument(argument) {
  if (!argument || typeof argument !== 'object') return '';
  if (argument.type === 'string') return redactText(argument.value);
  if ('value' in argument && argument.type !== 'object') return redactText(String(argument.value));
  if (argument.unserializableValue) return String(argument.unserializableValue);
  if (argument.subtype === 'error' && argument.description) return redactText(argument.description);
  return `[${argument.subtype ?? argument.type}${argument.className ? ` ${argument.className}` : ''}]`;
}

// Formats one protocol event as a line, or returns undefined for events this
// watcher does not print. requests maps request ids to their redacted
// method and URL; only those two fields are kept.
export function formatEvent(method, params, requests = new Map()) {
  switch (method) {
    case 'Network.requestWillBeSent': {
      const line = params.redirectResponse
        ? `${params.request.method} ${redactUrl(params.redirectResponse.url ?? params.request.url)} -> ${Number(params.redirectResponse.status)}`
        : undefined;
      requests.set(params.requestId, `${params.request.method} ${redactUrl(params.request.url)}`);
      return line;
    }
    case 'Network.responseReceived': {
      const request = requests.get(params.requestId) ?? redactUrl(params.response.url);
      return `${request} -> ${Number(params.response.status)}`;
    }
    case 'Network.loadingFinished': requests.delete(params.requestId); return undefined;
    case 'Network.loadingFailed': {
      const request = requests.get(params.requestId) ?? `request ${params.type ?? ''}`.trim();
      requests.delete(params.requestId);
      const reasons = [params.errorText, params.canceled ? 'canceled' : undefined, params.blockedReason,
        params.corsErrorStatus?.corsError].filter(reason => typeof reason === 'string' && /^[\w:. -]{1,80}$/.test(reason));
      return `${request} -> failed ${reasons.join(' ') || 'unknown'}`;
    }
    case 'Runtime.consoleAPICalled':
      return `console.${params.type}: ${(params.args ?? []).map(describeArgument).join(' ')}`;
    case 'Runtime.exceptionThrown': {
      const details = params.exceptionDetails ?? {};
      const where = details.url ? ` at ${redactUrl(details.url)}:${Number(details.lineNumber) + 1}` : '';
      return `exception: ${redactText(details.exception?.description ?? details.text ?? '')}${where}`;
    }
    case 'Log.entryAdded': {
      const { entry } = params;
      return `log.${entry.level} ${entry.source}: ${redactText(entry.text ?? '')}${entry.url ? ` (${redactUrl(entry.url)})` : ''}`;
    }
    default: return undefined;
  }
}

// A target's label: its type and redacted URL.
export const targetLabel = info => `${info.type} ${info.url ? redactUrl(info.url) : ''}`.trim();

const time = () => {
  const now = new Date();
  return `${now.toTimeString().slice(0, 8)}.${String(now.getMilliseconds()).padStart(3, '0')}`;
};

async function watch(port) {
  const version = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
  const socket = new WebSocket(version.webSocketDebuggerUrl);
  let next = 0;
  const send = (method, params = {}, sessionId) => {
    const id = ++next;
    socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  };
  const sessions = new Map();
  const requests = new Map();
  // Every page, frame and worker, as it starts; Network keeps no bodies and
  // its events carry no request body.
  const attach = sessionId => {
    send('Runtime.enable', {}, sessionId);
    send('Log.enable', {}, sessionId);
    send('Network.enable', { maxTotalBufferSize: 0, maxResourceBufferSize: 0, maxPostDataSize: 0 }, sessionId);
    send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, sessionId);
    send('Runtime.runIfWaitingForDebugger', {}, sessionId);
  };
  socket.addEventListener('open', () => {
    console.log(`${time()} watching 127.0.0.1:${port}`);
    send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
  });
  socket.addEventListener('message', event => {
    const message = JSON.parse(String(event.data));
    if (!message.method) return;
    const { method, params, sessionId } = message;
    if (method === 'Target.attachedToTarget') {
      sessions.set(params.sessionId, targetLabel(params.targetInfo));
      console.log(`${time()} [${sessions.get(params.sessionId)}] attached`);
      attach(params.sessionId);
      return;
    }
    if (method === 'Target.detachedFromTarget') {
      console.log(`${time()} [${sessions.get(params.sessionId) ?? 'target'}] detached`);
      sessions.delete(params.sessionId);
      return;
    }
    const line = formatEvent(method, params, requests);
    if (line !== undefined) console.log(`${time()} [${sessions.get(sessionId) ?? 'browser'}] ${line}`);
  });
  let opened = false;
  socket.addEventListener('open', () => { opened = true; });
  socket.addEventListener('close', () => { console.log(`${time()} the connection closed`); process.exit(0); });
  socket.addEventListener('error', () => { if (!opened) { console.error('The DevTools connection failed.'); process.exit(1); } });
  process.on('SIGINT', () => { socket.close(); process.exit(0); });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const args = process.argv.slice(2);
  const index = args.indexOf('--port');
  const port = index >= 0 ? args[index + 1] : process.env.TACHIAI_DESKTOP_INSPECT_PORT ?? '9222';
  if (!/^[0-9]{1,5}$/.test(port ?? '') || args.some((arg, at) => arg !== '--port' && at !== index + 1)) {
    console.error('usage: inspect-watch.mjs [--port PORT]');
    process.exit(2);
  }
  watch(Number(port)).catch(error => {
    console.error(`Could not reach the inspection run on 127.0.0.1:${port}: ${error.message}`);
    process.exit(1);
  });
}
