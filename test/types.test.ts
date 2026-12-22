import { describe, expect, it } from "vitest";
import { branchFor, itemId } from "../src/types.ts";

describe("itemId", () => {
  it("slugs the rule and file", () => {
    expect(itemId("javascript:S3504", "lib/router.js")).toBe("javascript-S3504--lib-router-js");
  });

  it("lower-cases and collapses runs of other characters", () => {
    expect(itemId("javascript:S1", "Lib/__A  b.JS")).toBe("javascript-S1--lib-a-b-js");
  });

  it("caps the file slug at 60 characters", () => {
    const id = itemId("javascript:S1", `${"a".repeat(100)}.js`);
    expect(id).toBe(`javascript-S1--${"a".repeat(60)}`);
  });
});

describe("branchFor", () => {
  it("prefixes nightshift/", () => {
    expect(branchFor("x--y")).toBe("nightshift/x--y");
  });
});
