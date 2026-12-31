---
name: magpie-plugin-usage
description: 查询 Magpie 插件（Discover）使用数据并输出美化 Markdown 报告：近 7 天活跃电脑数、新用户数、点赞、全站排名、GitHub 仓库类排名、排名邻近与同名/分支仓库对比。用户询问某个 Magpie 插件（或当前仓库对应插件）的使用量、用户数、排名、热度时使用，直接输出在会话里。
---

# Magpie 插件使用数据

## 数据源

- 接口：`GET https://usemagpie.ai/api/plugins/stats`（Magpie `internal/stats/plugins.go:86` `stats.PluginCounts`）
- 用 `curl` 拉取（Python `urllib` 在本机可能证书校验失败）。
- 结构：`{ "plugins": { "<key>": { "users", "new", "likes" } }, "servers": {...} }`，只取 `plugins`。
- 键：GitHub 插件为 `github:<owner>/<repo>`（当前仓库取 `git remote get-url origin`），npm 插件为包名。
- 字段（7 天滚动窗口，Magpie 每日匿名上报）：`users` 近 7 天上报的电脑数（非下载量）；`new` 其中近 7 天首次出现的电脑数；`likes` 点赞数（缺失按 0）。
- 仅统计 Discover 收录的公开插件；本地目录安装、私有仓库不上报。精确键未命中时，用仓库名做大小写不敏感子串匹配找候选，仍无则说明未收录。

## 数据处理

1. **指标**：`users`、`new`、`likes`；新用户占比 = `new / users`。
2. **排名**：`plugins` 中 `users > 0` 的条目按 `users` 降序（同数按 key 升序），当前条目序号即全站排名，分母为 `plugins` 总条目数；`github:` 开头条目同法单独排名。
3. **排名邻近**：全站排序中当前条目前后各 3 名（含自己共 7 行）。
4. **同名/分支**：`github:` 键的仓库名去掉 `magpie`/`enhanced`/`plugin`/`plugins` 后按 `-` 分词，与当前仓库词干集合重合 ≥ 2 个词的条目。
5. **条形图**：22 格 `█`/`░`，按组内最大 `users` 等比取整（`round`）；新用户构成用 28 格。名称超过 46 列截断加 `…`。

## 输出模板

直接输出在会话回复里，不生成 HTML/文件、不改动数字：

````markdown
## Magpie 插件使用数据

**<显示名>** · `<key>`

*<YYYY-MM-DD HH:MM>（UTC+8）· 近 7 天滚动窗口 · 实时拉取*

| 指标 | 数值 |
|---|---:|
| 近 7 天活跃电脑 | **<users>** |
| 近 7 天新用户 | **<new>**（占 <x.x>%） |
| 点赞 | <likes> |
| 全站排名 | **#<rank>** / <total>（前 <x.x>%，超过 <x.x>%） |
| GitHub 仓库类排名 | **#<rank>** / <total>（前 <x.x>%） |

### 新用户构成
```text
新用户  <new>  <28格条形>  <x.x>%
老用户  <users-new>  <28格条形>  <x.x>%
```

### 排名邻近 · 近 7 天活跃电脑
```text
 #<rank>  <名称>  <users>  <22格条形>  [◀ 本插件]
```

### 同名 / 分支仓库
```text
 <名称>  <users>  <22格条形>  [◀ 本插件]
```

> `users` 近 7 天上报的电脑数（非下载量）· `new` 其中近 7 天首次出现 · `likes` 社区点赞。
> 接口：`stats.PluginCounts` → `GET https://usemagpie.ai/api/plugins/stats`（Magpie `internal/stats/plugins.go:86`）；仅统计 Discover 收录的公开插件，本地目录安装不上报。
````

可在报告前后加 1–3 句简短解读，其余保持模板即可。
