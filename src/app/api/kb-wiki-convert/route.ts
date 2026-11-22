import { NextRequest } from "next/server";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { extractJson } from "@/lib/agent/provider";
import { runPiSkillWithModel } from "@/lib/agent/pi-provider";
import { listWikiPages, buildFrontmatter, normalizeWikiPath, wikiFileName } from "@/lib/knowledge-wiki";
import { resolveWikiDirForWrite, syncKnowledgeBaseFromPath } from "@/lib/knowledge-sync";
import { getKnowledgeBase } from "@/lib/queries";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

interface ConvertBody {
  kbId?: string;
  content?: string;
  fileName?: string;
}

interface ConvertPage {
  folder?: string;
  file?: string;
  title?: string;
  tags?: string[];
  aliases?: string[];
  summary?: string;
  content?: string;
}

interface ConvertPlan {
  pages?: ConvertPage[];
  index?: string;
}

function sse(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

function safeText(value: unknown, limit: number): string {
  return typeof value === "string" ? value.trim().slice(0, limit) : "";
}

function safeStrings(value: unknown, limit: number): string[] {
  return Array.isArray(value)
    ? value
        .filter((item): item is string => typeof item === "string" && Boolean(item.trim()))
        .map((item) => item.trim().slice(0, 40))
        .slice(0, limit)
    : [];
}

function safeFolder(folder: string): string {
  return normalizeWikiPath(folder).split("/").filter((segment) => !segment.startsWith(".")).join("/");
}

function safeFileName(name: string): string {
  const cleaned = wikiFileName(name.replace(/\.md$/i, ""));
  return `${cleaned || "page"}.md`;
}

/** 本地降级：按一级标题拆页，标题即页面，放根目录；无标题时整篇一个页面。 */
function localConvert(content: string, fileName: string): ConvertPlan {
  const pages: ConvertPage[] = [];
  const sections: Array<{ title: string; body: string[] }> = [];
  let current: { title: string; body: string[] } | null = null;
  for (const raw of content.split("\n")) {
    const heading = raw.match(/^#\s+(.+)$/);
    if (heading) {
      if (current) sections.push(current);
      current = { title: heading[1].trim(), body: [] };
    } else if (current) {
      current.body.push(raw);
    } else {
      if (!sections.length && raw.trim()) {
        current = { title: fileName.replace(/\.md$/i, ""), body: [raw] };
      }
    }
  }
  if (current) sections.push(current);
  if (!sections.length) {
    sections.push({ title: fileName.replace(/\.md$/i, ""), body: content.split("\n") });
  }
  for (const section of sections) {
    pages.push({
      folder: "",
      file: safeFileName(section.title),
      title: section.title,
      tags: [],
      aliases: [],
      summary: section.body.filter((line) => line.trim() && !line.trim().startsWith("#")).join(" ").slice(0, 200),
      content: `# ${section.title}\n\n${section.body.join("\n").trim()}`,
    });
  }
  return { pages, index: "" };
}

export async function POST(req: NextRequest) {
  const body = (await req.json().catch(() => ({}))) as ConvertBody;
  const kbId = typeof body.kbId === "string" ? body.kbId : "";
  const content = (typeof body.content === "string" ? body.content : "").slice(0, 400_000);
  const fileName = (typeof body.fileName === "string" ? body.fileName : "document.md").slice(0, 120);
  if (!kbId || !content.trim()) {
    return new Response(JSON.stringify({ error: "缺少知识库 ID 或文档内容" }), {
      status: 400,
      headers: { "Content-Type": "application/json; charset=utf-8" },
    });
  }

  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      // 客户端断开（停止生成/离开页面）：停止推送即可；服务端的执行与落库继续完成。
      let clientGone = false;
      req.signal.addEventListener("abort", () => {
        clientGone = true;
      });
      const send = (event: string, data: unknown) => {
        if (clientGone) return;
        try {
          controller.enqueue(encoder.encode(sse(event, data)));
        } catch {
          clientGone = true;
        }
      };
      try {
        send("start", { fileName });
        const kb = getKnowledgeBase(kbId);
        if (!kb) throw new Error("知识库不存在");
        if (kb.category !== "local-wiki") throw new Error("仅「本地 wiki」知识库支持 LLM 整理");
        const dir = resolveWikiDirForWrite(kb.path || kb.name);
        if (!dir) throw new Error(`无法解析知识库目录「${kb.path ?? ""}」`);

        const existing = listWikiPages(kbId);
        const context = [
          `源文件名：${fileName}`,
          "已有页面（文件名 ｜ 标题）：",
          ...existing.map((page) => `- ${page.path} ｜ ${page.title}`),
          "",
          "源文档内容：",
          content,
        ].join("\n");

        let plan: ConvertPlan;
        let via = "pi";
        try {
          const result = await runPiSkillWithModel(
            "wiki-convert",
            context,
            (delta) => {
              if (delta) send("delta", { text: delta });
            },
            (delta) => {
              if (delta) send("thinking", { text: delta });
            },
          );
          plan = sanitizePlan(extractJson<unknown>(result.text));
          if (!plan.pages?.length) throw new Error("Pi 未返回页面");
        } catch (err) {
          console.warn("[kb-wiki-convert] Pi 转换失败，降级本地拆页:", (err as Error).message);
          via = "fallback";
          send("delta", { text: `\n（Pi 转换不可用，已按标题本地拆页）\n` });
          plan = localConvert(content, fileName);
        }

        // 1) 原始文档写入 _source 目录（保留源文件）
        mkdirSync(join(dir, "_source"), { recursive: true });
        writeFileSync(join(dir, "_source", safeFileName(fileName)), content, "utf8");

        // 2) 写入转换后的页面文件（Obsidian frontmatter + [[双向链接]]）
        const existingNames = new Set(existing.map((page) => page.path));
        const usedFiles = new Set<string>();
        const written: Array<{ path: string; title: string }> = [];
        for (const raw of plan.pages ?? []) {
          const folder = safeFolder(raw.folder ?? "");
          const title = safeText(raw.title, 120) || wikiFileName(raw.file ?? "page");
          let file = safeFileName(raw.file ?? title);
          let index = 2;
          while (usedFiles.has(`${folder}/${file}`) || existingNames.has(`${folder}/${file}`)) {
            file = `${wikiFileName(raw.file ?? title)}-${index}.md`;
            index += 1;
          }
          usedFiles.add(`${folder}/${file}`);
          const relative = folder ? `${folder}/${file}` : file;
          const frontmatter = buildFrontmatter({
            title,
            tags: safeStrings(raw.tags, 8),
            aliases: safeStrings(raw.aliases, 8),
            summary: safeText(raw.summary, 300),
          });
          const md = `${frontmatter}\n\n${(safeText(raw.content, 60_000) || `# ${title}`).replace(/^\s+/, "")}\n`;
          const targetDir = folder ? join(dir, ...folder.split("/")) : dir;
          mkdirSync(targetDir, { recursive: true });
          writeFileSync(join(targetDir, file), md, "utf8");
          written.push({ path: relative, title });
          send("delta", { text: `\n✓ ${relative}` });
        }

        // 3) 每个文件夹的索引（Zoottelkeeper 风格 MOC：目录内页面互链清单）
        const folderMap = new Map<string, typeof written>();
        for (const page of written) {
          const folder = page.path.includes("/") ? page.path.slice(0, page.path.lastIndexOf("/")) : "";
          const list = folderMap.get(folder) ?? [];
          list.push(page);
          folderMap.set(folder, list);
        }
        for (const [folder, folderPages] of folderMap) {
          if (!folder || !folderPages.length) continue;
          const lines = [`# ${folder} 索引`, ""];
          for (const page of folderPages) {
            lines.push(`- [[${page.path.replace(/\.md$/i, "")}|${page.title}]]`);
          }
          const md = `${buildFrontmatter({ title: `${folder} 索引`, tags: [folder] })}\n\n${lines.join("\n")}\n`;
          const folderDir = join(dir, ...folder.split("/"));
          mkdirSync(folderDir, { recursive: true });
          writeFileSync(join(folderDir, "_index.md"), md, "utf8");
          written.push({ path: `${folder}/_index.md`, title: `${folder} 索引` });
        }

        // 4) 全局索引文件 _index.md（按文件夹分组列出全部页面链接）
        const indexBody =
          plan.index?.trim() ||
          buildLocalIndex(
            existing.map((page) => ({ path: page.path, title: page.title })),
            written,
          );
        writeFileSync(join(dir, "_index.md"), `${indexBody}\n`, "utf8");

        // 5) 重新同步目录：解析 frontmatter 标签/别名、重建双向链接索引
        const sync = await syncKnowledgeBaseFromPath(kbId);
        send("done", {
          via,
          pages: written,
          files: sync.files.length,
          links: sync.links,
          pagesCount: sync.pages,
        });
      } catch (err) {
        send("error", { message: (err as Error).message || "知识库整理失败" });
      } finally {
        try {
          controller.close();
        } catch {
          /* 客户端已断开时 close 会抛错，忽略 */
        }
      }
    },
  });

  return new Response(stream, {
    headers: { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache, no-transform" },
  });
}

