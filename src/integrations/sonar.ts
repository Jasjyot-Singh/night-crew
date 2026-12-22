import type { SonarIssue } from "../types.ts";
import { createRequester, HttpError, type FetchFn, type Sleep } from "./http.ts";

export interface SonarClientOptions {
  baseUrl: string;
  token: string;
  organization: string;
  projectKey: string;
  fetchFn?: FetchFn;
  sleep?: Sleep;
}

export interface IssueQuery {
  pullRequest?: number | string;
  rules?: string[];
  statuses?: string[];
}

export interface SonarRule {
  key: string;
  name: string;
  description: string;
}

export interface GateCondition {
  metric: string;
  status: string;
  actual?: string;
  threshold?: string;
}

export interface QualityGate {
  status: "OK" | "ERROR" | "NONE";
  conditions: GateCondition[];
}

export interface SonarClient {
  searchIssues(query?: IssueQuery): Promise<SonarIssue[]>;
  getRule(key: string): Promise<SonarRule>;
  getQualityGate(query: { pullRequest: number | string }): Promise<QualityGate>;
}

interface RawIssue {
  key: string;
  rule: string;
  severity?: string;
  type?: string;
  component: string;
  line?: number;
  message: string;
  effort?: string;
}

interface IssuePage {
  paging: { total: number };
  issues: RawIssue[];
}

interface RawRule {
  key: string;
  name: string;
  htmlDesc?: string;
  mdDesc?: string;
  descriptionSections?: { content: string }[];
}

interface RawGate {
  projectStatus: {
    status: string;
    conditions?: {
      metricKey: string;
      status: string;
      actualValue?: string;
      errorThreshold?: string;
    }[];
  };
}

const PAGE_SIZE = 500;
const MAX_DESCRIPTION = 1500;

const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  mdash: "—",
  ndash: "–",
  hellip: "…",
};

function decodeEntity(match: string, name: string): string {
  if (!name.startsWith("#")) return ENTITIES[name] ?? match;
  const hex = name[1] === "x" || name[1] === "X";
  const code = Number.parseInt(name.slice(hex ? 2 : 1), hex ? 16 : 10);
  return code <= 0x10ffff ? String.fromCodePoint(code) : match;
}

function toPlainText(markup: string): string {
  return markup
    .replace(/<\/?[A-Za-z!][^<>]*>/g, "")
    .replace(/&(#\d+|#[xX][\dA-Fa-f]+|[A-Za-z]+);/g, decodeEntity)
    .replace(/\n{3,}/g, "\n\n")
    .trim()
    .slice(0, MAX_DESCRIPTION);
}

function ruleMarkup(rule: RawRule): string {
  const sections = rule.descriptionSections?.map((section) => section.content).join("\n");
  return rule.htmlDesc || rule.mdDesc || sections || "";
}

function toIssue(raw: RawIssue, projectKey: string): SonarIssue {
  const prefix = `${projectKey}:`;
  const { component } = raw;
  return {
    key: raw.key,
    rule: raw.rule,
    severity: raw.severity ?? "",
    type: raw.type ?? "",
    file: component.startsWith(prefix) ? component.slice(prefix.length) : component,
    line: raw.line,
    message: raw.message,
    effort: raw.effort,
  };
}

function toGate({ projectStatus }: RawGate): QualityGate {
  const { status, conditions = [] } = projectStatus;
  return {
    status: status === "OK" || status === "ERROR" ? status : "NONE",
    conditions: conditions.map((c) => ({
      metric: c.metricKey,
      status: c.status,
      actual: c.actualValue,
      threshold: c.errorThreshold,
    })),
  };
}

export function createSonarClient(options: SonarClientOptions): SonarClient {
  const { organization, projectKey } = options;
  const request = createRequester({ ...options, service: "SonarQube" });
  const rules = new Map<string, SonarRule>();

  async function get<T>(path: string, params: Record<string, string>): Promise<T> {
    const response = await request("GET", `${path}?${new URLSearchParams(params)}`);
    return (await response.json()) as T;
  }

  return {
    async searchIssues(query = {}) {
      const params: Record<string, string> = {
        componentKeys: projectKey,
        organization,
        resolved: "false",
        ps: String(PAGE_SIZE),
      };
      if (query.pullRequest !== undefined) params.pullRequest = String(query.pullRequest);
      if (query.rules?.length) params.rules = query.rules.join(",");
      if (query.statuses?.length) params.statuses = query.statuses.join(",");

      const issues: SonarIssue[] = [];
      let total = 0;
      let page = 1;
      do {
        const data = await get<IssuePage>("/api/issues/search", { ...params, p: String(page) });
        issues.push(...data.issues.map((raw) => toIssue(raw, projectKey)));
        total = data.issues.length > 0 ? data.paging.total : 0;
        page += 1;
      } while (issues.length < total);
      return issues;
    },

    async getRule(key) {
      const cached = rules.get(key);
      if (cached) return cached;
      const { rule } = await get<{ rule: RawRule }>("/api/rules/show", { key, organization });
      const result = { key: rule.key, name: rule.name, description: toPlainText(ruleMarkup(rule)) };
      rules.set(key, result);
      return result;
    },

    async getQualityGate({ pullRequest }) {
      try {
        const params = { projectKey, pullRequest: String(pullRequest) };
        return toGate(await get<RawGate>("/api/qualitygates/project_status", params));
      } catch (error) {
        if (error instanceof HttpError && error.status === 404) {
          return { status: "NONE", conditions: [] };
        }
        throw error;
      }
    },
  };
}
