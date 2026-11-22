"use client";

import { useEffect, useState } from "react";
import { useToast } from "@/components/ui/Toast";
import { fetchProdIntroAction, saveProdIntroAction } from "@/actions/workflow";

// 设置页「文案配置」分区：生产页欢迎语（新对话顶部固定话术，支持 Markdown）。
export default function ProdIntroSection() {
  const toast = useToast();
  const [loading, setLoading] = useState(true);
  const [introDraft, setIntroDraft] = useState("");
  const [introSaved, setIntroSaved] = useState("");
  const [introSaving, setIntroSaving] = useState(false);

  useEffect(() => {
    (async () => {
      try {
        const intro = await fetchProdIntroAction();
        setIntroDraft(intro);
        setIntroSaved(intro);
      } catch (err) {
        toast((err as Error).message || "欢迎语加载失败", "error");
      } finally {
        setLoading(false);
      }
    })();
  }, [toast]);

  const saveIntro = async () => {
    if (introSaving) return;
    setIntroSaving(true);
    try {
      const saved = await saveProdIntroAction(introDraft);
      setIntroDraft(saved);
      setIntroSaved(saved);
      toast("欢迎语已保存，下一个新对话生效", "success");
    } catch (err) {
      toast((err as Error).message || "保存失败", "error");
    } finally {
      setIntroSaving(false);
    }
  };

  return (
    <section className="settings-card">
      <div className="settings-card-title">用例生成页文案配置</div>
      <p className="settings-resource-desc">
        新对话发送首条需求后，在对话顶部流式展示的固定话术；保存后对下一个新对话生效。
      </p>
      <div className="settings-form-fields">
        <div className="field">
          <label>内容介绍</label>
          <textarea
            className="textarea"
            rows={7}
            value={introDraft}
            onChange={(e) => setIntroDraft(e.target.value)}
            placeholder={"您好，我是Pi Test Tools用例智能助手。我会根据您的需求进行：\n\n- 澄清需求并拆解功能点\n- …"}
            aria-label="内容介绍"
          />
          <div className="hint">支持 Markdown（如 - 列表）；全部清空后保存恢复默认文案。</div>
        </div>
      </div>
      <div className="settings-detail-actions-bottom">
        <span />
        <div className="settings-form-actions-right">
          <button
            className="btn primary"
            disabled={introSaving || loading || introDraft === introSaved}
            onClick={() => void saveIntro()}
          >
            {introSaving ? "保存中…" : "保存"}
          </button>
        </div>
      </div>
    </section>
  );
}
