// src/core.ts
import { appendFileSync, readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
function getInput(env, name) {
  return (env[`INPUT_${name.replace(/ /g, "_").toUpperCase()}`] ?? "").trim();
}
function getBooleanInput(env, name, fallback) {
  const raw = getInput(env, name).toLowerCase();
  if (!raw)
    return fallback;
  if (["true", "yes", "1", "on"].includes(raw))
    return true;
  if (["false", "no", "0", "off"].includes(raw))
    return false;
  throw new Error(`Input ${name} must be true or false, not "${raw}".`);
}
function escapeData(text) {
  return text.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
}
function plainLine(text) {
  const line = text.replace(/[\r\n]+/g, " ");
  return /^\s*::/.test(line) ? `> ${line}` : line;
}
var stdoutLogger = {
  info: (message) => console.log(plainLine(message)),
  notice: (message) => console.log(`::notice::${escapeData(message)}`),
  warning: (message) => console.log(`::warning::${escapeData(message)}`),
  error: (message) => console.log(`::error::${escapeData(message)}`),
  mask: (secret) => {
    if (secret)
      console.log(`::add-mask::${escapeData(secret)}`);
  }
};
function setOutput(env, name, value) {
  const file = env.GITHUB_OUTPUT;
  if (!file)
    return;
  const delimiter = `tday_${randomBytes(8).toString("hex")}`;
  appendFileSync(file, `${name}<<${delimiter}
${value}
${delimiter}
`);
}
function readEvent(env) {
  const path = env.GITHUB_EVENT_PATH;
  if (!path)
    return {};
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return {};
  }
}

// src/comment.ts
var MARKER = "<!-- tday-demo-action -->";
var PAGE_SIZE = 100;
function commentBody(run, waiting) {
  const lines = [MARKER, "### Demo video"];
  const link = run.shareUrl ?? run.studioUrl;
  if (run.status === "succeeded") {
    lines.push(link ? `The demo of this pull request is ready: ${link}` : "The run finished. The run page says what came of it.");
  } else if (run.status === "failed" || run.status === "cancelled") {
    lines.push("No demo was made for this pull request. The run page says why.");
  } else {
    lines.push(`tday.com asked your coding agent to record a demo of this pull request on your Mac.${run.deviceOnline ? "" : " The Mac has not checked in lately: it starts once tday.com for Mac is open."}`);
    if (!waiting)
      lines.push("The video link appears in tday.com once it is uploaded.");
  }
  lines.push("", `<sub>Run page (for the tday.com account that owns the Mac): ${run.runUrl}</sub>`);
  return lines.join(`
`);
}
async function gh(fetchImpl, ctx, path, init) {
  const res = await fetchImpl(`${ctx.apiUrl.replace(/\/+$/, "")}${path}`, {
    method: init.method,
    headers: {
      authorization: `Bearer ${ctx.token}`,
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      "user-agent": "tday-demo-action",
      ...init.body ? { "content-type": "application/json" } : {}
    },
    ...init.body ? { body: JSON.stringify(init.body) } : {}
  });
  if (!res.ok)
    throw new Error(`GitHub answered ${res.status} to ${init.method} ${path}${res.status === 403 ? " (give the job pull-requests: write)" : ""}.`);
  return res.json();
}
async function upsertComment(fetchImpl, ctx, body, knownId) {
  const base = `/repos/${ctx.repo}/issues`;
  let id = knownId;
  for (let page = 1;!id; page++) {
    const comments = await gh(fetchImpl, ctx, `${base}/${ctx.issueNumber}/comments?per_page=${PAGE_SIZE}&page=${page}`, { method: "GET" });
    id = comments.find((c) => c.body?.includes(MARKER))?.id;
    if (comments.length < PAGE_SIZE)
      break;
  }
  if (id) {
    await gh(fetchImpl, ctx, `${base}/comments/${id}`, { method: "PATCH", body: { body } });
    return id;
  }
  const created = await gh(fetchImpl, ctx, `${base}/${ctx.issueNumber}/comments`, { method: "POST", body: { body } });
  return created.id;
}

