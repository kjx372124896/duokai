import { CookieJar } from "tough-cookie";

const CDP_HOST = "127.0.0.1";
const DEFAULT_CDP_PORT = 9222;
const PAGE_ORIGIN = "https://one.alimama.com";
const HOMEPAGE = PAGE_ORIGIN + "/index.html";
const TASK_LIST_ORIGIN = "https://bpcommon.alimama.com";
const TASK_LIST_PATH = "/commonapi/report/async/findPage.json";
const DOWNLOAD_LIST_PAGE = HOMEPAGE + "#!/report/download-list";
const LOGIN_ROUTE = "#!/login/index";
const ACCESS_CHECK_URL = PAGE_ORIGIN + "/member/checkAccess.json";

export function normalizeAlimamaMemberId(value) {
  if (Number.isSafeInteger(value) && value > 0) return String(value);
  return typeof value === "string" && /^[1-9]\d{0,19}$/.test(value) ? value : null;
}

export function readAlimamaMemberId(response, loginPointId) {
  if (response?.info?.ok !== true || !loginPointId || response.data?.loginPointId !== loginPointId) return null;
  return normalizeAlimamaMemberId(response.data.meta?.memberId);
}

async function waitFor(promise, timeoutMs) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((resolve) => { timer = setTimeout(() => resolve(null), timeoutMs); })]);
  } finally { clearTimeout(timer); }
}

function loopbackWebSocket(input, port) {
  const url = new URL(input);
  if (![CDP_HOST, "localhost", "::1"].includes(url.hostname)) {
    throw new Error("Refusing a non-loopback CDP endpoint.");
  }
  if (Number(url.port) !== port || !["ws:", "wss:"].includes(url.protocol)) {
    throw new Error("Unexpected CDP WebSocket endpoint.");
  }
  return url.href;
}

async function getJson(port, path, method = "GET") {
  const response = await fetch("http://" + CDP_HOST + ":" + port + path, {
    method,
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(5_000),
  });
  if (!response.ok) throw new Error("Chrome CDP endpoint is unavailable.");
  return response.json();
}

function findAlimamaPage(targets) {
  return targets.find((target) => {
    if (target.type !== "page") return false;
    try { return new URL(target.url).origin === PAGE_ORIGIN; } catch { return false; }
  });
}

class CDPClient {
  #socket;
  #nextId = 0;
  #pending = new Map();
  #listeners = new Map();

  constructor(socket) {
    this.#socket = socket;
    socket.addEventListener("message", (event) => {
      let message;
      try { message = JSON.parse(String(event.data)); } catch { return; }
      if (message.method) {
        for (const listener of this.#listeners.get(this.#eventKey(message.method, message.sessionId)) ?? []) {
          try { listener(message.params ?? {}); } catch { /* Ignore observer errors. */ }
        }
        return;
      }
      if (message.id === undefined) return;
      const pending = this.#pending.get(message.id);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.#pending.delete(message.id);
      if (message.error) pending.reject(new Error("CDP command failed: " + message.error.message));
      else pending.resolve(message.result ?? {});
    });

    const rejectAll = () => {
      for (const pending of this.#pending.values()) {
        clearTimeout(pending.timer);
        pending.reject(new Error("CDP connection closed."));
      }
      this.#pending.clear();
    };
    socket.addEventListener("error", rejectAll);
    socket.addEventListener("close", rejectAll);
  }