function sanitizePlan(raw: unknown): ConvertPlan {
  const root = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const pagesRaw = Array.isArray(root.pages) ? root.pages : [];
  const pages: ConvertPage[] = [];
  for (const item of pagesRaw.slice(0, 30)) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    pages.push({
      folder: safeText(obj.folder, 80),
      file: safeText(obj.file, 120),
      title: safeText(obj.title, 120),
      tags: safeStrings(obj.tags, 8),
      aliases: safeStrings(obj.aliases, 8),
      summary: safeText(obj.summary, 300),
      content: safeText(obj.content, 60_000),
    });
  }
  return { pages, index: safeText(root.index, 20_000) };
}

function buildLocalIndex(existing: Array<{ path: string; title: string }>, written: Array<{ path: string; title: string }>): string {
  const lines = ["# 知识索引", ""];
  const all = [...existing, ...written.map((page) => ({ path: page.path, title: page.title }))];
  const grouped = new Map<string, typeof all>();
  for (const page of all) {
    const folder = page.path.includes("/") ? page.path.slice(0, page.path.lastIndexOf("/")) : "根目录";
    const list = grouped.get(folder) ?? [];
    list.push(page);
    grouped.set(folder, list);
  }
  for (const [folder, pages] of [...grouped.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    lines.push(`## ${folder}`, "");
    for (const page of pages) {
      lines.push(`- [[${page.path.replace(/\.md$/i, "")}|${page.title}]]`);
    }
    lines.push("");
  }
  return lines.join("\n");
}
