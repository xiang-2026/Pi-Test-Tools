import type { DatabaseSync } from "node:sqlite";
import type { TestCase } from "../types";

// 模型表初始化：与示例数据无关，任何旧库只要 models 为空都会执行一次。
// 默认把 .env 中的 LLM 配置落为第一条模型记录并设为激活，保持原有行为不变。
export function seedModels(db: DatabaseSync): void {
  const count = db.prepare("SELECT COUNT(*) AS c FROM models").get() as { c: number };
  if (count.c > 0) return;

  const model = process.env.LLM_MODEL?.trim() || "gpt-4o-mini";
  const baseUrl = process.env.LLM_BASE_URL?.trim() || "https://api.openai.com/v1";
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  // 本地时间戳（与 queries 的 nowIso 同口径；此前用 UTC 截断会早 8 小时）
  const ts = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  db.prepare(
    "INSERT INTO models (id, name, model, base_url, api_key, created_at, updated_at) VALUES (?, ?, ?, ?, '', ?, ?)",
  ).run("mdl_default", model, model, baseUrl, ts, ts);
  db.prepare(
    "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('active_model_id', 'mdl_default', ?)",
  ).run(ts);
}

// 首次启动写入示例数据，让 6 个页面开箱即用（对应 UI 原型中的示例内容）。
export function seedDatabase(db: DatabaseSync): void {
  const count = db.prepare("SELECT COUNT(*) AS c FROM projects").get() as { c: number };
  if (count.c > 0) return;

  const projects = [
    { id: "prj_login", name: "百度项目_登录", desc: "账号与登录相关功能需求", members: [["产品", "张伟"], ["测试", "李娜"]] },
    { id: "prj_shop", name: "电商项目_下单", desc: "购物车与订单流程需求", members: [["产品", "王芳"], ["开发", "陈磊"], ["测试", "赵敏"]] },
    { id: "prj_map", name: "地图项目_POI", desc: "地点检索与路径规划需求", members: [["测试", "刘洋"]] },
  ];

  const insProject = db.prepare(
    "INSERT INTO projects (id, name, description, template_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
  );
  const insMember = db.prepare(
    "INSERT INTO project_members (id, project_id, role, name, sort_order) VALUES (?, ?, ?, ?, ?)",
  );
  const insDoc = db.prepare(
    "INSERT INTO requirements_docs (id, project_id, version, file_name, file_type, raw_content, parsed_markdown, status) VALUES (?, ?, 1, ?, 'md', ?, ?, 'parsed')",
  );

  const ts = (daysAgo: number, h = 15, m = 46, s = 34) => {
    const d = new Date();
    d.setDate(d.getDate() - daysAgo);
    d.setHours(h, m, s, 0);
    const p = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  };

  projects.forEach((p, i) => {
    const created = ts(20 - i * 3);
    insProject.run(p.id, p.name, p.desc, "tpl_default", created, created);
    p.members.forEach(([role, name], j) => {
      insMember.run(`${p.id}_m${j}`, p.id, role, name, j);
    });
    const md = `# ${p.name} 需求说明\n\n## 模块\n\n- 功能点一：基础流程\n- 功能点二：异常分支\n\n## 业务规则\n\n1. 输入需符合格式要求\n2. 权限校验通过后方可操作\n`;
    insDoc.run(
      `doc_${p.id}`,
      p.id,
      `${p.name}.md`,
      md,
      md,
    );
  });

  const insCase = db.prepare(
    "INSERT INTO test_cases (id, project_id, version, case_json, status, module, name, priority, created_at, updated_at) VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?)",
  );

  const caseSeed: Array<{
    project: string;
    module: string;
    name: string;
    priority: TestCase["priority"];
    status: TestCase["status"];
    pre: string[];
    steps: Array<[string, string]>;
  }> = [
    { project: "prj_login", module: "登录模块", name: "使用有效账号密码登录", priority: "P0", status: "confirmed", pre: ["用户已注册", "账号状态正常"], steps: [["输入正确账号密码", "校验通过"], ["点击登录", "进入首页"]] },
    { project: "prj_login", module: "登录模块", name: "密码错误时提示", priority: "P1", status: "reviewing", pre: ["用户已注册"], steps: [["输入错误密码", "提示账号或密码错误"], ["连续5次", "账号锁定10分钟"]] },
    { project: "prj_login", module: "登录模块", name: "验证码过期重发", priority: "P2", status: "draft", pre: ["进入验证码页面"], steps: [["等待验证码超时", "提示验证码已过期"], ["点击重发", "收到新验证码"]] },
    { project: "prj_shop", module: "订单模块", name: "使用有效商品创建订单", priority: "P0", status: "published", pre: ["用户已登录", "购物车有商品"], steps: [["点击创建订单", "进入订单确认页"], ["确认地址", "地址显示正确"], ["提交订单", "订单创建成功"]] },
    { project: "prj_shop", module: "订单模块", name: "库存不足时下单失败", priority: "P1", status: "confirmed", pre: ["购物车商品库存为0"], steps: [["提交订单", "提示库存不足"], ["返回购物车", "商品标记缺货"]] },
    { project: "prj_shop", module: "购物车模块", name: "商品数量边界值校验", priority: "P2", status: "draft", pre: ["购物车有商品"], steps: [["数量设为1", "允许结算"], ["数量设为99", "允许结算"], ["数量设为0", "提示数量非法"]] },
    { project: "prj_map", module: "POI模块", name: "关键字检索地点", priority: "P0", status: "reviewing", pre: ["定位服务可用"], steps: [["输入关键字", "返回匹配地点列表"], ["点击结果", "地图定位到该点"]] },
    { project: "prj_map", module: "路径模块", name: "两点间路径规划", priority: "P1", status: "draft", pre: ["已选择起点终点"], steps: [["点击规划", "展示推荐路线"], ["切换方案", "路线与耗时更新"]] },
  ];

  const counters: Record<string, number> = {};
  caseSeed.forEach((c, idx) => {
    counters[c.project] = (counters[c.project] ?? 0) + 1;
    const seq = String(counters[c.project]).padStart(3, "0");
    const id = `${c.project.replace("prj_", "项目")}_${seq}`;
    const tc: TestCase = {
      id,
      name: c.name,
      module: c.module,
      linked_test_point_ids: [`TP-${seq}`],
      priority: c.priority,
      preconditions: c.pre,
      steps: c.steps.map(([action, expected], i) => ({ step: i + 1, action, expected })),
      test_data: {},
      postconditions: [],
      status: c.status,
      version: 1,
    };
    const created = ts(10 - (idx % 8));
    insCase.run(id, c.project, JSON.stringify(tc), c.status, c.module, c.name, c.priority, created, created);
  });

  const insKb = db.prepare(
    "INSERT INTO knowledge_bases (id, project_id, name, description, category, path, is_global, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  );
  insKb.run("zsk_100001", "prj_login", "登录项目知识库", "包含历史用例与登录业务规则", "local-wiki", "docs/login-wiki/", 0, ts(5), ts(2));
  insKb.run("zsk_100002", "prj_shop", "订单在线知识库", "对接 Swagger 接口文档", "online", "https://api.internal/spec/v1", 0, ts(6), ts(3));

  const insLog = db.prepare(
    "INSERT INTO activity_logs (id, project_id, action, detail, created_at) VALUES (?, ?, ?, ?, ?)",
  );
  for (let i = 0; i < 12; i++) {
    insLog.run(`log_${i}`, i % 2 === 0 ? "prj_login" : "prj_shop", "修改测试用例", `修改测试用例的步骤 ${i + 1}`, ts(i, 15, 46, 34));
  }
}
