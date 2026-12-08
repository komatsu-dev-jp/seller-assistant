import { describe, expect, it } from "vitest";

import {
  hasAllowedWorkspaceQuery,
  isAllowedPath,
} from "../app/v1/workspaces/[workspaceId]/[[...segments]]/route";

const sku = "81111111-1111-4111-8111-111111111111";
const asset = "82222222-2222-4222-8222-222222222222";

describe("Mercari import and supplemental photo proxy", () => {
  it("only allows the intended import operations", () => {
    expect(isAllowedPath("GET", ["mercari-imports"])).toBe(true);
    expect(isAllowedPath("POST", ["mercari-imports"])).toBe(true);
    expect(isAllowedPath("POST", ["mercari-imports", "preview"])).toBe(true);
    expect(isAllowedPath("GET", ["mercari-imports", "preview"])).toBe(false);
    expect(isAllowedPath("POST", ["mercari-imports", "preview", "extra"])).toBe(false);
    expect(isAllowedPath("PUT", ["mercari-imports"])).toBe(false);
    expect(
      hasAllowedWorkspaceQuery("POST", ["mercari-imports"], new URLSearchParams("raw=secret")),
    ).toBe(false);
  });

  it("only permits registered-SKU supplemental photo routes and validated query", () => {
    const path = ["skus", sku, "listing-supplemental-photos"];
    expect(isAllowedPath("GET", path)).toBe(true);
    expect(isAllowedPath("POST", path)).toBe(true);
    expect(isAllowedPath("PATCH", path)).toBe(false);
    expect(isAllowedPath("GET", ["skus", "invalid", path[2]!])).toBe(false);
    expect(isAllowedPath("GET", [...path, asset, "content"])).toBe(true);
    expect(isAllowedPath("POST", [...path, asset, "content"])).toBe(false);
    expect(isAllowedPath("GET", [...path, "invalid", "content"])).toBe(false);
    expect(isAllowedPath("GET", [...path, asset, "other"])).toBe(false);
    expect(hasAllowedWorkspaceQuery("GET", path, new URLSearchParams())).toBe(true);
    expect(hasAllowedWorkspaceQuery("GET", path, new URLSearchParams("assetId=secret"))).toBe(
      false,
    );
    expect(
      hasAllowedWorkspaceQuery(
        "POST",
        path,
        new URLSearchParams({ assetId: asset, role: "front", humanConfirmed: "true" }),
      ),
    ).toBe(true);
    for (const query of [
      { assetId: "bad", role: "front", humanConfirmed: "true" },
      { assetId: asset, role: "unknown", humanConfirmed: "true" },
      { assetId: asset, role: "front", humanConfirmed: "false" },
      { assetId: asset, role: "front", humanConfirmed: "true", extra: "1" },
    ]) {
      expect(hasAllowedWorkspaceQuery("POST", path, new URLSearchParams(query))).toBe(false);
    }
  });
});
