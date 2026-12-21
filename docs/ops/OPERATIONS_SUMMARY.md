# 运营摘要（Operations Summary）运行手册

对应优化审计 P0-4 的自动化部分：把 `web/scripts/operations-summary.mjs`
的聚合结果按周自动生成，支撑试点验证门（G1/G2）的复盘决策。

## 它产出什么

一份只含聚合数字的 JSON（+ 同内容 Markdown）：

- 近 N 天各产品事件的次数与 distinct 用户数（`today_viewed` /
  `opportunity_viewed` / `followup_updated` / `feedback_submitted` /
  `client_error`）；
- 漏斗（distinct 用户）：打开今日页 → 查看商机详情 → 跟进/反馈动作，含转化率；
- 已查看卡片中「有法定质疑窗口」「有官方更正/终止通知」的分布；
- Top 10 客户端错误（错误名 × 路径 × 构建版本）；
- 公开快照新鲜度：生成时间、商机池总量与分市场计数、中标台账/已退役/
  通知压制项目数。

隐私口径：所有统计在 SQL 内聚合（`count(distinct user_id)` 等），脚本
不读取逐用户、逐商机明细，契约测试
（`web/pipeline/tests/test_operations_summary_contract.py`）钉住这一点。

## 触发方式

工作流：`.github/workflows/operations-summary.yml`

- **定时**：每周一 09:00（Asia/Shanghai）自动运行，窗口 28 天；
- **手动**：Actions 页 → `Operations Summary` → `Run workflow`，
  可改窗口天数（如 `7` 看周报、`90` 看季度）。

产出落点：该次运行的 **Summary 页**（Markdown 表格）+ **artifacts**
（`operations-summary.json` / `.md`，保留 90 天）。

## 前置条件（owner 一次性设置）

仓库 Settings → Secrets and variables → Actions → 新建 secret：

| Secret 名 | 值 | 说明 |
| --- | --- | --- |
| `DATABASE_URL` | pilot Neon 连接串 | 脚本只执行 SELECT 聚合；建议在 Neon 控制台建只读角色后使用其连接串，最小权限 |

未设置时工作流会失败并输出
`DATABASE_URL_OR_POSTGRES_URL_REQUIRED`——这是预期的人工提示，不是程序错误。

## 本地手动跑（等价）

```bash
cd web
DATABASE_URL=postgres://... npm run ops:summary -- --days=28 --out=/tmp/summary.json
```

## 怎么读

- 漏斗 `view_rate`（看详情用户 / 今日页用户）与 `action_rate`
  （跟进或反馈用户 / 今日页用户）是 G1/G2 的核心观察量；
- `client_error` Top 表若出现某构建版本集中报错，先对版本再定位页面；
- 快照 `snapshot_as_of` 与池量持续停滞 = 数据管道问题，先看采集状态而非本报表。
