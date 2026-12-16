// The pull request comment: one per pull request, found again by a hidden marker and edited as the demo
// moves on, so a re-run never adds a second one.

import type { Fetch } from "./tday";
import type { DemoRun } from "./tday";

export const MARKER = "<!-- tday-demo-action -->";
const PAGE_SIZE = 100;

/**
 * The comment's text for the run as it stands. Fixed sentences and tday.com's own links only: never the Mac's
 * name or the run's error (anyone who can read the pull request reads the comment; the run page says why).
 */
export function commentBody(run: DemoRun, waiting: boolean): string {
  const lines = [MARKER, "### Demo video"];
  const link = run.shareUrl ?? run.studioUrl;
  if (run.status === "succeeded") {
    lines.push(link ? `The demo of this pull request is ready: ${link}` : "The run finished. The run page says what came of it.");
  } else if (run.status === "failed" || run.status === "cancelled") {
    lines.push("No demo was made for this pull request. The run page says why.");
  } else {
    lines.push(`tday.com asked your coding agent to record a demo of this pull request on your Mac.${run.deviceOnline ? "" : " The Mac has not checked in lately: it starts once tday.com for Mac is open."}`);
    if (!waiting) lines.push("The video link appears in tday.com once it is uploaded.");
  }
  lines.push("", `<sub>Run page (for the tday.com account that owns the Mac): ${run.runUrl}</sub>`);
  return lines.join("\n");
}

export interface GitHubContext {
  apiUrl: string;
  token: string;
  repo: string;
  issueNumber: number;
}

async function gh(fetchImpl: Fetch, ctx: GitHubContext, path: string, init: { method: string; body?: unknown }) {
  const res = await fetchImpl(`${ctx.apiUrl.replace(/\/+$/, "")}${path}`, {
    method: init.method,
    headers: {
      authorization: `Bearer ${ctx.token}`,
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      "user-agent": "tday-demo-action",
      ...(init.body ? { "content-type": "application/json" } : {}),
    },
    ...(init.body ? { body: JSON.stringify(init.body) } : {}),
  });
  if (!res.ok) throw new Error(`GitHub answered ${res.status} to ${init.method} ${path}${res.status === 403 ? " (give the job pull-requests: write)" : ""}.`);
  return res.json() as Promise<unknown>;
}

/** Creates the comment, or edits the one this action left before. Answers the comment's id. */
export async function upsertComment(fetchImpl: Fetch, ctx: GitHubContext, body: string, knownId?: number): Promise<number> {
  const base = `/repos/${ctx.repo}/issues`;
  let id = knownId;
  for (let page = 1; !id; page++) {
    const comments = (await gh(fetchImpl, ctx, `${base}/${ctx.issueNumber}/comments?per_page=${PAGE_SIZE}&page=${page}`, { method: "GET" })) as { id: number; body?: string }[];
    id = comments.find((c) => c.body?.includes(MARKER))?.id;
    if (comments.length < PAGE_SIZE) break;
  }
  if (id) {
    await gh(fetchImpl, ctx, `${base}/comments/${id}`, { method: "PATCH", body: { body } });
    return id;
  }
  const created = (await gh(fetchImpl, ctx, `${base}/${ctx.issueNumber}/comments`, { method: "POST", body: { body } })) as { id: number };
  return created.id;
}