  static async connect(url) {
    const socket = new WebSocket(url);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("CDP connection timed out.")), 5_000);
      socket.addEventListener("open", () => {
        clearTimeout(timer);
        resolve();
      }, { once: true });
      socket.addEventListener("error", () => {
        clearTimeout(timer);
        reject(new Error("CDP WebSocket connection failed."));
      }, { once: true });
    });
    return new CDPClient(socket);
  }

  #eventKey(method, sessionId) {
    return (sessionId ?? "") + ":" + method;
  }

  on(method, listener, sessionId) {
    const key = this.#eventKey(method, sessionId);
    const listeners = this.#listeners.get(key) ?? new Set();
    listeners.add(listener);
    this.#listeners.set(key, listeners);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) this.#listeners.delete(key);
    };
  }

  send(method, params = {}, sessionId) {
    const id = ++this.#nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error("CDP command timed out: " + method));
      }, 10_000);
      this.#pending.set(id, { resolve, reject, timer });
      this.#socket.send(JSON.stringify({ id, method, params, sessionId }));
    });
  }

  close() {
    this.#socket.close();
  }
}

async function connectBrowser(cdpPort) {
  const version = await getJson(cdpPort, "/json/version");
  return CDPClient.connect(loopbackWebSocket(version.webSocketDebuggerUrl, cdpPort));
}

async function withBackgroundPage(cdpPort, callback) {
  const browser = await connectBrowser(cdpPort);
  let targetId;
  try {
    ({ targetId } = await browser.send("Target.createTarget", { url: "about:blank", background: true, hidden: true }));
    const { sessionId } = await browser.send("Target.attachToTarget", { targetId, flatten: true });
    return await callback({
      send: (method, params) => browser.send(method, params, sessionId),
      on: (method, listener) => browser.on(method, listener, sessionId),
    });
  } finally {
    if (targetId) await browser.send("Target.closeTarget", { targetId }).catch(() => {});
    browser.close();
  }
}

