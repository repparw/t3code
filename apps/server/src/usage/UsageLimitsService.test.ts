import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpUsageLimitsResult } from "@t3tools/contracts/orchestratorMcp";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { UsageLimitSourceSnapshot } from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as UsageLimitSources from "./UsageLimitSources.ts";
import * as UsageLimitsService from "./UsageLimitsService.ts";

const environmentId = EnvironmentId.make("env:usage-limits-test");
const decodeResult = Schema.decodeUnknownEffect(OrchestratorMcpUsageLimitsResult);

const makeProvider = (
  overrides: Partial<ServerProvider> & Pick<ServerProvider, "instanceId" | "driver">,
): ServerProvider => ({
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-10-01T10:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
  ...overrides,
});

const layerUsageLimits = (input: {
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly sources?: ReadonlyArray<UsageLimitSourceSnapshot>;
  readonly onRefresh: () => void;
}) => {
  const layerEnvironment = Layer.succeed(
    ServerEnvironment.ServerEnvironment,
    ServerEnvironment.ServerEnvironment.of({
      getEnvironmentId: Effect.succeed(environmentId),
      getDescriptor: Effect.succeed({
        environmentId,
        label: "Test Host",
        platform: { os: "linux", arch: "x64" },
        serverVersion: "0.0.0",
        capabilities: { repositoryIdentity: false },
      }),
    }),
  );
  const recordRefresh = <A>(effect: Effect.Effect<A>) =>
    Effect.sync(input.onRefresh).pipe(Effect.andThen(effect));
  const layerProviders = Layer.effect(
    ProviderRegistry.ProviderRegistry,
    Effect.map(ProviderRegistry.ProviderRegistry, (base) =>
      ProviderRegistry.ProviderRegistry.of({
        ...base,
        refresh: (provider) => recordRefresh(base.refresh(provider)),
        refreshInstance: (instanceId) => recordRefresh(base.refreshInstance(instanceId)),
        refreshUsageLimits: (instanceId, options) =>
          recordRefresh(base.refreshUsageLimits(instanceId, options)),
      }),
    ),
  ).pipe(Layer.provide(ProviderRegistryMock.layer(input.providers)));
  const layerSources =
    input.sources === undefined
      ? Layer.empty
      : Layer.succeed(
          UsageLimitSources.UsageLimitSources,
          UsageLimitSources.UsageLimitSources.of({
            current: Effect.succeed(input.sources),
            streamChanges: Stream.empty,
            refresh: Effect.sync(input.onRefresh),
            consumeResetCredit: () => Effect.succeed({ outcome: "noCredit" }),
          }),
        );
  return UsageLimitsService.layer.pipe(
    Layer.provide(Layer.mergeAll(layerEnvironment, layerProviders, layerSources)),
  );
};

