"use client";

import { useEffect, useState } from "react";
import Select from "@/components/ui/Select";
import NavIcon from "@/components/layout/NavIcon";
import MultiSelect from "@/components/ui/MultiSelect";
import { useToast } from "@/components/ui/Toast";
import {
  fetchWorkflowStageConfigAction,
  saveWorkflowStageConfigAction,
  type WorkflowStageConfigEntry,
} from "@/actions/workflow";
import { fetchModelsAction, type ClientModel } from "@/actions/models";
import ProdIntroSection from "@/components/settings/ProdIntroSection";
import { SKILLS, SKILL_LIST } from "@/lib/agent/skills";
import { STAGE_LABELS, type WorkflowStage } from "@/lib/types";

// 可配置 LLM 模型与绑定技能的工作流阶段（confirm 为人工确认，不参与模型配置）。
const CONFIG_STAGES: WorkflowStage[] = [
  "prd-analysis",
  "prd-clarify",
  "prd-disassemble",
  "prd-to-rag-enhance",
  "generate-testpoint",
  "generate-testcase",
  "testcase-review",
];

interface StageDraft {
  stage: WorkflowStage;
  modelId: string | null;
  skillIds: string[];
}

function defaultDrafts(): StageDraft[] {
  return CONFIG_STAGES.map((stage) => ({
    stage,
    modelId: null,
    skillIds: [SKILLS[stage].name],
  }));
}

