import { describe, expect, it } from "bun:test";
import { MARKER, upsertComment, type GitHubContext } from "./comment";

const CTX: GitHubContext = { apiUrl: "https://api.github.com", token: "t", repo: "acme/web", issueNumber: 7 };
const LIST = "https://api.github.com/repos/acme/web/issues/7/comments";

const filler = (from: number, count: number) => Array.from({ length: count }, (_, i) => ({ id: from + i, body: `chatter ${from + i}` }));

function fake(pages: Record<number, unknown[]>) {
  const calls: { method: string; url: string }[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const method = init.method ?? "GET";
    calls.push({ method, url });
    if (method === "GET") return Response.json(pages[Number(new URL(url).searchParams.get("page") ?? 1)] ?? []);
    return Response.json({ id: 999 });
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

describe("upsertComment pagination", () => {
  it("finds the marker comment on page 2 and edits it instead of posting", async () => {
    const h = fake({ 1: filler(1, 100), 2: [{ id: 500, body: `${MARKER}\nold` }] });
    expect(await upsertComment(h.fetchImpl, CTX, "new")).toBe(500);
    expect(h.calls.map((c) => c.method)).toEqual(["GET", "GET", "PATCH"]);
    expect(h.calls[1]?.url).toBe(`${LIST}?per_page=100&page=2`);
    expect(h.calls[2]?.url).toBe("https://api.github.com/repos/acme/web/issues/comments/500");
  });

  it("posts a new comment once a short page shows the marker is nowhere", async () => {
    const h = fake({ 1: filler(1, 100), 2: filler(101, 100), 3: filler(201, 3) });
    expect(await upsertComment(h.fetchImpl, CTX, "new")).toBe(999);
    expect(h.calls.map((c) => c.method)).toEqual(["GET", "GET", "GET", "POST"]);
  });

  it("stops at an empty page", async () => {
    const h = fake({ 1: filler(1, 100) });
    expect(await upsertComment(h.fetchImpl, CTX, "new")).toBe(999);
    expect(h.calls.map((c) => c.method)).toEqual(["GET", "GET", "POST"]);
  });

  it("stops at once when page 1 has the marker", async () => {
    const h = fake({ 1: [...filler(1, 99), { id: 42, body: MARKER }], 2: [{ id: 500, body: MARKER }] });
    expect(await upsertComment(h.fetchImpl, CTX, "new")).toBe(42);
    expect(h.calls.filter((c) => c.method === "GET")).toHaveLength(1);
  });
});
