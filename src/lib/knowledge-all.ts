import type { KnowledgeBase } from "./types";

/**
 * 「全部知识库」虚拟对象：知识库首页与对话页共用。
 * /api/kb-chat 对 id "all" 特判为跨全部知识库检索。
 */
export const ALL_KNOWLEDGE_BASE: KnowledgeBase = {
  id: "all",
  project_id: null,
  project_name: null,
  name: "全部知识库",
  description: null,
  category: "local-wiki",
  path: "",
  is_global: true,
  chunk_count: 0,
  created_at: "",
  updated_at: "",
};