// 任务流配置：主从布局（对齐「模型服务」页）——左侧阶段列表，右侧选中阶段的具体配置。
// 为生成用例工作流的每个阶段选择 LLM 模型与绑定技能（全局生效，保存作用于全部阶段）。
export default function WorkflowStageConfigSection() {
  const toast = useToast();
  const [models, setModels] = useState<ClientModel[]>([]);
  const [drafts, setDrafts] = useState<StageDraft[]>(defaultDrafts);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  // 当前查看/编辑的阶段（默认第一阶段）
  const [activeStage, setActiveStage] = useState<WorkflowStage>(CONFIG_STAGES[0]);
  // 右侧详情区：stage=阶段配置，copy=用例生成页文案配置
  const [pane, setPane] = useState<"stage" | "copy">("stage");

  useEffect(() => {
    (async () => {
      try {
        const [modelList, configs] = await Promise.all([
          fetchModelsAction(),
          fetchWorkflowStageConfigAction(),
        ]);
        setModels(modelList);
        const byStage = new Map(configs.map((c) => [c.stage, c]));
        setDrafts(
          defaultDrafts().map((d) => {
            const saved = byStage.get(d.stage);
            if (!saved) return d;
            return {
              stage: d.stage,
              modelId: saved.model_id ?? null,
              skillIds: saved.skills?.length ? saved.skills : d.skillIds,
            };
          }),
        );
      } catch (err) {
        toast((err as Error).message || "用例 Flow 设置加载失败", "error");
      } finally {
        setLoading(false);
      }
    })();
  }, [toast]);

  const updateDraft = (stage: WorkflowStage, patch: Partial<StageDraft>) => {
    setDrafts((list) => list.map((d) => (d.stage === stage ? { ...d, ...patch } : d)));
  };

  const save = async () => {
    if (saving) return;
    const emptyStage = drafts.find((d) => d.skillIds.length === 0);
    if (emptyStage) {
      toast(`请为「${STAGE_LABELS[emptyStage.stage]}」至少选择一个 Skill`, "error");
      setActiveStage(emptyStage.stage);
      return;
    }
    setSaving(true);
    try {
      const entries: WorkflowStageConfigEntry[] = drafts.map((d) => ({
        stage: d.stage,
        modelId: d.modelId || null,
        skillIds: d.skillIds,
      }));
      await saveWorkflowStageConfigAction(entries);
      toast("用例 Flow 设置已保存", "success");
    } catch (err) {
      toast((err as Error).message || "保存失败", "error");
    } finally {
      setSaving(false);
    }
  };

  const activeModel = models.find((m) => m.active);
  const globalModelLabel = activeModel ? `${activeModel.name}（全局）` : "跟随全局 / 当前模型";
  const modelOptions = [
    { value: "", label: globalModelLabel },
    ...models.map((m) => ({ value: m.id, label: m.name })),
  ];

  const activeIdx = drafts.findIndex((d) => d.stage === activeStage);
  const active = activeIdx >= 0 ? drafts[activeIdx] : null;
  /** 阶段是否偏离默认（自定义模型或非默认技能）→ 左侧列表打点提示 */
  const isCustomized = (d: StageDraft) =>
    Boolean(d.modelId) || d.skillIds.join() !== [SKILLS[d.stage].name].join();
  const modelOf = (d: StageDraft) => (d.modelId ? models.find((m) => m.id === d.modelId)?.name ?? d.modelId : "跟随全局");

  return (
    <section className="settings-model-section">
      <div className="settings-split">
        {/* 左侧：阶段列表（对齐模型页 provider 列表）+ 文案配置 */}
        <nav className="settings-split-nav" aria-label="用例 Flow 设置">
          <div className="settings-split-group-title">
            生成用例阶段
            <span className="settings-count">{CONFIG_STAGES.length}</span>
          </div>
          {drafts.map((d, i) => (
            <button
              key={d.stage}
              type="button"
              className={`settings-split-item${pane === "stage" && d.stage === activeStage ? " active" : ""}`}
              aria-current={pane === "stage" && d.stage === activeStage ? "true" : undefined}
              onClick={() => {
                setPane("stage");
                setActiveStage(d.stage);
              }}
            >
              <span className="wf-config-step" aria-hidden="true">{i + 1}</span>
              <span className="settings-split-item-name">{STAGE_LABELS[d.stage]}</span>
              {isCustomized(d) && (
                <span className="settings-split-dot ok" title="已自定义" aria-label="已自定义" />
              )}
            </button>
          ))}
          {loading && <div className="settings-split-empty">加载中…</div>}

          <div className="settings-split-group-title spacing">
            文案配置
          </div>
          <button
            type="button"
            className={`settings-split-item${pane === "copy" ? " active" : ""}`}
            aria-current={pane === "copy" ? "true" : undefined}
            onClick={() => setPane("copy")}
          >
            <span className="settings-split-item-name">用例生成页文案配置</span>
          </button>
        </nav>

        {/* 右侧：选中阶段的具体配置 / 文案配置 */}
        <div className="settings-split-detail">
          {pane === "copy" ? (
            <div className="settings-detail">
              <ProdIntroSection />
            </div>
          ) : loading ? (
            <div className="settings-detail-empty">
              <div className="empty"><div className="big"><NavIcon name="settings" size={26} /></div>加载中…</div>
            </div>
          ) : active ? (
            <div className="settings-detail">
              <section className="settings-card">
                <div className="settings-card-title">
                  {STAGE_LABELS[active.stage]}
                  <span className="settings-count">阶段 {activeIdx + 1} / {drafts.length}</span>
                </div>
                <p className="settings-resource-desc">
                  {SKILLS[active.stage].description}
                </p>
                <div className="settings-form-fields wf-config-fields">
                  <div className="field">
                    <label>LLM 模型</label>
                    <Select
                      value={active.modelId ?? ""}
                      onChange={(v) => updateDraft(active.stage, { modelId: v || null })}
                      options={modelOptions}
                      placeholder={globalModelLabel}
                      ariaLabel={`${STAGE_LABELS[active.stage]} 模型选择`}
                    />
                    <div className="hint">未配置的阶段将跟随全局模型（当前：{activeModel ? activeModel.name : "未设置"}）。</div>
                  </div>
                  <div className="field">
                    <label className="req">绑定 Skills</label>
                    <MultiSelect
                      value={active.skillIds}
                      onChange={(ids) => updateDraft(active.stage, { skillIds: ids })}
                      options={SKILL_LIST.map((s) => ({
                        value: s.name,
                        label: s.name === SKILLS[active.stage].name ? `${s.name}（默认）` : s.name,
                        description: s.description,
                      }))}
                      placeholder="请选择技能"
                      ariaLabel={`${STAGE_LABELS[active.stage]} 绑定 Skills`}
                    />
                  </div>
                </div>

                <div className="settings-detail-actions-bottom">
                  <div className="settings-form-actions-left">
                    <span className="wf-config-model-badge">{modelOf(active)}</span>
                  </div>
                  <div className="settings-form-actions-right">
                    <button className="btn primary" disabled={saving || loading} onClick={() => void save()}>
                      {saving ? "保存中…" : "保存"}
                    </button>
                  </div>
                </div>
              </section>
            </div>
          ) : (
            <div className="settings-detail-empty">
              <div className="big"><NavIcon name="settings" size={26} /></div>
              <div className="hint">请从左侧选择要配置的阶段</div>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