// src/tday.ts
class TdayError extends Error {
  status;
  code;
  constructor(message, status, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
var USER_AGENT = "tday-demo-action";
async function call(fetchImpl, url, apiKey, init) {
  let res;
  try {
    res = await fetchImpl(url, {
      method: init.method,
      headers: {
        authorization: `Bearer ${apiKey}`,
        accept: "application/json",
        "user-agent": USER_AGENT,
        ...init.body ? { "content-type": "application/json" } : {}
      },
      ...init.body ? { body: JSON.stringify(init.body) } : {}
    });
  } catch (error) {
    throw new TdayError(`Could not reach tday.com: ${error instanceof Error ? error.message : String(error)}`, 0);
  }
  const json = await res.json().catch(() => null);
  if (!res.ok) {
    const why = json?.error ?? `tday.com answered ${res.status}.`;
    const hint = res.status === 401 ? " Check the api-key input: create a key in tday.com under Settings > Integrations > GitHub Action." : "";
    throw new TdayError(`${why}${hint}`, res.status, json?.code);
  }
  if (!json)
    throw new TdayError("tday.com sent an answer this action could not read.", res.status);
  return json;
}
function createClient(fetchImpl, baseUrl, apiKey) {
  const base = baseUrl.replace(/\/+$/, "");
  return {
    request: (body) => call(fetchImpl, `${base}/api/v1/demos/requests`, apiKey, { method: "POST", body }),
    get: async (id) => (await call(fetchImpl, `${base}/api/v1/demos/requests/${encodeURIComponent(id)}`, apiKey, { method: "GET" })).run
  };
}

// src/run.ts
var AGENTS = ["claude", "codex", "custom"];
var POLL_MS = 15000;
function writeOutputs(deps, run, existing) {
  deps.setOutput("run-id", run.id);
  deps.setOutput("run-url", run.runUrl);
  deps.setOutput("status", run.status);
  deps.setOutput("studio-url", run.studioUrl ?? "");
  deps.setOutput("share-url", run.shareUrl ?? "");
  deps.setOutput("video-url", run.shareUrl ?? run.studioUrl ?? "");
  if (existing !== undefined)
    deps.setOutput("existing", String(existing));
}
async function run(deps) {
  const { env, log } = deps;
  const failOnError = getBooleanInput(env, "fail-on-error", false);
  const apiKey = getInput(env, "api-key");
  log.mask(apiKey);
  if (!apiKey) {
    const why2 = "The api-key input is empty, so no demo was asked for. Pull requests from forks get no secrets on pull_request (see pull_request_target in the README); otherwise create a key in tday.com (Settings > Integrations > GitHub Action) and pass it from a secret.";
    if (failOnError)
      log.error(why2);
    else
      log.warning(why2);
    deps.setOutput("status", "error");
    return failOnError ? 1 : 0;
  }
  const pr = deps.event.pull_request;
  if (!pr?.number) {
    log.error("This action runs on pull_request events: on: pull_request: types: [closed].");
    return 1;
  }
  if (!pr.merged) {
    log.notice(`Pull request #${pr.number} was closed without merging: no demo.`);
    deps.setOutput("status", "skipped");
    return 0;
  }
  const agent = getInput(env, "agent").toLowerCase();
  if (agent && !AGENTS.includes(agent)) {
    log.error(`The agent input must be one of ${AGENTS.join(", ")}, not "${agent}".`);
    return 1;
  }
  const repo = pr.base?.repo?.full_name ?? deps.event.repository?.full_name ?? env.GITHUB_REPOSITORY ?? "";
  const sha = pr.merge_commit_sha || pr.head?.sha || "";
  const client = createClient(deps.fetch, getInput(env, "base-url") || "https://tday.com", apiKey);
  const wait = getBooleanInput(env, "wait", false);
  const comment = getBooleanInput(env, "comment", true);
  const token = getInput(env, "github-token");
  const ctx = { apiUrl: env.GITHUB_API_URL || "https://api.github.com", token, repo, issueNumber: pr.number };
  let commentId;
  const postComment = async (current2, waiting) => {
    if (!comment)
      return;
    if (!token)
      return log.warning("No github-token, so no pull request comment.");
    try {
      commentId = await upsertComment(deps.fetch, ctx, commentBody(current2, waiting), commentId);
    } catch (error) {
      log.warning(`Could not comment on the pull request: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  let current;
  try {
    const asked = await client.request({
      repo,
      pullRequest: pr.number,
      sha,
      title: pr.title ?? "",
      body: pr.body ?? null,
      ...agent ? { agent } : {},
      ...getInput(env, "device") ? { device: getInput(env, "device") } : {},
      ...getInput(env, "brand-id") ? { brandId: getInput(env, "brand-id") } : {}
    });
    current = asked.run;
    writeOutputs(deps, current, asked.existing);
    log.info(`${asked.existing ? "Already asked" : "Asked"}: ${current.statusText}. ${current.runUrl}`);
    if (!current.deviceOnline && !current.finished)
      log.warning("Your Mac has not checked in lately. The demo starts once tday.com for Mac is open (a request waits up to 30 minutes).");
  } catch (error) {
    const message = error instanceof TdayError ? error.message : `Unexpected error: ${String(error)}`;
    deps.setOutput("status", "error");
    if (failOnError)
      log.error(message);
    else
      log.warning(`No demo for this pull request: ${message}`);
    return failOnError ? 1 : 0;
  }
  await postComment(current, wait);
  if (!wait || current.finished)
    return current.status === "failed" && failOnError ? 1 : 0;
  const minutes = Math.min(Math.max(Number(getInput(env, "wait-minutes") || 45) || 45, 1), 340);
  const deadline = deps.now() + minutes * 60000;
  while (!current.finished && deps.now() < deadline) {
    await deps.sleep(POLL_MS);
    try {
      const next = await client.get(current.id);
      if (next.statusText !== current.statusText)
        log.info(next.statusText);
      current = next;
    } catch (error) {
      log.warning(`Could not read the demo's state: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  writeOutputs(deps, current);
  await postComment(current, true);
  if (!current.finished) {
    log.notice(`Stopped waiting after ${minutes} minutes. The demo goes on: ${current.runUrl}`);
    return 0;
  }
  if (current.status === "succeeded") {
    log.notice(`Demo ready: ${current.shareUrl ?? current.studioUrl ?? current.runUrl}`);
    return 0;
  }
  const why = `No demo was made: ${current.error ?? current.statusText}`;
  if (failOnError)
    log.error(why);
  else
    log.warning(why);
  return failOnError ? 1 : 0;
}

// src/index.ts
run({
  env: process.env,
  event: readEvent(process.env),
  fetch: globalThis.fetch,
  log: stdoutLogger,
  setOutput: (name, value) => setOutput(process.env, name, value),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: () => Date.now()
}).then((code) => {
  process.exitCode = code;
}, (error) => {
  stdoutLogger.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
