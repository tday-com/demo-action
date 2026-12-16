import { beforeEach, describe, expect, it } from "bun:test";
import { MARKER } from "./comment";
import type { Logger } from "./core";
import { run, type Deps } from "./run";
import type { DemoRun } from "./tday";

const RUN: DemoRun = {
  id: "run1", status: "queued", statusText: "Waiting for Studio Mac to pick it up", finished: false, error: null, repo: "acme/web", pullRequest: 7,
  sha: "abc1234", device: "Studio Mac", deviceOnline: true, agent: "Claude Code", runUrl: "https://tday.com/desktop/runs/run1", studioUrl: null, shareUrl: null, videoStatus: null,
};

const EVENT = {
  pull_request: { number: 7, merged: true, merge_commit_sha: "abc1234", title: "Bulk approve", body: "Adds it.", base: { repo: { full_name: "acme/web" } } },
  repository: { full_name: "acme/web" },
};

type Call = { url: string; method: string; body?: unknown; headers: Record<string, string> };

function harness(opts: { env?: Record<string, string>; event?: Record<string, unknown>; answers?: ((call: Call) => Response | undefined)[] } = {}) {
  const calls: Call[] = [];
  const outputs: Record<string, string> = {};
  const logs: string[] = [];
  let clock = 0;
  const answers = [...(opts.answers ?? [])];
  const log: Logger = {
    info: (m) => logs.push(`info ${m}`),
    notice: (m) => logs.push(`notice ${m}`),
    warning: (m) => logs.push(`warning ${m}`),
    error: (m) => logs.push(`error ${m}`),
    mask: (m) => logs.push(`mask ${m}`),
  };
  const deps: Deps = {
    env: { "INPUT_API-KEY": "mk_live_secret", "INPUT_GITHUB-TOKEN": "ghs_x", "INPUT_BASE-URL": "https://tday.com", GITHUB_API_URL: "https://api.github.com", ...opts.env },
    event: opts.event ?? EVENT,
    fetch: (async (url: string, init: RequestInit) => {
      const call: Call = { url, method: init.method ?? "GET", body: init.body ? JSON.parse(String(init.body)) : undefined, headers: init.headers as Record<string, string> };
      calls.push(call);
      const next = answers.shift();
      return next?.(call) ?? Response.json({});
    }) as typeof fetch,
    log,
    setOutput: (name, value) => {
      outputs[name] = value;
    },
    sleep: async (ms) => {
      clock += ms;
    },
    now: () => clock,
  };
  return { deps, calls, outputs, logs };
}

const json = (body: unknown, status = 200) => () => Response.json(body, { status });

