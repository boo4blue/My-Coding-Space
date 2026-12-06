const NOTION_VERSION = "2026-03-11";
const INTEGRATIONS = new Set(["github", "notion"]);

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
    notion: { configured: Boolean(await env.VAULT.get("integration:notion")) }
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
