// 本地文件夹选择（macOS Finder）与知识库载体文件创建。
// 仅使用 Node 内置能力：osascript 打开原生「选择文件夹」对话框（对话框内可新建文件夹），
// 不引入任何第三方依赖；非 macOS 环境由调用方给出明确错误。

import { execFile } from "node:child_process";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** 知识库载体文件名：初始化（CLAUDE.md / README.md 规则生成）的落点。 */
export const KB_CARRIER_FILE = "README.md";

/** 打开 macOS Finder 的「选择文件夹」对话框，返回所选文件夹的绝对路径；取消时抛出「已取消选择」。 */
export async function pickFolderNative(): Promise<string> {
  if (process.platform !== "darwin") {
    throw new Error("当前系统不支持原生文件夹选择器（仅 macOS）");
  }
  const script = 'POSIX path of (choose folder with prompt "选择知识库文件夹（可在对话框内新建文件夹）")';
  try {
    const { stdout } = await execFileAsync("osascript", ["-e", script], { timeout: 10 * 60_000 });
    const path = stdout.trim();
    if (!path) throw new Error("未获取到所选文件夹");
    return path;
  } catch (err) {
    const raw = String((err as { stderr?: string }).stderr ?? (err as Error).message ?? err ?? "");
    if (raw.includes("-128") || /user canceled/i.test(raw)) throw new Error("已取消选择");
    throw new Error(`无法打开文件夹选择器：${raw.trim().slice(0, 120) || "未知错误"}`);
  }
}

/**
 * 确保知识库载体文件存在：空目录时写入最小 README.md 模板；
 * 目录已有内容时不动，避免覆盖用户资料。返回创建的文件名，未创建返回 null。
 */
export function ensureKbCarrierFile(dir: string, name: string): string | null {
  const target = join(dir, KB_CARRIER_FILE);
  if (existsSync(target)) return null;
  const hasContent = readdirSync(dir).some((entry) => !entry.startsWith("."));
  if (hasContent) return null;
  writeFileSync(
    target,
    `# ${name}\n\n该目录已作为「${name}」知识库的载体；后续初始化将在这里生成 CLAUDE.md 与 README.md 规则与索引。\n`,
    "utf8",
  );
  return KB_CARRIER_FILE;
}