describe("run", () => {
  let h: ReturnType<typeof harness>;
  beforeEach(() => {
    h = harness();
  });

  it("asks tday.com for the merged pull request's demo and comments the run's link", async () => {
    h = harness({ answers: [json({ run: RUN, existing: false }, 201), json([]), json({ id: 99 }, 201)] });
    expect(await run(h.deps)).toBe(0);
    const [ask, list, post] = h.calls;
    expect(ask.url).toBe("https://tday.com/api/v1/demos/requests");
    expect(ask.headers.authorization).toBe("Bearer mk_live_secret");
    expect(ask.body).toEqual({ repo: "acme/web", pullRequest: 7, sha: "abc1234", title: "Bulk approve", body: "Adds it." });
    expect(list.url).toBe("https://api.github.com/repos/acme/web/issues/7/comments?per_page=100&page=1");
    expect(post.method).toBe("POST");
    expect((post.body as { body: string }).body).toContain(MARKER);
    expect((post.body as { body: string }).body).toContain("https://tday.com/desktop/runs/run1");
    expect(h.outputs).toMatchObject({ "run-id": "run1", status: "queued", existing: "false" });
    expect(h.logs).toContain("mask mk_live_secret");
  });

  it("edits its earlier comment instead of adding a second one", async () => {
    h = harness({ answers: [json({ run: RUN, existing: true }), json([{ id: 5, body: `${MARKER}\nold` }]), json({ id: 5 })] });
    await run(h.deps);
    expect(h.calls[2]).toMatchObject({ method: "PATCH", url: "https://api.github.com/repos/acme/web/issues/comments/5" });
    expect(h.outputs.existing).toBe("true");
  });

  it("passes the agent, Mac and brand inputs, and nothing that agrees to anything for the developer", async () => {
    h = harness({ env: { INPUT_AGENT: "Codex", INPUT_DEVICE: "Studio Mac", "INPUT_BRAND-ID": "brand1", "INPUT_THROWAWAY-DATA": "true", INPUT_COMMENT: "false" }, answers: [json({ run: RUN, existing: false }, 201)] });
    await run(h.deps);
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0].body).toMatchObject({ agent: "codex", device: "Studio Mac", brandId: "brand1" });
    expect(h.calls[0].body).not.toHaveProperty("approveDemoData");
  });

  it("keeps the Mac's name and the run's error out of the comment", async () => {
    const failed = { ...RUN, status: "failed", finished: true, error: "Stopped on Jane's MacBook: secret path /Users/jane", statusText: "Stopped on Jane's MacBook" };
    h = harness({ answers: [json({ run: failed, existing: true }), json([]), json({ id: 1 }, 201)] });
    await run(h.deps);
    const body = (h.calls[2].body as { body: string }).body;
    expect(body).toContain("No demo was made for this pull request. The run page says why.");
    expect(body).not.toContain("Jane");
    expect(body).not.toContain("Studio Mac");
  });

  it("warns, not fails, on an empty key (a fork's pull request gets no secrets), unless fail-on-error", async () => {
    h = harness({ env: { "INPUT_API-KEY": "" } });
    expect(await run(h.deps)).toBe(0);
    expect(h.logs.some((l) => l.startsWith("warning The api-key input is empty") && l.includes("pull_request_target"))).toBe(true);
    expect(h.calls).toHaveLength(0);
    expect(await run(harness({ env: { "INPUT_API-KEY": "", "INPUT_FAIL-ON-ERROR": "true" } }).deps)).toBe(1);
  });

  it("skips a pull request closed without merging", async () => {
    h = harness({ event: { pull_request: { ...EVENT.pull_request, merged: false } } });
    expect(await run(h.deps)).toBe(0);
    expect(h.calls).toHaveLength(0);
    expect(h.outputs.status).toBe("skipped");
  });

  it("only warns when tday.com cannot queue it, unless fail-on-error", async () => {
    const refusal = json({ error: "Add your copy of acme/web in tday.com for Mac first.", code: "repo_not_on_mac" }, 409);
    h = harness({ answers: [refusal] });
    expect(await run(h.deps)).toBe(0);
    expect(h.logs.some((l) => l.startsWith("warning No demo for this pull request: Add your copy"))).toBe(true);
    h = harness({ env: { "INPUT_FAIL-ON-ERROR": "true" }, answers: [refusal] });
    expect(await run(h.deps)).toBe(1);
    expect(h.outputs.status).toBe("error");
  });

  it("explains a refused key", async () => {
    h = harness({ answers: [json({ error: "Unauthorized" }, 401)] });
    await run(h.deps);
    expect(h.logs.some((l) => l.includes("Settings > Integrations > GitHub Action"))).toBe(true);
  });

  it("waits for the video and puts its link in the comment", async () => {
    const done = { ...RUN, status: "succeeded", statusText: "Ready in Studio", finished: true, studioUrl: "https://tday.com/studio/vp1", shareUrl: "https://tday.com/8kz2q9xw" };
    h = harness({
      env: { INPUT_WAIT: "true" },
      answers: [json({ run: RUN, existing: false }, 201), json([]), json({ id: 9 }, 201), json({ run: { ...RUN, status: "running", statusText: "Recording the demo" } }), json({ run: done }), json({ id: 9 })],
    });
    expect(await run(h.deps)).toBe(0);
    expect(h.calls[3].url).toBe("https://tday.com/api/v1/demos/requests/run1");
    expect(h.calls[5]).toMatchObject({ method: "PATCH", url: "https://api.github.com/repos/acme/web/issues/comments/9" });
    expect((h.calls[5].body as { body: string }).body).toContain("ready: https://tday.com/8kz2q9xw");
    expect(h.outputs).toMatchObject({ status: "succeeded", "video-url": "https://tday.com/8kz2q9xw" });
  });

  it("stops waiting at wait-minutes and leaves the demo going", async () => {
    h = harness({ env: { INPUT_WAIT: "true", INPUT_COMMENT: "false", "INPUT_WAIT-MINUTES": "1" }, answers: [json({ run: RUN, existing: false }, 201), json({ run: RUN }), json({ run: RUN }), json({ run: RUN }), json({ run: RUN })] });
    expect(await run(h.deps)).toBe(0);
    expect(h.calls.length).toBe(5);
    expect(h.logs.some((l) => l.startsWith("notice Stopped waiting after 1 minutes"))).toBe(true);
  });

  it("refuses a wrong event and an unknown agent", async () => {
    expect(await run(harness({ event: { push: {} } }).deps)).toBe(1);
    expect(await run(harness({ env: { INPUT_AGENT: "gpt" } }).deps)).toBe(1);
  });
});
