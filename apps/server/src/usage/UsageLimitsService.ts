import type { OrchestratorMcpUsageLimitsResult } from "@t3tools/contracts/orchestratorMcp";
import { buildCachedUsageLimitsReport } from "@t3tools/shared/usageLimits";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as UsageLimitSources from "./UsageLimitSources.ts";

export class UsageLimitsService extends Context.Service<
  UsageLimitsService,
  {
    readonly readCached: () => Effect.Effect<OrchestratorMcpUsageLimitsResult>;
  }
>()("t3/usage/UsageLimitsService") {}

const make = Effect.gen(function* () {
  const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  // Optional so test harnesses that do not construct hub pollers still build cleanly.
  const usageLimitSources = yield* Effect.serviceOption(UsageLimitSources.UsageLimitSources);

  const readCached = Effect.fn("UsageLimitsService.readCached")(function* () {
    const [descriptor, providers, sources, now] = yield* Effect.all(
      [
        serverEnvironment.getDescriptor,
        providerRegistry.getProviders,
        Option.isSome(usageLimitSources) ? usageLimitSources.value.current : Effect.succeed([]),
        DateTime.now,
      ],
      { concurrency: "unbounded" },
    );
    return buildCachedUsageLimitsReport({
      environmentId: descriptor.environmentId,
      environmentLabel: descriptor.label,
      providers,
      usageLimitSources: sources,
      readAt: DateTime.formatIso(now),
      includeEmail: false,
    });
  });

  return UsageLimitsService.of({ readCached });
});

export const layer = Layer.effect(UsageLimitsService, make);
