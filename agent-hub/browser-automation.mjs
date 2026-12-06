const SESSION_KEY = "browser:active_session";
const MAX_PAGE_TEXT = 6000;

function isIpAddress(host) {
  if (host.includes(":")) return true;
  const parts = host.split(".");
  if (parts.length === 4 && parts.every(part => part.length > 0 && [...part].every(char => char >= "0" && char <= "9") && Number(part) <= 255)) return true;
  try { return new URL("http://" + host).hostname !== host; } catch { return false; }
}

function safeUrl(value) {
  if (typeof value !== "string" || value.length > 2048) throw new Error("Provide a valid URL.");
  let url;
  try { url = new URL(value); } catch { throw new Error("Provide a valid absolute URL."); }
  if (!["http:", "https:"].includes(url.protocol)) throw new Error("Only HTTP and HTTPS pages are allowed.");
  if (url.username || url.password) throw new Error("URLs containing embedded credentials are blocked.");
  const host = url.hostname.toLowerCase();
  if (!host || !host.includes(".") || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal") || host.endsWith(".test")) {
    throw new Error("Local and internal hostnames are blocked.");
  }
  if (/^(?:\d{1,3}\.){3}\d{1,3}$/.test(host) || host.includes(":")) {
    throw new Error("Direct IP-address navigation is blocked.");
  }
  return url.toString();
}

function normalizeAllowedDomains(url, values) {
  const base = new URL(url).hostname.toLowerCase();
  const allowed = new Set([base, "*." + base]);
  if (values !== undefined && !Array.isArray(values)) throw new Error("allow_domains must be an array of hostnames.");
  if ((values || []).length > 20) throw new Error("You can add at most 20 extra allowed domains.");
  for (const raw of values || []) {
    if (typeof raw !== "string") throw new Error("Allowed domains must be hostnames.");
    const pattern = raw.trim().toLowerCase();
    const host = pattern.startsWith("*.") ? pattern.slice(2) : pattern;
    if (!/^[a-z0-9.-]+$/.test(host) || !host.includes(".") || host.startsWith(".") || host.endsWith(".") || host.includes("..") || host === "localhost" || host.endsWith(".local") || host.endsWith(".internal") || isIpAddress(host) ) {
      throw new Error("Allowed domains must be public hostnames or *.subdomain patterns, without schemes, ports, or paths.");
    }
    allowed.add(pattern);
  }
  return [...allowed];
}

function isAllowedHost(hostname, allowedDomains) {
  const host = hostname.toLowerCase();
  return allowedDomains.some(pattern => {
    if (pattern.startsWith("*.")) {
      const suffix = pattern.slice(2);
      return host.endsWith("." + suffix);
    }
    return host === pattern;
  });
}

async function activeSession(env) {
  const raw = await env.VAULT.get(SESSION_KEY);
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { await env.VAULT.delete(SESSION_KEY); return null; }
}

async function parseBrowserResponse(response) {
  const body = await response.json().catch(() => ({}));
  if (!response.ok || body?.success === false) {
    const message = String(body?.errors?.[0]?.message || body?.error || "Browser Run request failed.").slice(0, 240);
    throw new Error("Browser Run: " + message);
  }
  return body?.result ?? null;
}

async function runInSession(env, session, code) {
  if (!env.BROWSER) throw new Error("Browser Run is not configured on this Worker yet.");
  const response = await env.BROWSER.script(code, {
    sessionId: session.sessionId,
    targetId: session.targetId,
    library: "playwright",
    timeout: 30000
  });
  try {
    const result = await parseBrowserResponse(response);
    session.expiresAt = new Date(Date.now() + 300000).toISOString();
    await env.VAULT.put(SESSION_KEY, JSON.stringify(session), { expirationTtl: 600 });
    return result;
  } catch (error) {
    if (response.status === 404 || response.status === 410) await env.VAULT.delete(SESSION_KEY);
    throw error;
  }
}

