import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  IssueListEntry,
  IssueListResult,
  IssueTrackerKind,
  IssueTrackerSummary,
} from "@t3tools/contracts/issue";
import { describe, expect, it } from "vite-plus/test";

import {
  applyIssueContinuations,
  continueIssuePage,
  groupIssues,
  holdIssuePages,
  issueCursorsForHost,
  issueFilterScopes,
  issueProjectChoiceKey,
  rereadIssuePage,
} from "./issueList.ts";

const environmentId = "env-1" as EnvironmentId;
const api = "api" as ProjectId;

function entry(overrides: Partial<IssueListEntry> & { key: string }): IssueListEntry {
  return {
    tracker: "github" as IssueTrackerKind,
    host: "github.com",
    scope: "acme/api",
    displayKey: `#${overrides.key}`,
    title: `Issue ${overrides.key}`,
    url: `https://github.com/acme/api/issues/${overrides.key}`,
    author: null,
    state: { category: "open", name: "open" },
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    closedAt: null,
    assignees: [],
    labels: [],
    commentCount: 0,
    projectId: api,
    projectTitle: "api",
    ...overrides,
  };
}

function answer(overrides: Partial<IssueListResult>): IssueListResult {
  return { viewers: {}, trackers: [], entries: [], errors: [], nextCursors: {}, ...overrides };
}

function hold(first: IssueListResult) {
  return holdIssuePages([[environmentId, first]], new Map()).get(environmentId)!;
}

describe("continueIssuePage", () => {
  const failure = { projectId: api, projectTitle: "api", message: "rate limited" };
  const firstPageFailure = { projectId: "web" as ProjectId, projectTitle: "web", message: "boom" };
  const cursors = { "github.com acme/api": "c1", "linear.app ENG": "l1" };

  it("drops a continuation's error once a retry of the same cursors works", () => {
    const first = hold(answer({ errors: [firstPageFailure], nextCursors: cursors }));
    const failed = continueIssuePage(
      first,
      answer({ errors: [failure], nextCursors: cursors }),
      cursors,
    );
    expect(failed.errors.map((error) => error.message)).toEqual(["boom", "rate limited"]);
    // The server keeps a failed scope's cursor, so only a retry may ask for that page again.
    expect(failed.moreFailed).toBe(true);
    const retried = continueIssuePage(failed, answer({ entries: [entry({ key: "2" })] }), cursors);
    // The first page's failure has no cursor, so no continuation retried it.
    expect(retried.errors.map((error) => error.message)).toEqual(["boom"]);
    expect(retried.moreFailed).toBe(false);
  });

  it("moves only the cursors asked for and keeps the other trackers' errors", () => {
    const first = hold(answer({ nextCursors: cursors }));
    const linear = issueCursorsForHost(cursors, "linear.app");
    expect(linear).toEqual({ "linear.app ENG": "l1" });
    const linearFailed = continueIssuePage(
      first,
      answer({ errors: [failure], nextCursors: linear }),
      linear,
    );
    const github = issueCursorsForHost(linearFailed.nextCursors, "github.com");
    const next = continueIssuePage(
      linearFailed,
      answer({ entries: [entry({ key: "2" })], nextCursors: { "github.com acme/api": "c2" } }),
      github,
    );
    expect(next.nextCursors).toEqual({ "github.com acme/api": "c2", "linear.app ENG": "l1" });
    expect(next.errors).toEqual([failure]);
    const done = continueIssuePage(
      next,
      answer({}),
      issueCursorsForHost(next.nextCursors, "github.com"),
    );
    expect(done.nextCursors).toEqual({ "linear.app ENG": "l1" });
  });
});

