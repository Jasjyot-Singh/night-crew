import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.ts";
import { useTempDir } from "./helpers.ts";

type Json = Record<string, Record<string, unknown>>;

const example = readFileSync("nightcrew.config.json", "utf8");
const temp = useTempDir();

function write(content: string): string {
  const path = join(temp(), "config.json");
  writeFileSync(path, content);
  return path;
}

function loadWith(section: string, field: string, value: unknown) {
  const json = JSON.parse(example) as Json;
  json[section][field] = value;
  return () => loadConfig(write(JSON.stringify(json)), {});
}

describe("loadConfig", () => {
  it("accepts the shipped example config", () => {
    expect(loadConfig("nightcrew.config.json", {})).toEqual(JSON.parse(example));
  });

  it("applies SONAR_ORG and TIRION_PATH overrides", () => {
    const config = loadConfig(write(example), { SONAR_ORG: "mine", TIRION_PATH: "/bin/tirion" });
    expect(config.sonar.organization).toBe("mine");
    expect(config.tirion.command).toBe("/bin/tirion");
  });

  it.each([
    ["target", "repo", "no-slash"],
    ["target", "testCommand", ""],
    ["target", "testTimeoutSec", "300"],
    ["sonar", "baseUrl", "sonarcloud.io"],
    ["policy", "allowedRules", "javascript:S3504"],
    ["policy", "excludedPaths", [1]],
    ["policy", "maxChangedLines", 1.5],
    ["policy", "recentChangeHours", -1],
    ["policy", "ruleRisk", { "javascript:S3504": "none" }],
    ["policy", "lowRiskPaths", "examples/"],
    ["budgets", "maxAttempts", 0],
    ["loop", "hours", 0],
    ["loop", "pushLogsMinutes", -1],
    ["loop", "itemsPerCycle", 0],
    ["loop", "itemsPerCycle", 1.5],
    ["tirion", "extraArgs", null],
  ])("rejects a wrong %s.%s", (section, field, value) => {
    expect(loadWith(section, field, value)).toThrow(`"${section}.${field}" must be`);
  });

  it.each([[["a"]], [{ A: 1 }], ["A=1"], [null]])("rejects tirion.env %j", (value) => {
    expect(loadWith("tirion", "env", value)).toThrow('"tirion.env" must be an object with string');
  });

  it("defaults tirion.env to an empty object", () => {
    expect(loadWith("tirion", "env", undefined)().tirion.env).toEqual({});
  });

  it("defaults loop.itemsPerCycle to 2", () => {
    expect(loadWith("loop", "itemsPerCycle", undefined)().loop.itemsPerCycle).toBe(2);
  });

  it("defaults the trust policy", () => {
    expect(loadWith("policy", "ruleRisk", undefined)().policy.ruleRisk).toEqual({});
    expect(loadWith("policy", "lowRiskPaths", undefined)().policy.lowRiskPaths).toEqual(["examples/"]);
  });

  it("names a missing field", () => {
    expect(loadWith("sonar", "projectKey", undefined)).toThrow('"sonar.projectKey" is missing');
  });

  it("names a missing section and a non-object root", () => {
    expect(() => loadConfig(write("{}"), {})).toThrow('"target" is missing');
    expect(() => loadConfig(write("[]"), {})).toThrow('"(root)" must be an object');
  });

  it("reports an unreadable or malformed file", () => {
    expect(() => loadConfig(join(temp(), "nope.json"), {})).toThrow("Cannot read config file");
    expect(() => loadConfig(write("{"), {})).toThrow("Cannot read config file");
  });
});