export async function browserStatus(env) {
  if (!env.BROWSER) return { configured: false, active: false, message: "Browser Run binding is not configured." };
  const [session, limits] = await Promise.all([
    activeSession(env),
    env.BROWSER.limits().catch(() => null)
  ]);
  if (!session) return { configured: true, active: false, limits };
  const current = await env.BROWSER.getSession(session.sessionId).catch(() => null);
  if (!current) {
    await env.VAULT.delete(SESSION_KEY);
    return { configured: true, active: false, limits };
  }
  return {
    configured: true,
    active: true,
    url: session.url,
    createdAt: session.createdAt,
    expiresAt: session.expiresAt,
    limits
  };
}

export async function browserOpen(env, input) {
  if (!env.BROWSER) throw new Error("Browser Run is not configured on this Worker yet.");
  const url = safeUrl(input?.url);
  let session = await activeSession(env);
  if (session) {
    const current = await env.BROWSER.getSession(session.sessionId).catch(() => null);
    if (current) {
      if (!isAllowedHost(new URL(url).hostname, session.allowedDomains || [])) {
        throw new Error("This hostname is outside the active browser session allowlist. Close the session and reopen with allow_domains including this hostname.");
      }
      const result = await runInSession(env, session, `async ({ page }) => {
        await page.goto(${JSON.stringify(url)}, { waitUntil: "domcontentloaded", timeout: 25000 });
        return { title: await page.title(), url: page.url() };
      }`);
      session.url = result.url;
      await env.VAULT.put(SESSION_KEY, JSON.stringify(session), { expirationTtl: 600 });
      const live = await env.BROWSER.getLiveView(session.sessionId, {
        targetId: session.targetId,
        mode: "devtools",
        liveViewUrlExpiresInMs: 300000
      });
      return { ...result, liveViewUrl: live.devtoolsFrontendUrl, reusedSession: true, liveViewExpiresInSeconds: 300, allowedDomains: session.allowedDomains };
    }
    await env.VAULT.delete(SESSION_KEY);
  }
  const allowedDomains = normalizeAllowedDomains(url, input?.allow_domains);
  const acquired = await env.BROWSER.acquire({
    targets: true,
    keepAlive: 300000,
    liveViewUrlExpiresInMs: 300000,
    guardrails: { allowedDomains }
  });
  const sessionId = acquired?.sessionId;
  const target = acquired?.targets?.find(item => item.type === "page");
  const targetId = target?.id;
  if (!sessionId || !targetId) {
    if (sessionId) await env.BROWSER.closeSession(sessionId).catch(() => {});
    throw new Error("Browser Run did not return a page target for the new session.");
  }
  session = {
    sessionId,
    targetId,
    url,
    allowedDomains,
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 300000).toISOString()
  };
  try {
    const result = await runInSession(env, session, `async ({ page }) => {
      await page.goto(${JSON.stringify(url)}, { waitUntil: "domcontentloaded", timeout: 25000 });
      return { title: await page.title(), url: page.url() };
    }`);
    session.url = result.url;
    await env.VAULT.put(SESSION_KEY, JSON.stringify(session), { expirationTtl: 600 });
    const live = await env.BROWSER.getLiveView(sessionId, {
      targetId,
      mode: "devtools",
      liveViewUrlExpiresInMs: 300000
    });
    return {
      title: result?.title || "",
      url: result?.url || url,
      liveViewUrl: live.devtoolsFrontendUrl,
      reusedSession: false,
      allowedDomains,
      liveViewExpiresInSeconds: 300
    };
  } catch (error) {
    await env.BROWSER.closeSession(sessionId).catch(() => {});
    await env.VAULT.delete(SESSION_KEY);
    throw error;
  }
}