describe("holdIssuePages", () => {
  it("keeps the loaded pages when a refresh after a ticket action changes the first page", () => {
    const cursors = { "github.com acme/api": "page-2" };
    const first = answer({ entries: [entry({ key: "3" })], nextCursors: cursors });
    const continued = continueIssuePage(
      hold(first),
      answer({ entries: [entry({ key: "2" }), entry({ key: "1" })] }),
      cursors,
    );
    // Closing #1 moves it to the top of the first page the refresh reads.
    const refreshed = answer({
      entries: [entry({ key: "1", updatedAt: "2026-10-02T00:00:00.000Z" }), entry({ key: "3" })],
      nextCursors: cursors,
    });
    const held = holdIssuePages(
      [[environmentId, refreshed]],
      new Map([[environmentId, continued]]),
    ).get(environmentId)!;
    expect(held.entries.map((issue) => issue.key)).toContain("2");
  });

  it("keeps a continuation that answers after a refresh replaced its first page", () => {
    const cursors = { "github.com acme/api": "page-2" };
    const first = answer({ entries: [entry({ key: "3" })], nextCursors: cursors });
    const page = hold(first);
    const refreshed = answer({
      entries: [entry({ key: "4" }), entry({ key: "3" })],
      nextCursors: cursors,
    });
    const pages = holdIssuePages([[environmentId, refreshed]], new Map([[environmentId, page]]));
    const continued = applyIssueContinuations(pages, [[environmentId, refreshed]], "", [
      { environmentId, page, result: answer({ entries: [entry({ key: "2" })] }), cursors },
    ]);
    const held = holdIssuePages([[environmentId, refreshed]], continued).get(environmentId)!;
    expect(held.entries.map((issue) => issue.key)).toEqual(["3", "2"]);
    expect(held.rereading).toBe(refreshed);
  });

  it("starts over when the list's filters change", () => {
    const cursors = { "github.com acme/api": "page-2" };
    const first = holdIssuePages(
      [[environmentId, answer({ entries: [entry({ key: "3" })], nextCursors: cursors })]],
      new Map(),
      "open",
    ).get(environmentId)!;
    const continued = continueIssuePage(first, answer({ entries: [entry({ key: "2" })] }), cursors);
    const closed = answer({ entries: [entry({ key: "1" })], nextCursors: cursors });
    const held = holdIssuePages(
      [[environmentId, closed]],
      new Map([[environmentId, continued]]),
      "closed",
    ).get(environmentId)!;
    expect(held.entries.map((issue) => issue.key)).toEqual(["1"]);
    expect(held.nextCursors).toEqual(cursors);
  });

  it("keeps a machine's loaded pages when another machine joins the list", () => {
    const cursors = { "github.com acme/api": "page-2" };
    const first = answer({ entries: [entry({ key: "3" })], nextCursors: cursors });
    const keys = new Map([[environmentId, "open"]]);
    const page = holdIssuePages([[environmentId, first]], new Map(), keys).get(environmentId)!;
    const continued = continueIssuePage(page, answer({ entries: [entry({ key: "2" })] }), cursors);
    const peer = "env-2" as EnvironmentId;
    const held = holdIssuePages(
      [
        [environmentId, first],
        [peer, answer({})],
      ],
      new Map([[environmentId, continued]]),
      new Map([...keys, [peer, "open"]]),
    ).get(environmentId)!;
    expect(held.entries.map((issue) => issue.key)).toEqual(["3", "2"]);
  });

  it("reads the loaded pages again, dropping a continuation ticket closed out of an open list", async () => {
    const cursors = { "github.com acme/api": "page-2" };
    const firstPage = [entry({ key: "4" }), entry({ key: "3" })];
    const continued = continueIssuePage(
      hold(answer({ entries: firstPage, nextCursors: cursors })),
      answer({ entries: [entry({ key: "2" }), entry({ key: "1" })] }),
      cursors,
    );
    // Closing #2 leaves the open first page as it was.
    const refreshed = answer({ entries: firstPage, nextCursors: cursors });
    const held = holdIssuePages(
      [[environmentId, refreshed]],
      new Map([[environmentId, continued]]),
    ).get(environmentId)!;
    expect(held.rereading).toBe(refreshed);
    const asked: unknown[] = [];
    const reread = await rereadIssuePage({ ...held, rereading: refreshed }, async (next) => {
      asked.push(next);
      return answer({ entries: [entry({ key: "1" })] });
    });
    expect(asked).toEqual([cursors]);
    expect(reread.entries.map((issue) => issue.key)).toEqual(["4", "3", "1"]);
    expect(reread.nextCursors).toEqual({});
    expect(
      holdIssuePages([[environmentId, refreshed]], new Map([[environmentId, reread]])).get(
        environmentId,
      ),
    ).toBe(reread);
  });
});

