import { describe, expect, it } from "vitest";
import { MAX_MODELS } from "../shared/contracts";
import {
  buildRemoteBaseModels,
  expectedCommandForModel,
  extractEffectiveProviderModels,
  isAllowedProviderCommand,
  mergeProviderCatalog,
  resolveDefaultModelId,
  sameProviderCatalog,
} from "./catalog-merge";

describe("extractEffectiveProviderModels", () => {
  it("normalizes missing labels and overlays additionalModels with Paseo semantics", () => {
    const result = extractEffectiveProviderModels({
      models: [
        { id: "gpt-6.3-astra", isDefault: true },
        { id: "gpt-6.2-sol", label: "GPT-6.2 Sol", isDefault: false },
      ],
      additionalModels: [
        { id: "gpt-6.2-sol", description: "via model-sync", isDefault: true },
        { id: "custom-model", label: "Custom Model", thinkingOptions: [{ id: "high", label: "High", isDefault: true }] },
      ],
    });

    expect(result).toEqual({
      ok: true,
      models: [
        { id: "gpt-6.3-astra", label: "gpt-6.3-astra", isDefault: false },
        { id: "gpt-6.2-sol", label: "gpt-6.2-sol", description: "via model-sync", isDefault: true },
        {
          id: "custom-model",
          label: "Custom Model",
          thinkingOptions: [{ id: "high", label: "High", isDefault: true }],
        },
      ],
    });
  });

  it("rejects malformed entries, invalid model IDs, and oversized catalogs", () => {
    expect(extractEffectiveProviderModels({ models: [{ id: "bad model" }] })).toEqual({ ok: false, models: [] });
    expect(extractEffectiveProviderModels({ models: [null] })).toEqual({ ok: false, models: [] });
    expect(extractEffectiveProviderModels({ additionalModels: [{ id: "" }] })).toEqual({ ok: false, models: [] });

    const oversized = Array.from({ length: MAX_MODELS + 1 }, (_, i) => ({ id: `m-${i}`, label: `m-${i}` }));
    expect(extractEffectiveProviderModels({ models: oversized })).toEqual({ ok: false, models: [] });
  });
});

describe("isAllowedProviderCommand", () => {
  it("accepts commands matching any allowed default model and rejects foreign commands", () => {
    expect(isAllowedProviderCommand(expectedCommandForModel("gpt-6.3-astra"), ["gpt-6.3-astra", "gpt-6.2-sol"])).toBe(true);
    expect(isAllowedProviderCommand(expectedCommandForModel("another-model"), ["gpt-6.3-astra"])).toBe(false);
    expect(isAllowedProviderCommand(["other-cli", "-c", 'model="gpt-6.3-astra"'], ["gpt-6.3-astra"])).toBe(false);
    expect(isAllowedProviderCommand(undefined, ["gpt-6.3-astra"])).toBe(false);
  });

  it("accepts native Codex paths without treating an arbitrary executable as Codex", () => {
    for (const executable of ["codex.exe", "C:\\Program Files\\Codex\\codex.exe", "/opt/codex/bin/codex"]) {
      expect(isAllowedProviderCommand(expectedCommandForModel("sol", [], "review", executable), ["sol"], [], "review")).toBe(true);
    }
    expect(isAllowedProviderCommand(expectedCommandForModel("sol", [], undefined, "/tmp/other"), ["sol"])).toBe(false);
  });
});

it("prefers the requested initial model when upstream provides it", () => {
  expect(resolveDefaultModelId(buildRemoteBaseModels([
    { id: "first", label: "First" }, { id: "gpt-6.1-sol", label: "Sol" },
  ]))).toBe("gpt-6.1-sol");
});