describe("UsageLimitsService", () => {
  it.effect(
    "reads cached limits without refreshing, deduplicates native and hub accounts, preserves resets and freshness, and omits private fields",
    () => {
      let refreshCalls = 0;
      return Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-10-01T10:05:00.000Z"));
        const service = yield* UsageLimitsService.UsageLimitsService;
        const result = yield* service.readCached();
        const decoded = yield* decodeResult(result);

        expect(refreshCalls).toBe(0);
        expect(decoded.readAt).toBe("2026-10-01T10:05:00.000Z");
        expect(decoded.cached).toBe(true);

        // Two native Codex instances + one duplicate CLI Proxy hub account merge into one account
        // using the freshest checkedAt reading (10:03:00Z -> 120s old), while keeping the two
        // separate Claude hub-only accounts (with safe MCP-only IDs) and omitting disabled and
        // signed-out instances.
        expect(decoded.accounts).toHaveLength(3);

        const codex = decoded.accounts.find((account) => account.driver === "codex");
        expect(codex).toEqual({
          id: `${environmentId}:codex-main`,
          driver: "codex",
          displayName: "Codex Work",
          plan: "ChatGPT Pro 100 Subscription",
          sourceLabel: null,
          limits: {
            checkedAt: "2026-10-01T10:03:00.000Z",
            ageSeconds: 120,
            windows: [
              {
                id: "primary",
                kind: "session",
                label: "Session",
                usedPercent: 72,
                remainingPercent: 28,
                // Past reset stays preserved verbatim; no replenishment inference.
                resetsAt: "2026-10-01T10:04:00.000Z",
              },
              {
                id: "secondary",
                kind: "weekly",
                label: "Weekly",
                usedPercent: 100,
                remainingPercent: 0,
                resetsAt: "2026-10-07T00:00:00.000Z",
              },
            ],
            resetCredits: {
              availableCount: 3,
              nextExpiresAt: "2026-10-15T00:00:00.000Z",
            },
          },
        });

        const hubClaudes = decoded.accounts.filter((account) => account.driver === "claudeAgent");
        expect(hubClaudes).toEqual([
          {
            id: `${environmentId}:hub:claudeAgent:1`,
            driver: "claudeAgent",
            displayName: null,
            plan: "Max",
            sourceLabel: "Team Hub",
            limits: {
              checkedAt: "2026-10-01T10:06:00.000Z",
              // Clock skew (checkedAt > readAt) clamps to 0 rather than reporting negative age.
              ageSeconds: 0,
              zeroSpendCap: true,
              windows: [
                {
                  id: "five_hour",
                  kind: "session",
                  label: "Session",
                  usedPercent: 35,
                  remainingPercent: 65,
                  resetsAt: "2026-10-01T14:00:00.000Z",
                },
              ],
            },
          },
          {
            id: `${environmentId}:hub:claudeAgent:2`,
            driver: "claudeAgent",
            displayName: null,
            sourceLabel: "Team Hub",
            limits: {
              checkedAt: "2026-10-01T10:04:00.000Z",
              ageSeconds: 60,
              windows: [
                {
                  id: "five_hour",
                  kind: "session",
                  label: "Session",
                  usedPercent: 10,
                  remainingPercent: 90,
                },
              ],
            },
          },
        ]);

        expect(decoded.quotaSources).toEqual([
          {
            id: "http-budget",
            label: "Org Budget",
            checkedAt: "2026-10-01T10:00:00.000Z",
            ageSeconds: 300,
            accounts: [
              {
                id: "shared-pool",
                label: "Shared Pool",
                windows: [
                  {
                    id: "monthly",
                    kind: "monthly",
                    label: "Monthly",
                    usedPercent: 40,
                    remainingPercent: 60,
                    resetsAt: "2026-11-01T00:00:00.000Z",
                  },
                ],
              },
            ],
          },
        ]);

        expect(decoded.notices).toContain("Team Hub (codex): Could not read limits.");

        const serialized = JSON.stringify(decoded);
        expect(serialized).not.toContain("alice@example.test");
        expect(serialized).not.toContain("claude-same@example.com");
        expect(serialized).not.toContain("same@example.com");
        expect(serialized).not.toContain("anon-hub@example.test");
        expect(serialized).not.toContain("broken@example.test");
        expect(serialized).not.toContain("hub.private.example");
        expect(serialized).not.toContain("ws-private");
        expect(serialized).not.toContain(".json");
        expect(serialized).not.toContain("secret-fingerprint");
        expect(serialized).not.toContain("secret-credit-id");
        expect(serialized).not.toContain("redeem");
        expect(serialized).not.toContain("signed-out-window");
        expect(serialized).not.toContain("disabled-window");
      }).pipe(
        Effect.provide(
          layerUsageLimits({
            onRefresh: () => {
              refreshCalls += 1;
            },
            providers: [
              makeProvider({
                instanceId: ProviderInstanceId.make("codex-main"),
                driver: ProviderDriverKind.make("codex"),
                displayName: "Codex Work",
                auth: {
                  status: "authenticated",
                  email: "alice@example.test",
                  label: "ChatGPT Pro 100 Subscription",
                },
                usageLimits: {
                  checkedAt: "2026-10-01T10:01:00.000Z",
                  credentialFingerprint: "secret-fingerprint",
                  windows: [
                    {
                      id: "primary",
                      kind: "session",
                      label: "Session",
                      usedPercent: 50,
                      resetsAt: "2026-10-01T10:04:00.000Z",
                    },
                  ],
                  resetCredits: {
                    availableCount: 1,
                    nextCreditId: "secret-credit-id",
                  },
                },
              }),
              // Duplicate native instance for the same account with older reading.
              makeProvider({
                instanceId: ProviderInstanceId.make("codex-alt"),
                driver: ProviderDriverKind.make("codex"),
                displayName: "Codex",
                auth: {
                  status: "authenticated",
                  email: "ALICE@EXAMPLE.TEST",
                },
                usageLimits: {
                  checkedAt: "2026-10-01T10:00:00.000Z",
                  windows: [
                    {
                      id: "primary",
                      kind: "session",
                      label: "Session",
                      usedPercent: 20,
                    },
                  ],
                },
              }),
              // Signed-out instance with retained cached windows must never expose quota.
              makeProvider({
                instanceId: ProviderInstanceId.make("claude-signed-out"),
                driver: ProviderDriverKind.make("claudeAgent"),
                auth: { status: "unauthenticated" },
                usageLimits: {
                  checkedAt: "2026-10-01T10:02:00.000Z",
                  windows: [
                    {
                      id: "signed-out-window",
                      kind: "session",
                      label: "Session",
                      usedPercent: 10,
                    },
                  ],
                },
              }),
              // Disabled instance with cached windows must be omitted.
              makeProvider({
                instanceId: ProviderInstanceId.make("claude-disabled"),
                driver: ProviderDriverKind.make("claudeAgent"),
                enabled: false,
                usageLimits: {
                  checkedAt: "2026-10-01T10:02:00.000Z",
                  windows: [
                    {
                      id: "disabled-window",
                      kind: "session",
                      label: "Session",
                      usedPercent: 10,
                    },
                  ],
                },
              }),
            ],
            sources: [
              {
                id: UsageLimitSourceId.make("hub-main"),
                kind: "cliproxy",
                label: "Team Hub",
                endpoint: "https://hub.private.example/v1",
                checkedAt: "2026-10-01T10:03:00.000Z",
                accounts: [
                  // Fresher reading for the same Codex account deduplicates with native instance.
                  {
                    id: "codex-hub.json",
                    driver: ProviderDriverKind.make("codex"),
                    email: "alice@example.test",
                    usageLimits: {
                      checkedAt: "2026-10-01T10:03:00.000Z",
                      windows: [
                        {
                          id: "primary",
                          kind: "session",
                          label: "Session",
                          usedPercent: 72,
                          resetsAt: "2026-10-01T10:04:00.000Z",
                        },
                        {
                          id: "secondary",
                          kind: "weekly",
                          label: "Weekly",
                          usedPercent: 100,
                          resetsAt: "2026-10-07T00:00:00.000Z",
                        },
                      ],
                      resetCredits: {
                        availableCount: 3,
                        nextExpiresAt: "2026-10-15T00:00:00.000Z",
                        nextCreditId: "secret-credit-id-2",
                      },
                    },
                  },
                  // Hub-only account whose auth filename contains an email + workspaceId.
                  {
                    id: "claude-same@example.com.json",
                    driver: ProviderDriverKind.make("claudeAgent"),
                    email: "same@example.com",
                    workspaceId: "ws-private",
                    plan: "Max",
                    usageLimits: {
                      checkedAt: "2026-10-01T10:06:00.000Z",
                      zeroSpendCap: true,
                      windows: [
                        {
                          id: "five_hour",
                          kind: "session",
                          label: "Session",
                          usedPercent: 35,
                          resetsAt: "2026-10-01T14:00:00.000Z",
                        },
                      ],
                    },
                  },
                  // Email-less hub-only account whose filename holds an email on a remote endpoint.
                  {
                    id: "anon-hub@example.test.json",
                    driver: ProviderDriverKind.make("claudeAgent"),
                    usageLimits: {
                      checkedAt: "2026-10-01T10:04:00.000Z",
                      windows: [
                        {
                          id: "five_hour",
                          kind: "session",
                          label: "Session",
                          usedPercent: 10,
                        },
                      ],
                    },
                  },
                  // Failed hub account whose auth filename is an email: notice omits filename/email.
                  {
                    id: "broken@example.test.json",
                    driver: ProviderDriverKind.make("codex"),
                    email: "broken@example.test",
                    usageLimits: {
                      checkedAt: "2026-10-01T10:03:00.000Z",
                      windows: [],
                      unavailable: { reason: "probeFailed" },
                    },
                  },
                ],
              },
              {
                id: UsageLimitSourceId.make("http-budget"),
                kind: "http",
                label: "Org Budget",
                checkedAt: "2026-10-01T10:00:00.000Z",
                accounts: [],
                quotaAccounts: [
                  {
                    id: "shared-pool",
                    label: "Shared Pool",
                    windows: [
                      {
                        id: "monthly",
                        kind: "monthly",
                        label: "Monthly",
                        usedPercent: 40,
                        resetsAt: "2026-11-01T00:00:00.000Z",
                      },
                    ],
                  },
                ],
              },
            ],
          }),
        ),
      );
    },
  );
});