describe("issueFilterScopes", () => {
  const tracker = (overrides: Partial<IssueTrackerSummary>): IssueTrackerSummary =>
    ({
      tracker: "linear",
      host: "linear.app",
      projectCount: 1,
      capabilities: { labels: true, assignees: true },
      configured: true,
      detail: null,
      ...overrides,
    }) as IssueTrackerSummary;
  const linearRow = entry({
    key: "ENG-1",
    tracker: "linear" as IssueTrackerKind,
    host: "linear.app",
    scope: "ENG",
  });

  it("infers both peers' filter scopes when their retained rows share a URL", () => {
    const peer = "env-2" as EnvironmentId;
    const older = answer({ trackers: [tracker({})], entries: [linearRow] });
    const newer = { ...linearRow, updatedAt: "2026-12-28T00:00:00.000Z" };
    const held = holdIssuePages(
      [
        [environmentId, older, true],
        [peer, { ...older, entries: [newer] }, true],
      ],
      new Map(),
    );
    expect(groupIssues(held, "", [])[0]!.rows).toMatchObject([{ environmentId: peer }]);
    expect(issueFilterScopes(held, []).map((scope) => scope.environmentId)).toEqual([
      environmentId,
      peer,
    ]);
  });

  it("offers a bound standalone tracker's scope, named by the rows it listed", () => {
    const held = new Map([
      [
        environmentId,
        hold(
          answer({
            trackers: [tracker({})],
            entries: [linearRow, { ...linearRow, key: "ENG-2" }],
          }),
        ),
      ],
    ]);
    expect(issueFilterScopes(held, [])).toEqual([
      {
        environmentId,
        input: { projectId: api, tracker: "linear", host: "linear.app", scope: "ENG" },
      },
    ]);
  });
});