export async function closeManagedChrome(cdpPort) {
  const browser = await connectBrowser(cdpPort);
  try { await browser.send("Browser.close"); }
  catch { /* A graceful shutdown can close the socket before acknowledging the command. */ }
  finally { browser.close(); }
  for (let attempt = 0; attempt < 25; attempt++) {
    try { await getJson(cdpPort, "/json/version"); }
    catch { return; }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("Chrome did not close.");
}

export async function openAlimamaHomepage(cdpPort) {
  const page = findAlimamaPage(await getJson(cdpPort, "/json/list"));
  if (!page?.webSocketDebuggerUrl) {
    await getJson(cdpPort, "/json/new?" + encodeURIComponent(HOMEPAGE), "PUT");
    return;
  }
  const client = await CDPClient.connect(loopbackWebSocket(page.webSocketDebuggerUrl, cdpPort));
  try {
    if (page.url !== HOMEPAGE) {
      const navigation = await client.send("Page.navigate", { url: HOMEPAGE });
      if (navigation.errorText) throw new Error("The Alimama homepage could not be opened.");
    }
    await client.send("Page.bringToFront");
  } finally {
    client.close();
  }
}

function readCredentialFields(request) {
  let csrfId = null;
  let loginPointId = null;
  try {
    const url = new URL(request.url);
    csrfId = url.searchParams.get("csrfId");
    loginPointId = url.searchParams.get("loginPointId");
  } catch { /* Ignore malformed request URLs. */ }

  if (request.postData) {
    try {
      const body = JSON.parse(request.postData);
      csrfId ||= typeof body.csrfId === "string" ? body.csrfId : null;
      loginPointId ||= typeof body.loginPointId === "string" ? body.loginPointId : null;
    } catch {
      const body = new URLSearchParams(request.postData);
      csrfId ||= body.get("csrfId");
      loginPointId ||= body.get("loginPointId");
    }
  }
  return { csrfId, loginPointId };
}

function sessionError(code) {
  return Object.assign(new Error(code), { code });
}

function isLoginPage(rawUrl) {
  try {
    const url = new URL(rawUrl);
    return (url.origin === PAGE_ORIGIN && url.hash.split("?")[0] === LOGIN_ROUTE)
      || (url.origin === "https://login.taobao.com" && /^\/member\/login(?:\.|\/|$)/.test(url.pathname));
  } catch { return false; }
}

function watchLoginPage(client, frameId, callback) {
  const onSameDocument = client.on("Page.navigatedWithinDocument", (event) => {
    if (event.frameId === frameId && isLoginPage(event.url)) callback();
  });
  const onNavigation = client.on("Page.frameNavigated", ({ frame }) => {
    if (frame.id === frameId && isLoginPage(frame.url + (frame.urlFragment ?? ""))) callback();
  });
  return [onSameDocument, onNavigation];
}

async function readAccessResponse(client, requestId) {
  const { body, base64Encoded } = await client.send("Network.getResponseBody", { requestId });
  return base64Encoded ? null : JSON.parse(body);
}

export async function probeAlimamaLogin({ cdpPort, waitForAccessMs = 12_000 }) {
  return withBackgroundPage(cdpPort, async (client) => {
    await client.send("Network.enable");
    await client.send("Page.enable");
    const { frameTree: { frame } } = await client.send("Page.getFrameTree");
    const requests = new Map();
    let finish;
    const checked = new Promise((resolve) => { finish = resolve; });
    watchLoginPage(client, frame.id, () => finish({ error: "SESSION_LOGIN_REQUIRED" }));
    client.on("Network.requestWillBeSent", ({ requestId, frameId, request }) => {
      if (frameId === frame.id && request.method === "POST" && request.url === ACCESS_CHECK_URL) requests.set(requestId, null);
    });
    client.on("Network.responseReceived", ({ requestId, response }) => {
      if (!requests.has(requestId) || response.url !== ACCESS_CHECK_URL) return;
      if (response.status === 401) finish({ error: "SESSION_LOGIN_REQUIRED" });
      else requests.set(requestId, response.status);
    });
    client.on("Network.loadingFinished", ({ requestId }) => {
      const status = requests.get(requestId);
      requests.delete(requestId);
      if (status !== 200) return;
      void readAccessResponse(client, requestId).then((response) => {
        if (response?.info?.ok !== true || typeof response.data?.loginPointId !== "string" || !response.data.loginPointId) return;
        finish({ platformMemberId: readAlimamaMemberId(response, response.data.loginPointId) });
      }).catch(() => {});
    });
    client.on("Network.loadingFailed", ({ requestId }) => requests.delete(requestId));
    const navigation = await client.send("Page.navigate", { url: HOMEPAGE });
    if (navigation.errorText) throw sessionError("SESSION_CHECK_UNAVAILABLE");
    const result = await waitFor(checked, waitForAccessMs);
    if (!result || result.error) throw sessionError(result?.error ?? "SESSION_CHECK_UNAVAILABLE");
    const { cookies } = await client.send("Network.getCookies", { urls: [PAGE_ORIGIN + "/"] }).catch(() => ({}));
    const nickname = cookies?.find((cookie) => ["_nk_", "tracknick", "lgc"].includes(cookie.name))?.value;
    return { platformMemberId: result.platformMemberId, nickname };
  });
}

function cookieToSetCookie(cookie) {
  const parts = [cookie.name + "=" + cookie.value, "Path=" + (cookie.path || "/")];
  const domain = String(cookie.domain || "");
  if (domain.startsWith(".")) parts.push("Domain=" + domain.slice(1));
  if (cookie.secure) parts.push("Secure");
  if (cookie.httpOnly) parts.push("HttpOnly");
  if (cookie.sameSite && cookie.sameSite !== "Unspecified") {
    parts.push("SameSite=" + cookie.sameSite);
  }
  if (!cookie.session && Number(cookie.expires) > 0) {
    parts.push("Expires=" + new Date(Number(cookie.expires) * 1000).toUTCString());
  }
  return parts.join("; ");
}

async function buildCookieJar(cookies) {
  const jar = new CookieJar();
  const unique = new Map();
  for (const cookie of cookies) {
    const key = [cookie.domain, cookie.path, cookie.name].join("|");
    unique.set(key, cookie);
  }

  for (const cookie of unique.values()) {
    const domain = String(cookie.domain || "").replace(/^\./, "");
    if (!domain) continue;
    try {
      await jar.setCookie(
        cookieToSetCookie(cookie),
        "https://" + domain + "/",
        { ignoreError: true },
      );
    } catch {
      // Invalid cookies are ignored and never logged.
    }
  }
  return jar;
}

export async function captureAlimamaSession({
  cdpPort = Number(process.env.CDP_PORT ?? DEFAULT_CDP_PORT),
  waitForRequestMs = 12_000,
  background = false,
} = {}) {
  if (!Number.isInteger(cdpPort) || cdpPort < 1 || cdpPort > 65_535) {
    throw new TypeError("CDP_PORT must be a valid TCP port.");
  }

  if (background) return withBackgroundPage(cdpPort, (client) => captureFromPage(client, "about:blank", waitForRequestMs));
  const page = findAlimamaPage(await getJson(cdpPort, "/json/list"));
  if (!page?.webSocketDebuggerUrl || isLoginPage(page.url)) throw sessionError("SESSION_LOGIN_REQUIRED");
  const client = await CDPClient.connect(loopbackWebSocket(page.webSocketDebuggerUrl, cdpPort));
  try { return await captureFromPage(client, page.url, waitForRequestMs); }
  finally { client.close(); }
}

async function captureFromPage(client, pageUrl, waitForRequestMs) {
  const unsubscribe = [];
  try {
    await client.send("Network.enable");
    await client.send("Page.enable");
    const { frameTree: { frame } } = await client.send("Page.getFrameTree");

    let capturedRequest = null;
    let resolveRequest;
    const requestPromise = new Promise((resolve) => { resolveRequest = resolve; });
    let loginRequired = false;
    unsubscribe.push(...watchLoginPage(client, frame.id, () => {
      loginRequired = true;
      resolveRequest({ loginRequired: true });
    }));
    const accessRequests = new Map();
    const accessByLoader = new Map();
    unsubscribe.push(client.on("Network.requestWillBeSent", (event) => {
      if (event.frameId !== frame.id || !event.loaderId || event.loaderId === frame.loaderId) return;
      try {
        if (event.request.method === "POST" && event.request.url === ACCESS_CHECK_URL) {
          const access = { ok: false, resolve: null };
          accessByLoader.set(event.loaderId, new Promise((resolve) => { access.resolve = resolve; }));
          accessRequests.set(event.requestId, access);
        }
        if (capturedRequest || event.request.method !== "GET") return;
        const url = new URL(event.request.url);
        if (url.origin !== TASK_LIST_ORIGIN || url.pathname !== TASK_LIST_PATH) return;
        capturedRequest = event;
        resolveRequest(capturedRequest);
      } catch { /* Ignore non-URL requests. */ }
    }));
    unsubscribe.push(client.on("Network.responseReceived", ({ requestId, response }) => {
      const access = accessRequests.get(requestId);
      if (access) access.ok = response.url === ACCESS_CHECK_URL && response.status === 200;
    }));
    unsubscribe.push(client.on("Network.loadingFinished", ({ requestId }) => {
      const access = accessRequests.get(requestId);
      if (!access) return;
      accessRequests.delete(requestId);
      if (!access.ok) { access.resolve(null); return; }
      void readAccessResponse(client, requestId).then(access.resolve).catch(() => access.resolve(null));
    }));
    unsubscribe.push(client.on("Network.loadingFailed", ({ requestId }) => {
      accessRequests.get(requestId)?.resolve(null);
      accessRequests.delete(requestId);
    }));

    if (pageUrl === DOWNLOAD_LIST_PAGE) {
      await client.send("Page.reload", { ignoreCache: true });
    } else {
      const routeCommitted = new Promise((resolve) => {
        unsubscribe.push(client.on("Page.navigatedWithinDocument", (event) => {
          if (event.frameId === frame.id && event.url === DOWNLOAD_LIST_PAGE) resolve(true);
        }));
      });
      const navigation = await client.send("Page.navigate", { url: DOWNLOAD_LIST_PAGE });
      if (navigation.errorText) throw sessionError("SESSION_PAGE_NOT_READY");
      if (!navigation.loaderId) {
        // Reload only after the new hash has committed so the access check runs on the report page.
        if (!await waitFor(routeCommitted, 5_000)) {
          throw Object.assign(new Error("The download-list page did not finish navigating."), { code: 'SESSION_PAGE_NOT_READY' });
        }
        await client.send("Page.reload", { ignoreCache: true });
      }
    }
    let request = await waitFor(requestPromise, Math.min(3_000, waitForRequestMs));
    if (!request) {
      const refreshControl = await client.send("Runtime.evaluate", {
        expression: "new Promise((resolve) => { const started = Date.now(); const find = () => { const controls = Array.from(document.querySelectorAll('button,[role=button]')); const target = controls.find((el) => (el.innerText || '').replace(/\\s/g, '').includes('刷新表格')); if (target) { const rect = target.getBoundingClientRect(); resolve({ found: true, disabled: Boolean(target.disabled) || target.getAttribute('aria-disabled') === 'true', visible: rect.width > 0 && rect.height > 0, x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }); return; } if (Date.now() - started > 3500) { resolve({ found: false }); return; } setTimeout(find, 200); }; find(); })",
        returnByValue: true,
        awaitPromise: true,
      });
      const control = refreshControl.result?.value;
      if (!capturedRequest) {
        if (loginRequired) throw sessionError("SESSION_LOGIN_REQUIRED");
        if (refreshControl.exceptionDetails || !control?.found || control.disabled || !control.visible) {
          throw Object.assign(new Error("The download-list page is not ready for its read-only refresh."), { code: 'SESSION_PAGE_NOT_READY' });
        }
        for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) {
          await client.send("Input.dispatchMouseEvent", { type, x: control.x, y: control.y,
            ...(type !== "mouseMoved" ? { button: "left", clickCount: 1 } : {}) });
        }
      }
      request = await waitFor(requestPromise, waitForRequestMs);
    }

    if (request?.loginRequired) throw sessionError("SESSION_LOGIN_REQUIRED");
    if (!request) throw sessionError("SESSION_REQUEST_NOT_OBSERVED");
    const credentials = readCredentialFields(request.request);
    if (!credentials.csrfId || !credentials.loginPointId) {
      throw Object.assign(new Error("The live page request did not contain both required runtime credential fields."), { code: 'SESSION_CREDENTIALS_MISSING' });
    }

    const cookieResult = await client.send("Network.getCookies", {
      urls: [PAGE_ORIGIN + "/", TASK_LIST_ORIGIN + "/"],
    });
    const cookies = Array.isArray(cookieResult.cookies) ? cookieResult.cookies : [];
    const cookieJar = await buildCookieJar(cookies);
    const [oneCookieHeader, commonCookieHeader] = await Promise.all([
      cookieJar.getCookieString(PAGE_ORIGIN + "/"),
      cookieJar.getCookieString(TASK_LIST_ORIGIN + "/"),
    ]);
    if (!oneCookieHeader || !commonCookieHeader) {
      throw Object.assign(new Error("The browser did not provide matching cookies for both Alimama API origins."), { code: 'SESSION_COOKIE_MISSING' });
    }

    const access = accessByLoader.get(request.loaderId);
    const platformMemberId = access ? readAlimamaMemberId(await waitFor(access, 2_000), credentials.loginPointId) : null;
    return {
      cookieJar,
      csrfId: credentials.csrfId,
      loginPointId: credentials.loginPointId,
      platformMemberId,
      cookieCount: cookies.length,
      capturedAt: new Date().toISOString(),
      pageOrigin: PAGE_ORIGIN,
      taskListOrigin: TASK_LIST_ORIGIN,
    };
  } finally {
    for (const remove of unsubscribe) remove();
  }
}
