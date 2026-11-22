# skills-ext — 拓展技能目录

把用户新增的技能放在本目录，每个技能一个子目录，含 `SKILL.md`（格式与内置技能一致）：

```
skills-ext/
  my-skill/
    SKILL.md        # frontmatter(name/description) + 执行指令
```

保存后到「系统设置 → 技能 → 拓展」点「重新扫描」，即可通过 `/skill:<名称>` 调用；
Pi Agent 通道与 Web 编排的提示词加载器都会自动加载本目录。