describe("groupIssues", () => {
  const github = {
    tracker: "github",
    host: "github.com",
    projectCount: 1,
    capabilities: { labels: true, assignees: true },
    configured: true,
    detail: null,
  } as IssueTrackerSummary;

  it("lists an issue once when two environments hold the same repository", () => {
    const page = answer({
      trackers: [github],
      entries: [entry({ key: "1" }), entry({ key: "2" })],
    });
    const held = holdIssuePages(
      [
        [environmentId, page],
        [
          "env-2" as EnvironmentId,
          answer({
            ...page,
            entries: page.entries.map((row) => ({ ...row, projectId: "other" as ProjectId })),
          }),
        ],
      ],
      new Map(),
    );
    const [group] = groupIssues(held, "", []);
    expect(group!.rows.map((row) => row.displayKey)).toEqual(["#1", "#2"]);
  });

  it("keeps the latest copy of a retained issue until a live answer replaces it", () => {
    const peer = "env-2" as EnvironmentId;
    const old = entry({ key: "42", title: "Old", updatedAt: "2026-12-10T00:00:00.000Z" });
    const newer = { ...old, title: "New", updatedAt: "2026-12-28T00:00:00.000Z" };
    const first = answer({ trackers: [github], entries: [old] });
    const nextCursors = { "github.com acme/api": "next" };
    const second = { ...first, entries: [newer], nextCursors };
    const answers = (offline: boolean, failed: boolean) =>
      [
        [environmentId, first, offline],
        [peer, second, failed],
      ] as const;
    const live = holdIssuePages(answers(true, false), new Map());
    const retained = holdIssuePages(answers(true, true), live);
    const restored = holdIssuePages(answers(false, true), retained);
    for (const pages of [live, retained]) {
      expect(groupIssues(pages, "", [])[0]!.rows).toMatchObject([
        { title: "New", environmentId: peer },
      ]);
      expect(pages.get(peer)!.nextCursors).toEqual(nextCursors);
    }
    expect(groupIssues(restored, "", [])[0]!.rows).toMatchObject([{ title: "Old", environmentId }]);
  });

  it("uses saved and failed lists only for scopes no other environment answered", () => {
    const own = { scope: "acme/own", url: "https://github.com/acme/own/issues/5" };
    const saved = {
      ...answer({
        trackers: [github],
        entries: [
          entry({ key: "1", title: "Old title" }),
          entry({ key: "2", title: "Closed since" }),
          entry({ key: "5", ...own }),
        ],
      }),
      saved: true,
    };
    const { projectId, tracker, host, scope } = entry({ key: "1" });
    const fresh = answer({
      trackers: [github],
      entries: [entry({ key: "1" })],
      scopes: [{ projectId, tracker, host, scope }],
    });
    const peer = "env-2" as EnvironmentId;
    const answers = [
      [environmentId, saved],
      [peer, fresh],
    ] as const;
    const held = holdIssuePages(answers, new Map());
    const [group] = groupIssues(held, "", []);
    expect(group!.rows.map((row) => row.title)).toEqual(["Issue 5", "Issue 1"]);
    expect(issueFilterScopes(held, []).map((offered) => offered.input.scope)).toEqual([scope]);

    const previous = answer({ trackers: [github], entries: saved.entries });
    const afterFailure = (other: IssueListResult) => {
      const pages = holdIssuePages(
        [
          [environmentId, previous, true],
          [peer, other],
        ],
        new Map(),
      );
      return groupIssues(pages, "", [])[0]!.rows.map((row) => row.title);
    };
    expect(afterFailure(fresh)).toEqual(["Issue 5", "Issue 1"]);
    const empty = { ...fresh, entries: [] };
    expect(afterFailure(empty)).toEqual(["Issue 5"]);
    let pages = held;
    for (const refreshFailed of [false, true]) {
      pages = holdIssuePages(
        [
          [environmentId, saved],
          [peer, empty, refreshFailed],
        ],
        pages,
      );
      expect(groupIssues(pages, "", [])[0]!.rows.map((row) => row.title)).toEqual(["Issue 5"]);
    }
    const error = { projectId, projectTitle: "api", message: "offline" };
    expect(afterFailure({ ...empty, errors: [error] })).toEqual([
      "Old title",
      "Closed since",
      "Issue 5",
    ]);

    const cursors = { "github.com acme/api": "api", "github.com acme/own": "own" };
    const fork = holdIssuePages(
      [
        [environmentId, { ...previous, nextCursors: cursors }, true],
        [
          peer,
          {
            ...empty,
            scopes: [...fresh.scopes!, { projectId, tracker, host, scope: own.scope }],
            errors: [{ ...error, scope: own.scope }],
          },
        ],
      ],
      new Map(),
    );
    expect(groupIssues(fork, "", [])[0]!.rows.map((row) => row.title)).toEqual(["Issue 5"]);
    expect(fork.get(environmentId)!.nextCursors).toEqual({ "github.com acme/own": "own" });
  });

  it("ignores a hidden project when deciding which rows and cursors to keep", () => {
    const peer = "env-2" as EnvironmentId;
    const row = entry({ key: "1" });
    const nextCursors = { "github.com acme/api": "next" };
    const page = answer({ trackers: [github], entries: [row], scopes: [row] });
    const held = holdIssuePages(
      [
        [environmentId, { ...page, nextCursors }, true],
        [peer, page],
      ],
      new Map(),
      "",
      new Set([issueProjectChoiceKey(peer, api)]),
    );
    expect(held.get(environmentId)).toMatchObject({ entries: [row], nextCursors });
  });

  it("only replaces an assigned list and its cursor for the same viewer", () => {
    const row = entry({ key: "1" });
    const nextCursors = { "github.com acme/api": "next" };
    const assigned = (login: string) =>
      answer({ trackers: [github], scopes: [row], viewers: { "github.com": login } });
    const previous = { ...assigned("alice"), entries: [row], nextCursors };
    const held = (login: string) =>
      holdIssuePages(
        [
          [environmentId, previous, true],
          ["env-2" as EnvironmentId, assigned(login)],
        ],
        new Map(),
      ).get(environmentId)!;
    expect(held("bob")).toMatchObject({ entries: [row], nextCursors });
    expect(held("alice")).toMatchObject({ entries: [], nextCursors: {} });
  });

  it("keeps a failed workspace's Linear team when another workspace uses the same key", () => {
    const linear = { ...github, tracker: "linear" as IssueTrackerKind, host: "linear.app" };
    const team = { tracker: linear.tracker, host: linear.host, scope: "ENG", projectId: api };
    const row = entry({ ...team, key: "ENG-1", url: "https://linear.app/acme/issue/ENG-1" });
    const empty = answer({ trackers: [linear], scopes: [team] });
    const held = holdIssuePages(
      [
        [environmentId, { ...empty, entries: [row] }, true],
        ["env-2" as EnvironmentId, empty],
      ],
      new Map(),
    );
    expect(groupIssues(held, "", [])[0]!.rows.map((issue) => issue.url)).toEqual([row.url]);

    const saved = { ...empty, entries: [row], saved: true };
    const updated = { ...row, title: "Updated title" };
    const sameIssue = holdIssuePages(
      [
        [environmentId, saved],
        ["env-2" as EnvironmentId, { ...empty, entries: [updated] }],
      ],
      new Map(),
    );
    expect(groupIssues(sameIssue, "", [])[0]!.rows.map((issue) => issue.title)).toEqual([
      updated.title,
    ]);
  });
});
