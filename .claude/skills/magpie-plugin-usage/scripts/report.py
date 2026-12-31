#!/usr/bin/env python3
"""Magpie 插件（Discover）使用数据报告 —— magpie-plugin-usage skill 配套脚本。

用法（在仓库根目录）：
  python3 .claude/skills/magpie-plugin-usage/scripts/report.py                当前仓库对应插件
  python3 .claude/skills/magpie-plugin-usage/scripts/report.py <key或名称>     指定插件（精确键或子串）

完成「curl 拉取 → 定位键 → 排名/邻近/同名分组 → 条形图 → 按 SKILL 模板打印」，
只输出到 stdout，不写任何文件。
"""
import datetime
import json
import re
import subprocess
import sys

URL = 'https://usemagpie.ai/api/plugins/stats'
STOP = {'magpie', 'enhanced', 'plugin', 'plugins'}  # 同名/分支分词时忽略的词
NAME_MAX = 46  # 名称列截断长度


def sh(*args):
    return subprocess.run(args, capture_output=True, text=True, check=True).stdout


def fetch_plugins():
    err = None
    for _ in range(2):  # 网络抖动重试一次
        try:
            return json.loads(sh('curl', '-s', '--max-time', '20', URL))['plugins']
        except Exception as e:  # noqa: BLE001
            err = e
    sys.exit(f'拉取失败：{err}')


def repo_from_origin():
    """当前仓库的 (owner, repo)；不在 GitHub 仓库或命令失败时返回 None。"""
    try:
        origin = sh('git', 'remote', 'get-url', 'origin').strip()
    except Exception:  # noqa: BLE001
        return None
    m = re.search(r'github\.com[:/]([^/]+)/(.+?)(?:\.git)?/?$', origin)
    return (m.group(1), m.group(2)) if m else None


def candidates(p, needle):
    needle = needle.lower()
    return sorted([k for k in p if needle in k.lower()],
                  key=lambda k: (-p[k].get('users', 0), k))


def resolve_key(p, arg):
    """返回 (key, 当前仓库的键或 None)。"""
    r = repo_from_origin()
    repo_key = f'github:{r[0]}/{r[1]}' if r else None
    if arg:
        if arg in p:
            return arg, repo_key
        cands = candidates(p, arg)
    else:
        if repo_key in p:
            return repo_key, repo_key
        if not repo_key:
            sys.exit('无法确定当前仓库的 GitHub 键，请传入插件 key 或名称')
        cands = candidates(p, r[1])
    if len(cands) == 1:
        return cands[0], repo_key
    if not cands:
        sys.exit('未收录（Discover 无此插件）')
    lines = '\n'.join(f'  {k}  users={p[k].get("users", 0)}' for k in cands[:15])
    sys.exit(f'命中多个候选，请选定精确键后重跑：\n{lines}')


def display_name(key, repo_key):
    if repo_key and key == repo_key:
        try:
            m = re.search(r'name:\s*"([^"]+)"', open('agent.js', encoding='utf-8').read())
            if m:
                return m.group(1)
        except OSError:
            pass
    return key.split('/', 1)[1] if key.startswith('github:') else key


def pct(a, b):
    return a / b * 100 if b else 0.0


def bar(v, mx, n=22):
    filled = round(n * v / mx) if mx else 0
    return '█' * filled + '░' * (n - filled)


def short_name(k):
    s = k[7:] if k.startswith('github:') else k
    return s if len(s) <= NAME_MAX else s[:NAME_MAX] + '…'


def stems(k):
    words = k.split('/', 1)[1].split('-') if '/' in k else k.split('-')
    return {w.lower() for w in words if w and w.lower() not in STOP}


def main():
    p = fetch_plugins()
    arg = sys.argv[1] if len(sys.argv) > 1 else ''
    key, repo_key = resolve_key(p, arg)
    u = lambda k: p[k].get('users', 0)
    c = p[key]
    users, new, likes = u(key), c.get('new', 0) or 0, c.get('likes', 0) or 0

    ordered = sorted([k for k in p if u(k) > 0], key=lambda k: (-u(k), k))
    rank, total = ordered.index(key) + 1, len(p)
    is_gh = key.startswith('github:')
    gh = [k for k in p if k.startswith('github:')]
    gh_rank = None
    if is_gh:
        gh_rank = [k for k in ordered if k.startswith('github:')].index(key) + 1

    i = ordered.index(key)
    start = max(0, i - 3)
    near = ordered[start: i + 4]

    similar = []
    if is_gh:
        cs = stems(key)
        similar = sorted([k for k in gh if len(stems(k) & cs) >= 2],
                         key=lambda k: (-u(k), k))

    ts = datetime.datetime.now(
        datetime.timezone(datetime.timedelta(hours=8))).strftime('%Y-%m-%d %H:%M')

    out = ['## Magpie 插件使用数据', '',
           f'**{display_name(key, repo_key)}** · `{key}`', '',
           f'*{ts}（UTC+8）· 近 7 天滚动窗口 · 实时拉取*', '',
           '| 指标 | 数值 |', '|---|---:|',
           f'| 近 7 天活跃电脑 | **{users}** |',
           f'| 近 7 天新用户 | **{new}**（占 {pct(new, users):.1f}%） |',
           f'| 点赞 | {likes} |',
           f'| 全站排名 | **#{rank}** / {total}（前 {pct(rank, total):.1f}%，超过 {pct(total - rank, total):.1f}%） |']
    if is_gh:
        out.append(f'| GitHub 仓库类排名 | **#{gh_rank}** / {len(gh)}（前 {pct(gh_rank, len(gh)):.1f}%） |')
    else:
        out.append('| GitHub 仓库类排名 | — |')
    out += ['', '### 新用户构成', '```text',
            f'新用户  {new}  {bar(new, users, 28)}  {pct(new, users):.1f}%',
            f'老用户  {users - new}  {bar(users - new, users, 28)}  {pct(users - new, users):.1f}%',
            '```', '', '### 排名邻近 · 近 7 天活跃电脑', '```text']
    nmax = max(u(k) for k in near)
    for off, k in enumerate(near):
        mark = '  [◀ 本插件]' if k == key else ''
        out.append(f' #{start + 1 + off}  {short_name(k)}  {u(k)}  {bar(u(k), nmax)}{mark}')
    out += ['```', '', '### 同名 / 分支仓库', '```text']
    if similar:
        smax = max(u(k) for k in similar)
        for k in similar:
            mark = '  [◀ 本插件]' if k == key else ''
            out.append(f' {short_name(k)}  {u(k)}  {bar(u(k), smax)}{mark}')
    else:
        out.append(' —')
    out += ['```', '',
            '> `users` 近 7 天上报的电脑数（非下载量）· `new` 其中近 7 天首次出现 · `likes` 社区点赞。',
            '> 接口：`stats.PluginCounts` → `GET https://usemagpie.ai/api/plugins/stats`（Magpie `internal/stats/plugins.go:86`）；仅统计 Discover 收录的公开插件，本地目录安装不上报。']
    print('\n'.join(out))


if __name__ == '__main__':
    main()