describe("mergeProviderCatalog", () => {
  const highThinking = [{ id: "high", label: "High", isDefault: true }];
  const xhighThinking = [{ id: "high", label: "High" }, { id: "xhigh", label: "Extra High", isDefault: true }];

  it("preserves custom models, custom metadata, ordering, exclusions, and custom default while propagating remote updates", () => {
    const previousBase = buildRemoteBaseModels(
      [
        { id: "remote-a", label: "remote-a" },
        { id: "remote-b", label: "remote-b" },
        { id: "remote-removed", label: "remote-removed" },
        { id: "remote-excluded", label: "remote-excluded" },
      ],
      new Map([["remote-a", highThinking]]),
    );

    const currentLive = [
      // User reordered remote-b first and edited its label + added custom thinkingOptions
      {
        id: "remote-b",
        label: "Remote B Custom",
        description: "edited in model-sync",
        isDefault: false,
        thinkingOptions: xhighThinking,
      },
      // User added a custom model and marked it as default
      {
        id: "custom-model",
        label: "Custom Model",
        description: "added via model-sync",
        isDefault: true,
        thinkingOptions: highThinking,
      },
      // remote-a untouched -> should pick up updated local thinkingOptions
      { id: "remote-a", label: "remote-a", isDefault: false, thinkingOptions: highThinking },
      // remote-removed was previously discovered and will be dropped by remote
      { id: "remote-removed", label: "remote-removed", isDefault: false },
      // remote-excluded was removed by user in model-sync -> should stay excluded
    ];

    const nextBase = buildRemoteBaseModels(
      [
        { id: "remote-a", label: "remote-a" },
        { id: "remote-b", label: "remote-b" },
        { id: "remote-excluded", label: "remote-excluded" },
        { id: "remote-new", label: "remote-new" },
      ],
      new Map([
        ["remote-a", xhighThinking],
        ["remote-new", highThinking],
      ]),
    );

    const merged = mergeProviderCatalog({
      previousBase,
      previousBaseHasThinking: true,
      currentLive,
      nextBase,
    });

    expect(merged).toEqual([
      {
        id: "remote-b",
        label: "Remote B Custom",
        description: "edited in model-sync",
        isDefault: false,
        thinkingOptions: xhighThinking,
      },
      {
        id: "custom-model",
        label: "Custom Model",
        description: "added via model-sync",
        isDefault: true,
        thinkingOptions: highThinking,
      },
      {
        id: "remote-a",
        label: "remote-a",
        isDefault: false,
        thinkingOptions: xhighThinking,
      },
      {
        id: "remote-new",
        label: "remote-new",
        isDefault: false,
        thinkingOptions: highThinking,
      },
    ]);
    expect(resolveDefaultModelId(merged)).toBe("custom-model");
  });

  it("clears untouched local thinkingOptions when local cache disappears, but preserves user-edited or user-cleared thinkingOptions", () => {
    const previousBase = buildRemoteBaseModels(
      [
        { id: "untouched", label: "untouched" },
        { id: "edited", label: "edited" },
        { id: "cleared-by-user", label: "cleared-by-user" },
      ],
      new Map([
        ["untouched", highThinking],
        ["edited", highThinking],
        ["cleared-by-user", highThinking],
      ]),
    );

    const currentLive = [
      { id: "untouched", label: "untouched", isDefault: true, thinkingOptions: highThinking },
      { id: "edited", label: "edited", isDefault: false, thinkingOptions: xhighThinking },
      { id: "cleared-by-user", label: "cleared-by-user", isDefault: false },
    ];

    const nextBase = buildRemoteBaseModels(
      [
        { id: "untouched", label: "untouched" },
        { id: "edited", label: "edited" },
        { id: "cleared-by-user", label: "cleared-by-user" },
      ],
      new Map([["cleared-by-user", highThinking]]),
    );

    const merged = mergeProviderCatalog({
      previousBase,
      previousBaseHasThinking: true,
      currentLive,
      nextBase,
    });

    expect(merged).toEqual([
      { id: "untouched", label: "untouched", isDefault: true },
      { id: "edited", label: "edited", isDefault: false, thinkingOptions: xhighThinking },
      { id: "cleared-by-user", label: "cleared-by-user", isDefault: false },
    ]);
  });

  it("falls back to nextBase if all remaining live models were removed remotely", () => {
    const previousBase = buildRemoteBaseModels([{ id: "old", label: "old" }]);
    const nextBase = buildRemoteBaseModels([{ id: "fresh", label: "fresh" }]);
    const merged = mergeProviderCatalog({
      previousBase,
      previousBaseHasThinking: true,
      currentLive: [{ id: "old", label: "old", isDefault: true }],
      nextBase,
    });
    expect(merged).toEqual([{ id: "fresh", label: "fresh", isDefault: true }]);
    expect(sameProviderCatalog(merged, nextBase)).toBe(true);
  });

  it("preserves custom thinkingOptions conservatively when upgrading from legacy state without publishedModels", () => {
    const previousBase = [{ id: "gpt-6.3-astra", label: "gpt-6.3-astra", isDefault: true }];
    const currentLive = [
      { id: "gpt-6.3-astra", label: "gpt-6.3-astra", isDefault: true, thinkingOptions: xhighThinking },
      { id: "custom-model", label: "custom-model", isDefault: false },
    ];
    const nextBase = buildRemoteBaseModels([{ id: "gpt-6.3-astra", label: "gpt-6.3-astra" }]);

    const merged = mergeProviderCatalog({
      previousBase,
      previousBaseHasThinking: false,
      currentLive,
      nextBase,
    });

    expect(merged).toEqual([
      { id: "gpt-6.3-astra", label: "gpt-6.3-astra", isDefault: true, thinkingOptions: xhighThinking },
      { id: "custom-model", label: "custom-model", isDefault: false },
    ]);
  });
});
