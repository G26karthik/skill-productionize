import workflow from "../../skills/productionize/SKILL.md";
import enterprise from "../../skills/productionize/references/enterprise.md";
import languages from "../../skills/productionize/references/languages.md";
import llmAgents from "../../skills/productionize/references/llm-agents.md";
import operations from "../../skills/productionize/references/operations.md";
import reliability from "../../skills/productionize/references/reliability.md";
import scale from "../../skills/productionize/references/scale.md";
import security from "../../skills/productionize/references/security.md";

/** The skill's own files, put in the bundle at build time, so there is one source of truth. */
export const CHECKLISTS = {
  workflow: workflow.replace(/^---[\s\S]*?\n---\n/, "").replace("The target is the files, folder or project named in the request. If none is named, it is the whole repository.", "Target: what the user asked for, or the whole repository. For `references/x.md`, call get_checklist with topic x."),
  reliability, security, operations, scale, enterprise, "llm-agents": llmAgents, languages,
} as const;
export type Topic = keyof typeof CHECKLISTS;
export const TOPICS = Object.keys(CHECKLISTS) as [Topic, ...Topic[]];
