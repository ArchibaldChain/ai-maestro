import { claudeModelList, type ModelOption } from "./config.ts";
import type { AdapterRegistry } from "./agents/types.ts";
import { CLAUDE_EFFORTS } from "./claude-runner.ts";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** What a new session without an explicit model would run, when it can be determined reliably. `source` says how it was found. */
export interface DefaultModel { id: string; source: "MAESTRO_DEFAULT_MODEL" | "claude settings.json" | "last session" | "model list" }

/** ~/.claude/settings.json "model" (only that key is read). Claude children run with HOME of the daemon and CLAUDE_* env stripped, so this is the file they read. */
export function claudeSettingsModel(home = os.homedir()): string | null {
  try {
    const m = JSON.parse(fs.readFileSync(path.join(home, ".claude", "settings.json"), "utf8"))?.model;
    return typeof m === "string" && m.trim() ? m.trim() : null;
  } catch { return null; }
}

export interface ModelCatalogOptions { adapters: AdapterRegistry; env?: NodeJS.ProcessEnv; ttlMs?: number; failTtlMs?: number; now?: () => number;
  /** Test hook: home dir for ~/.claude/settings.json. */ home?: string;
  /** Model id the CLI reported for the most recent default-model session of an agent (from the DB). */ lastDefaultModel?: (agent: string) => string | null }

export interface ModelList {
  agent: string;
  /** "static" | "env" (Claude), "app-server" (Codex, live), "unavailable" (Codex list could not be fetched). */
  source: string;
  models: ModelOption[];
  error?: string;
  /** Claude: the effort levels `claude --effort` accepts (all models; the CLI ignores what a model does not support). Codex: per model in `models[].efforts`. */
  efforts?: string[];
  /** The model a new session would get with "Default" selected; null/absent when it cannot be determined (the form then says "Default"). */
  default_model?: DefaultModel | null;
}

/** Model lists per agent. Codex's is fetched from the app-server and cached (success ~10 min, failure briefly). */
export class ModelCatalog {
  private cache = new Map<string, { at: number; value: ModelList }>();
  private inflight = new Map<string, Promise<ModelList>>();
  private readonly o: ModelCatalogOptions;
  constructor(o: ModelCatalogOptions) { this.o = o; }

  /** Claude: MAESTRO_DEFAULT_MODEL (the daemon passes it as --model), else settings.json "model", else the model of the latest default-model session. Never a guess. */
  claudeDefault(): DefaultModel | null {
    const env = this.o.env ?? process.env;
    if (env.MAESTRO_DEFAULT_MODEL?.trim()) return { id: env.MAESTRO_DEFAULT_MODEL.trim(), source: "MAESTRO_DEFAULT_MODEL" };
    const st = claudeSettingsModel(this.o.home);
    if (st) return { id: st, source: "claude settings.json" };
    const last = this.o.lastDefaultModel?.("claude");
    return last ? { id: last, source: "last session" } : null;
  }

  get(agent: string): Promise<ModelList> {
    if (agent === "claude") { const c = claudeModelList(this.o.env ?? process.env); return Promise.resolve({ agent, source: c.source, models: c.models, efforts: CLAUDE_EFFORTS, default_model: this.claudeDefault() }); }
    const ad = this.o.adapters.get(agent as any);
    if (!ad) return Promise.reject(new Error(`unknown agent '${agent}'`));
    const now = (this.o.now ?? Date.now)();
    const hit = this.cache.get(agent);
    if (hit && now - hit.at < (hit.value.error ? (this.o.failTtlMs ?? 30_000) : (this.o.ttlMs ?? 600_000))) return Promise.resolve(hit.value);
    let p = this.inflight.get(agent);
    if (!p) {
      p = (async (): Promise<ModelList> => {
        let value: ModelList;
        try {
          if (!ad.listModels) throw new Error("agent has no model list");
          const models = await ad.listModels();
          const def = models.find((m) => m.isDefault);
          value = { agent, source: "app-server", models, default_model: def ? { id: def.id, source: "model list" } : null };
        } catch (e: any) {
          value = { agent, source: "unavailable", models: [], error: `could not fetch the model list: ${e.message}` };
        }
        this.cache.set(agent, { at: now, value });
        return value;
      })().finally(() => this.inflight.delete(agent));
      this.inflight.set(agent, p);
    }
    return p;
  }

  /** Error message when `effort` is not valid for `agent` (+ model for Codex when its list is known); null when valid or not checkable. */
  async validateEffort(agent: string, model: string | undefined, effort: string | undefined): Promise<string | null> {
    if (!effort) return null;
    if (agent === "claude") return CLAUDE_EFFORTS.includes(effort) ? null : `effort '${effort}' is not valid for Claude (use ${CLAUDE_EFFORTS.join(", ")})`;
    const l = await this.get(agent);
    if (l.error || !l.models.length) return /^[a-z]{2,12}$/.test(effort) ? null : `effort '${effort}' is not valid`;
    const m = l.models.find((x) => (model ? x.id === model : x.isDefault)) ?? null;
    const ok = m?.efforts ?? [...new Set(l.models.flatMap((x) => x.efforts ?? []))];
    if (!ok.length || ok.includes(effort)) return null;
    return `effort '${effort}' is not supported by ${m?.id ?? "Codex"} (use ${ok.join(", ")})`;
  }

  /** Error message when `model` is known to be invalid for `agent`; null when valid, empty, or not checkable (Claude, list unavailable). */
  async validate(agent: string, model: string | undefined): Promise<string | null> {
    if (!model || agent !== "codex") return null;
    const l = await this.get(agent);
    if (l.error || !l.models.length || l.models.some((m) => m.id === model)) return null;
    const ids = l.models.map((m) => m.id);
    return `model '${model}' is not available for Codex with this account. Valid models: ${ids.slice(0, 6).join(", ")}${ids.length > 6 ? ", ..." : ""} (or leave empty for the default)`;
  }
}
