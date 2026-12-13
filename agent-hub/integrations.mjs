const NOTION_VERSION = "2026-03-11";
const INTEGRATIONS = new Set(["github", "notion", "forge3d"]);

const b64 = bytes => btoa(String.fromCharCode(...bytes));
const fromB64 = value => Uint8Array.from(atob(value), char => char.charCodeAt(0));

function assertIntegration(id) {
  if (!INTEGRATIONS.has(id)) throw new Error("Unsupported integration.");
}

async function readToken(env, id) {
  assertIntegration(id);
  const raw = await env.VAULT.get("integration:" + id);
  if (!raw) return null;
  const item = JSON.parse(raw);
  const key = await crypto.subtle.importKey("raw", fromB64(env.MASTER_KEY), { name: "AES-GCM" }, false, ["decrypt"]);
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromB64(item.iv) }, key, fromB64(item.data));
  return new TextDecoder().decode(plain);
}

export async function readIntegrationToken(env, id) { return readToken(env, id); }

export async function saveIntegrationToken(env, id, token) {
  assertIntegration(id);
  if (typeof token !== "string" || token.trim().length < 20 || token.length > 4096) throw new Error("Provide a valid integration token.");
  const key = await crypto.subtle.importKey("raw", fromB64(env.MASTER_KEY), { name: "AES-GCM" }, false, ["encrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(token.trim()));
  await env.VAULT.put("integration:" + id, JSON.stringify({ iv: b64(iv), data: b64(new Uint8Array(cipher)) }));
  return { saved: true, integration: id };
}

export async function deleteIntegrationToken(env, id) {
  assertIntegration(id);
  await env.VAULT.delete("integration:" + id);
  return { deleted: true, integration: id };
}

export async function integrationStatus(env) {
  return {
    github: { configured: Boolean(await env.VAULT.get("integration:github")) },
    notion: { configured: Boolean(await env.VAULT.get("integration:notion")) },
    forge3d: { configured: Boolean(await env.VAULT.get("integration:forge3d")) }
  };
}

async function apiJson(response, service) {
  if (!response.ok) {
    const status = response.status;
    if (status === 401 || status === 403) throw new Error(service + " authentication failed or lacks required access (HTTP " + status + ").");
    if (status === 429) throw new Error(service + " rate limit reached. Retry later.");
    throw new Error(service + " request failed (HTTP " + status + ").");
  }
  return response.json();
}

async function githubRequest(env, path) {
  const token = await readToken(env, "github");
  if (!token) throw new Error("GitHub is not connected. Add a token in the Agent Hub integration settings.");
  const response = await fetch("https://api.github.com" + path, {
    headers: {
      Authorization: "Bearer " + token,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "Free-AI-Agent-Hub"
    }
  });
  return apiJson(response, "GitHub");
}

async function notionRequest(env, path, options = {}) {
  const token = await readToken(env, "notion");
  if (!token) throw new Error("Notion is not connected. Add an integration token in the Agent Hub integration settings.");
  const response = await fetch("https://api.notion.com/v1" + path, {
    method: options.method || "GET",
    headers: {
      Authorization: "Bearer " + token,
      "Notion-Version": NOTION_VERSION,
      "Content-Type": "application/json"
    },
    body: options.body ? JSON.stringify(options.body) : undefined
  });
  return apiJson(response, "Notion");
}

export async function testIntegration(env, id) {
  assertIntegration(id);
  if (id === "github") {
    const user = await githubRequest(env, "/user");
    return { ok: true, integration: id, account: user.login || null, scopes: null };
  }
  if (id === "forge3d") {
    const token = await readToken(env, "forge3d");
    if (!token) throw new Error("Forge3D write token is not connected.");
    const response = await fetch("https://api.github.com/repos/boo4blue/Forge3D", {
      headers: { Authorization: "Bearer " + token, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "Free-AI-Agent-Hub" }
    });
    const repo = await apiJson(response, "Forge3D");
    if (repo.full_name !== "boo4blue/Forge3D") throw new Error("The token did not resolve to the expected Forge3D repository.");
    return { ok: true, integration: id, repository: repo.full_name, private: Boolean(repo.private), defaultBranch: repo.default_branch };
  }
  const user = await notionRequest(env, "/users/me");
  return {
    ok: true,
    integration: id,
    name: user.name || null,
    ownerType: user.bot?.owner?.type || null,
    workspace: user.bot?.workspace_name || null
  };
}

export async function githubListRepositories(env, input = {}) {
  const limit = Math.max(1, Math.min(50, Number(input.limit) || 20));
  const data = await githubRequest(env, "/user/repos?sort=updated&per_page=" + limit);
  return {
    repositories: data.map(repo => ({
      name: repo.name,
      fullName: repo.full_name,
      private: Boolean(repo.private),
      defaultBranch: repo.default_branch,
      updatedAt: repo.updated_at,
      url: repo.html_url
    }))
  };
}

function githubRepoPath(owner, repo, suffix) {
  const valid = value => typeof value === "string" && /^[A-Za-z0-9_.-]{1,100}$/.test(value);
  if (!valid(owner) || !valid(repo)) throw new Error("Provide a valid GitHub owner and repository name.");
  return "/repos/" + encodeURIComponent(owner) + "/" + encodeURIComponent(repo) + suffix;
}

export async function githubGetRepository(env, input = {}) {
  const repo = await githubRequest(env, githubRepoPath(input.owner, input.repo, ""));
  return {
    name: repo.name,
    fullName: repo.full_name,
    private: Boolean(repo.private),
    description: repo.description || "",
    defaultBranch: repo.default_branch,
    openIssues: repo.open_issues_count,
    updatedAt: repo.updated_at,
    url: repo.html_url
  };
}

function safeGitHubPath(value, allowEmpty = false) {
  if (value === undefined || value === null || value === "") {
    if (allowEmpty) return "";
    throw new Error("Provide a repository file path.");
  }
  if (typeof value !== "string" || value.length > 512 || value.startsWith("/") || value.includes("\\") || value.includes("\0")) {
    throw new Error("Repository paths must be relative and no longer than 512 characters.");
  }
  const parts = value.split("/");
  if (parts.some(part => !part || part === "." || part === "..")) throw new Error("Repository path contains an invalid segment.");
  return parts.join("/");
}

function safeGitHubRef(value) {
  if (value === undefined || value === null || value === "") return "";
  if (typeof value !== "string" || value.length > 100 || /[\r\n\0]/.test(value)) throw new Error("Git ref must be a valid string up to 100 characters.");
  return value;
}

function isSensitiveGitHubPath(value) {
  const parts = String(value || "").toLowerCase().split("/");
  const base = parts.at(-1) || "";
  if (parts.some(part => part === ".env" || part.startsWith(".env."))) return true;
  if ([".npmrc", ".pypirc", ".netrc", "credentials.json", "service-account.json", "secrets.json", "id_rsa", "id_ed25519"].includes(base)) return true;
  if (/\.(?:pem|key|p12|pfx|jks|keystore|kdbx)$/i.test(base)) return true;
  return parts.some(part => /(^|[._-])(secrets?|credentials?|passwords?|tokens?)([._-]|$)/i.test(part));
}

function githubContentsPath(owner, repo, path, ref) {
  const safePath = safeGitHubPath(path, true);
  const safeRef = safeGitHubRef(ref);
  const suffix = "/contents" + (safePath ? "/" + safePath.split("/").map(encodeURIComponent).join("/") : "");
  return githubRepoPath(owner, repo, suffix + (safeRef ? "?ref=" + encodeURIComponent(safeRef) : ""));
}

export async function githubListRepositoryContents(env, input = {}) {
  const path = safeGitHubPath(input.path, true);
  const data = await githubRequest(env, githubContentsPath(input.owner, input.repo, path, input.ref));
  if (!Array.isArray(data)) {
    return {
      directory: false,
      file: {
        name: data.name,
        path: data.path,
        type: data.type,
        size: Number(data.size || 0),
        url: data.html_url || null
      }
    };
  }
  const visible = data.filter(item => !isSensitiveGitHubPath(item.path || item.name));
  return {
    directory: true,
    path,
    entries: visible.slice(0, 100).map(item => ({
      name: item.name,
      path: item.path,
      type: item.type,
      size: Number(item.size || 0),
      url: item.html_url || null
    })),
    truncated: visible.length > 100,
    hiddenSensitiveEntries: data.length - visible.length
  };
}

function redactGitHubSecrets(value) {
  let redacted = false;
  const patterns = [
    /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/g,
    /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
    /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/g,
    /\bAIza[0-9A-Za-z_-]{20,}\b/g,
    /\bsk-(?:proj-)?[A-Za-z0-9_-]{16,}\b/g,
    /\bntn_[A-Za-z0-9_-]{20,}\b/g,
    /\b\d{5,}:[A-Za-z0-9_-]{20,}\b/g,
    /\bAKIA[0-9A-Z]{16}\b/g
  ];
  let output = value;
  for (const pattern of patterns) {
    output = output.replace(pattern, () => { redacted = true; return "[REDACTED_SECRET]"; });
  }
  output = output.replace(/(\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|password|secret|token)\b\s*[:=]\s*["'])([^"'\r\n]{8,})(["'])/gi, (_match, prefix, _secret, suffix) => {
    redacted = true;
    return prefix + "[REDACTED_SECRET]" + suffix;
  });
  return { content: output, redacted };
}

export async function githubGetFileContents(env, input = {}) {
  const path = safeGitHubPath(input.path);
  if (isSensitiveGitHubPath(path)) throw new Error("Reading secret-like repository files is blocked.");
  const data = await githubRequest(env, githubContentsPath(input.owner, input.repo, path, input.ref));
  if (Array.isArray(data) || data?.type !== "file") throw new Error("The requested repository path is not a file. Use the directory listing tool.");
  const size = Number(data.size || 0);
  if (size > 100 * 1024) throw new Error("Repository file reads are limited to 100 KiB.");
  if (data.encoding !== "base64" || typeof data.content !== "string") throw new Error("GitHub did not return supported text-file content.");
  const binary = atob(data.content.replace(/\s/g, ""));
  const bytes = Uint8Array.from(binary, char => char.charCodeAt(0));
  if (bytes.length > 100 * 1024) throw new Error("Repository file reads are limited to 100 KiB.");
  if (bytes.some(byte => byte === 0)) throw new Error("Binary repository files are not returned.");
  let decoded;
  try { decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch { throw new Error("Repository file is not valid UTF-8 text."); }
  const safe = redactGitHubSecrets(decoded);
  const maxChars = 12000;
  return {
    path: data.path || path,
    size,
    sha: data.sha || null,
    url: data.html_url || null,
    content: safe.content.slice(0, maxChars),
    truncated: safe.content.length > maxChars,
    redacted: safe.redacted
  };
}

export async function githubListPullRequests(env, input = {}) {
  const state = ["open", "closed", "all"].includes(input.state) ? input.state : "open";
  const limit = Math.max(1, Math.min(30, Number(input.limit) || 20));
  const data = await githubRequest(env, githubRepoPath(input.owner, input.repo, "/pulls?state=" + state + "&per_page=" + limit));
  return {
    pullRequests: data.map(pr => ({
      number: pr.number,
      title: pr.title,
      state: pr.state,
      draft: Boolean(pr.draft),
      author: pr.user?.login || null,
      updatedAt: pr.updated_at,
      url: pr.html_url
    }))
  };
}

export async function githubListIssues(env, input = {}) {
  const state = ["open", "closed", "all"].includes(input.state) ? input.state : "open";
  const limit = Math.max(1, Math.min(30, Number(input.limit) || 20));
  const data = await githubRequest(env, githubRepoPath(input.owner, input.repo, "/issues?state=" + state + "&per_page=" + limit));
  return {
    issues: data.filter(item => !item.pull_request).map(issue => ({
      number: issue.number,
      title: issue.title,
      state: issue.state,
      author: issue.user?.login || null,
      updatedAt: issue.updated_at,
      url: issue.html_url
    }))
  };
}

export async function notionSearchPages(env, input = {}) {
  const query = typeof input.query === "string" ? input.query.trim() : "";
  if (query.length > 200) throw new Error("Notion search query is limited to 200 characters.");
  const pageSize = Math.max(1, Math.min(20, Number(input.limit) || 10));
  const data = await notionRequest(env, "/search", { method: "POST", body: { query, page_size: pageSize, filter: { property: "object", value: "page" } } });
  return {
    pages: (data.results || []).map(page => {
      const titleProperty = Object.values(page.properties || {}).find(property => property?.type === "title");
      const title = (titleProperty?.title || page.title || []).map(part => part.plain_text || part.text?.content || "").join("");
      return { id: page.id, title, url: page.url || null, lastEditedAt: page.last_edited_time || null };
    }),
    hasMore: Boolean(data.has_more)
  };
}

export async function notionReadPage(env, input = {}) {
  const compactId = typeof input.page_id === "string" ? input.page_id.replaceAll("-", "") : "";
  if (!/^[0-9a-f]{32}$/i.test(compactId)) throw new Error("Provide a valid Notion page ID.");
  const pageId = compactId.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");
  const page = await notionRequest(env, "/pages/" + pageId);
  const children = await notionRequest(env, "/blocks/" + pageId + "/children?page_size=50");
  const titleProperty = Object.values(page.properties || {}).find(property => property?.type === "title");
  const title = (titleProperty?.title || []).map(part => part.plain_text || "").join("");
  const blocks = (children.results || []).map(block => {
    const content = block[block.type];
    const rich = content?.rich_text || content?.title || [];
    return rich.map(part => part.plain_text || "").join("");
  }).filter(Boolean);
  return { id: page.id, title, url: page.url || null, blocks: blocks.slice(0, 30), hasMore: Boolean(children.has_more) };
}
// Wave 3 (v1.13.0): repo-watch commits + Notion sync writes. Writes only
// append blocks / create a child page under a page the owner picked; they
// never edit or delete existing content. If the integration lacks the
// Insert content capability, Notion returns 403 and the error surfaces.

export async function githubListCommits(env, input = {}) {
  const limit = Math.max(1, Math.min(30, Number(input.limit) || 10));
  const data = await githubRequest(env,
    githubRepoPath(input.owner, input.repo, "/commits?per_page=" + limit));
  return {
    commits: (Array.isArray(data) ? data : []).map(item => ({
      sha: item.sha || "",
      message: String(item.commit?.message || "").split("\n")[0].slice(0, 200),
      author: item.author?.login || item.commit?.author?.name || null,
      at: item.commit?.author?.date || null,
      url: item.html_url || null
    }))
  };
}

function notionPageId(value) {
  const compact = typeof value === "string" ? value.replaceAll("-", "") : "";
  if (!/^[0-9a-f]{32}$/i.test(compact)) throw new Error("Provide a valid Notion page ID.");
  return compact.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");
}

export async function notionAppendBlocks(env, pageId, blocks) {
  const id = notionPageId(pageId);
  if (!Array.isArray(blocks) || !blocks.length || blocks.length > 100) {
    throw new Error("Provide 1 to 100 blocks to append.");
  }
  const data = await notionRequest(env, "/blocks/" + id + "/children", {
    method: "PATCH",
    body: { children: blocks }
  });
  return { appended: Array.isArray(data.results) ? data.results.length : blocks.length };
}

export async function notionCreateChildPage(env, parentPageId, title, blocks = []) {
  const parentId = notionPageId(parentPageId);
  const cleanTitle = String(title || "").trim().slice(0, 120);
  if (!cleanTitle) throw new Error("Give the new page a title.");
  const data = await notionRequest(env, "/pages", {
    method: "POST",
    body: {
      parent: { page_id: parentId },
      properties: {
        title: [{ type: "text", text: { content: cleanTitle } }]
      },
      children: Array.isArray(blocks) ? blocks.slice(0, 100) : []
    }
  });
  return { id: data.id, url: data.url || null, title: cleanTitle };
}