export async function browserNavigate(env, input) {
  const session = await activeSession(env);
  if (!session) throw new Error("No active browser session. Open a page first.");
  const url = safeUrl(input?.url);
  if (!isAllowedHost(new URL(url).hostname, session.allowedDomains || [])) throw new Error("This hostname is outside the active browser session allowlist. Close the session and reopen with allow_domains including this hostname.");
  const result = await runInSession(env, session, `async ({ page }) => {
    await page.goto(${JSON.stringify(url)}, { waitUntil: "domcontentloaded", timeout: 25000 });
    return { title: await page.title(), url: page.url() };
  }`);
  session.url = result.url;
  await env.VAULT.put(SESSION_KEY, JSON.stringify(session), { expirationTtl: 600 });
  return result;
}

export async function browserInspect(env) {
  const session = await activeSession(env);
  if (!session) throw new Error("No active browser session. Open a page first.");
  return runInSession(env, session, `async ({ page }) => ({
    title: await page.title(),
    url: page.url(),
    text: (await page.locator("body").innerText({ timeout: 10000 })).slice(0, ${MAX_PAGE_TEXT})
  })`);
}

export async function browserScreenshot(env) {
  const session = await activeSession(env);
  if (!session) throw new Error("No active browser session. Open a page first.");
  const result = await runInSession(env, session, `async ({ page }) => {
    const bytes = await page.screenshot({ type: "jpeg", quality: 50, fullPage: false });
    let binary = "";
    for (let offset = 0; offset < bytes.length; offset += 0x8000) {
      binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
    }
    return {
      data: btoa(binary),
      mimeType: "image/jpeg",
      title: await page.title(),
      url: page.url(),
      bytes: bytes.length
    };
  }`);
  if (!result || typeof result.data !== "string" || result.data.length > 700000) {
    throw new Error("The screenshot was empty or exceeded the 500 KiB image limit.");
  }
  return { data: result.data, mimeType: "image/jpeg", title: result.title || "", url: result.url || session.url, bytes: result.bytes || 0 };
}


export async function browserClickLink(env, input) {
  const session = await activeSession(env);
  if (!session) throw new Error("No active browser session. Open a page first.");
  const name = typeof input?.name === "string" ? input.name.trim() : "";
  if (!name || name.length > 200) throw new Error("Provide a link name between 1 and 200 characters.");
  return runInSession(env, session, `async ({ page }) => {
    await page.getByRole("link", { name: ${JSON.stringify(name)}, exact: false }).first().click({ timeout: 10000 });
    return { title: await page.title(), url: page.url() };
  }`);
}

export async function browserFill(env, input) {
  const session = await activeSession(env);
  if (!session) throw new Error("No active browser session. Open a page first.");
  const selector = typeof input?.selector === "string" ? input.selector.trim() : "";
  const value = typeof input?.value === "string" ? input.value : "";
  if (!selector || selector.length > 300) throw new Error("Provide a CSS selector between 1 and 300 characters.");
  if (value.length > 4000) throw new Error("Text is limited to 4,000 characters.");
  await runInSession(env, session, `async ({ page }) => {
    const locator = page.locator(${JSON.stringify(selector)}).first();
    const details = await locator.evaluate(el => ({
      type: (el.getAttribute("type") || "").toLowerCase(),
      name: (el.getAttribute("name") || "").toLowerCase(),
      id: (el.getAttribute("id") || "").toLowerCase(),
      autocomplete: (el.getAttribute("autocomplete") || "").toLowerCase()
    }));
    if (details.type === "password" || details.type === "file" || /password|one-time-code|verification.?code|otp/.test(details.name + " " + details.id + " " + details.autocomplete)) {
      throw new Error("Password, file, and one-time-code fields must be entered directly by the user in Live View.");
    }
    await locator.fill(${JSON.stringify(value)}, { timeout: 10000 });
    return { filled: true };
  }`);
  return { filled: true, submitCalled: false, note: "This tool did not call form submit or click a submit control. A page may still react to input/change events; review the result in Live View before continuing." };
}

export async function browserClose(env) {
  const session = await activeSession(env);
  if (!session) return { closed: false, message: "No active browser session." };
  const result = await env.BROWSER.closeSession(session.sessionId);
  await env.VAULT.delete(SESSION_KEY);
  return { closed: true, status: result };
}
