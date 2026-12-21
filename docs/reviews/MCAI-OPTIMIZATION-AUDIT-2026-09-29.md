# MedicalChannelAI 项目优化审计（engineering + product）

- 日期：2026-09-29
- 基线：`feat/legal-windows-and-tianjin-coverage-20260929` @ `e3c3ff2`（PR #74 Draft）；`main` @ `6d49baa`（线上 v0.5.0）
- 方法：静态实测（代码行数/测试数/快照体积/依赖/工作流/分支）+ 关键链路精读（`web/api/_privateCore.js` today 路由、快照发布链、Vercel/GitHub Actions 双执行路径）。所有数字为当日实测，非估算（估算处已标注）。
- 结论先行：**需要优化，但不是推倒重写。** 架构与质量下限（证据优先、fail-closed、854 个 Python 测试、stdlib-only）已经明显高于同类项目；真正的结构性瓶颈集中在 5 处：① Today 接口整仓下发、② 快照单体无法扩至全国、③ 前端零自动化测试、④ 无可观测性/埋点、⑤ 双执行路径重复维护。业务上仍须服从 PR #73 报告的 Route C 验证门（G1/G2/G3）——技术优化只做"解锁验证与全国扩张"的前置项，不做提前优化。

---

## 1. 实测基线

| 项 | 实测值 |
|---|---|
| 源码文件（ts/tsx/js/py，排除 node_modules） | 337 个，共 45,096 行 |
| Python 测试 | 139 个测试文件，854 个用例（`web/pipeline`，全绿为基线） |
| 前端自动化测试 | **0**（无 `.test.*`、无 vitest/jest 配置） |
| TypeScript | `strict` + `noUnusedLocals/Parameters`，`any` 实际使用 0 处 |
| Lint/Format | 无 eslint/prettier 配置，CI 不做 lint 门禁 |
| Python 依赖 | **零第三方包**（仅标准库 urllib/html.parser 等）——供应链风险极低 |
| 前端生产依赖 | 9 个（react 19、react-router 7、postgres、@vercel/functions、lucide-react、clsx、tailwind-merge 等） |
| Vercel 函数 | 11 个端点（上限 12，**已无新增余量**） |
| 路由懒加载 | 11 页中 10 页 `React.lazy`；仅 TodayPage 急加载（有意设计） |
| 公开快照 `today-actions.public.json` | 2,676,162 B（pretty 落盘）；compact 1,726,113 B；gzip 143,014 B |
| 快照构成 | `opportunity_pool` 414 张全量卡 1,632,079 B compact（94.5%）；`cards`（今日 Top5）20,694 B，与 pool 前 5 张完全重复；`award_ledger` 26 条；`award_price_reference` 51 行/16 品类 |
| 单卡 compact 体积 | 约 4,169 B/卡 |
| 快照发布硬上限 | `MAX_SNAPSHOT_BYTES = 5 MiB`（`publish_snapshot_http.py` / `verify_snapshot_roundtrip.py`） |
| 覆盖市场 | 6 个（TJ + BJ/HE/LN/JL/HL），池 414（约 69 卡/市场） |
| 全國推算（31 省同密度） | 约 2,140 卡 ≈ **8.9 MB compact > 5 MiB 硬上限**（按当前结构必然溢出） |
| GitHub Actions | `tianjin-medical-refresh.yml` 316 行、`regional-medical-refresh.yml` 243 行、`verify.yml` 263 行（self-hosted runner `medicalchannelai-ci`） |
| 运行时编排 | `web/collector_runtime.py` 单文件 1,578 行 stage 编排（ccgp→event1..6→award→…→publish） |
| 远程分支 | **约 90 条**（含大量 `owner/*` 探针、`tmp/noop`、`ignore-this-call` 等一次性分支）；`.git` 12 MB；全 refs 提交 2,813 |
| 文档轮廓 | `docs/` 28 个 md，252 KB，不臃肿 |
| 安全头部 | 有 nosniff / Referrer-Policy / Permissions-Policy / X-Robots-Tag(noindex)；API 普遍 `Cache-Control: no-store`；已有限流（`_sharedRateLimit.js`）。**无 CSP、无 X-Frame-Options/frame-ancestors** |
| 环境文件 | `web/.env.production` **被 git 跟踪且未被 .gitignore 覆盖**（`.gitignore` 只有 `.env` / `.env.local` / `.env.*.local`）。当前内容仅 3 个公开构建变量（`VITE_BUILD_MODE` / `VITE_DEMO_DATASET` / 空的 `VITE_API_BASE_URL`），无密钥泄漏，但模式危险 |
| 可观测性 | 无 Sentry/Analytics；仅 33 处 `console.error/warn`。**付费试点漏斗完全不可见** |
| SEO/分享 | `index.html` 无 description/OG meta，全站 `noindex`（试点期有意为之，公开获客层上线前需改） |
| 无障碍 | 119 个 `<button>` 中仅 13 处 `aria-label`（图标按钮标注覆盖不足，需逐页核） |

### 本轮无法验证项（需注意）

- GitHub PAT 在会话恢复后返回 401（`GET /user` 与 PR 列表均未授权）——token 已过期/被吊销。PR #71/#73/#74 的最新状态、远程分支精确数以本地 refs 为准；本审计文档先落本地，待新 PAT 后补推。
- 前端 bundle 精确体积：`node_modules` 在沙箱恢复后被清空，本轮未重装未构建（里程碑 L 时 `npm run build` 全绿）。bundle 优化空间判断基于代码结构（懒加载已做），不给臆测数字。

---

## 2. 已经做得好、不要乱动的部分

1. **证据优先 + fail-closed 发布门**（`publish_allowed`、市场身份证明、detail 预算、编号错配丢弃）。这是本产品对付"中标即投诉、投诉即废标"环境的立身之本，任何优化不得放松。
2. **Python 零第三方依赖**。CCG​P 解析全靠标准库，供应链与版本地狱风险为零；不要为"方便"引入 requests/bs4 等，除非收益明确。
3. **路由级懒加载 + `/assets/*` immutable 缓存**。重复访问的网络成本已优化到位。
4. **854 个 Python 测试 + 工作流钉子测试**（`test_tianjin_refresh_git_data_publish`、`test_published_web_snapshot` 钉住 Actions 步骤与发布上限）。这是过去 12 个里程碑（A–L）零线上事故的根源，扩测试的思路应复制到前端（见 P0-3）。
5. **公开/私有数据分离、API `no-store`、限流、Referrer-Policy: no-referrer**——对经销商敏感数据的处置是克制的。
6. **无 TODO/FIXME 堆积**，`any` 零使用，`strict` 全开——代码卫生明显高于平均水平。

---

## 3. P0：结构性瓶颈（现在做，解锁验证与扩张）

### P0-1 Today 接口整仓下发 → 分页/筛选的 Pool API

- **证据**：`web/api/_privateCore.js` 的 `todayRoute` 每次请求都先 `personalizedOpportunityPoolForUser` 取全量池、逐卡 `decorateCardWithFollowup`，再把整个 `decoratedPool`（414 卡 ≈1.63 MB compact）塞进响应；而 Today 页面只展示 `cards = todayPool.slice(0, todayLimit)`（默认个位数）。池子页走的也是同一路由（`include_pool` 参数在 `todayRoute` 里并未被区分使用）——**Today 页每次打开都为 5 张卡下载整仓**（gzip 后约 110–140 KB，解析后内存 ~数 MB 状态）。
- **风险**：池扩到全国 ~2,140 卡时单次响应 ≈8.9 MB compact，移动端首屏直接不可用；且每次请求在服务端对全池做个性化装饰（CPU 随池线性增长）。
- **改法**：新增参数化 pool 查询 `?market=&limit=&offset=&q=`（服务端过滤+分页，仍在现有 `route=today` 或 promotion 到独立 handler，避免新增 Vercel 函数——当前 11/12 已无余量）；Today 路由只返回 `cards[count]` + 计数 + `recommendation_feedback_summary`（该摘要只需 feedback 映射的 id 集合，无需全卡）。前端 `ApiTodayActionsService` / `StaticSnapshotTodayActionsService` / `verifiedOpportunityPool` 三处同步改分页契约（与 P0-3 的契约测试一起做）。
- **成本/收益**：M（2–3 天含测试）。Today 响应 compact 1.73 MB → ~30 KB 级别；服务端装饰成本从 O(池）降为 O(页大小+反馈数）。这是全国扩张的**前置条件**，没有它 P0-2 无从谈起。

### P0-2 快照单体 → 按市场分片（shard）

- **证据**：公开快照单文件承载全部 6 市场 414 卡，compact 已 1.73 MB；发布硬上限 5 MiB。按 4,169 B/卡、69 卡/市场推算，31 省 ≈8.9 MB 必溢出；且 `cards` 与 `opportunity_pool` 前 5 卡重复下发（20 KB，当前不大，随 today_limit 增大线性膨胀）。
- **改法**：快照发布时按 `market_code` 分片（`snapshot.{market}.json` 或 DB 分行已有雏形——verified snapshot 已走 DB 发布通道，优先做"按市场分片读取"而非新造存储）；Today 只读用户偏好市场分片，Pool 页按市场筛选拉取；`cards` 改为引用 pool id 列表，前端从已加载分片水合（或服务端直接返回卡片、客户端不缓存重复）。
- **成本/收益**：M–L。分片后单市场 payload ≈290 KB compact，与市场数解耦。注意在超过 ~10 个市场前完成（与"地区偏好账号化"迁移同窗口做，属 owner 决策项）。

### P0-3 前端零测试 → 服务层契约测试（最高性价比的质量项）

- **证据**：45k 行中前端约占一半，却无任何自动化测试。里程碑 I/J/K/L 每新增一个快照字段，都要手工同步三条服务链（`ApiTodayActionsService`、`StaticSnapshotTodayActionsService`、`verifiedOpportunityPool`）+ `types/public.ts` + `_privateCore.js` 显式键列表，靠 `tsc` + 人工 SSR 冒烟兜底——这是已实际踩过两类 bug 的路径（里程碑 L 中 `_privateCore.js` 曾漏传 `notice_suppressed_*` 键，靠人工补查发现）。
- **改法**：引入 vitest（devDependency，不增生产函数），先只测三件最易回归的事：① 三条服务链对同一 fixture 快照的映射结果一致（字段齐全性契约）；② `legal_windows` / `official_notices` 等顶层 payload 不被任一服务吞掉；③ Today 排序/截断的纯函数逻辑。组件测试随后按页面补（详情页官方通知区、池子页 pill）。
- **成本/收益**：S–M（1 天搭框架 + 持续补）。本地 `npm run build`（现有 prebuild 已跑 python 测试 + tsc）挂上 vitest；CI verify 同步。预期把"新字段漏接一处"类 bug 从靠人记变为红灯拦截。

### P0-4 可观测性与产品埋点（付费验证的前置条件）

- **证据**：无错误上报、无行为分析。按 PR #73 的验证门，G1（第 2 周）/G2（第 6 周）要测"经销商是否持续打开今日卡、是否完成跟进动作"，当前系统**测不了**：只有 `console.error` 落在函数日志里，`recommendation_feedback_summary` 仅覆盖显式反馈按钮。试点客户流失时将看不到原因。
- **改法**（克制、合规）：① 错误上报：轻量自托管或 Sentry 免费档（注意脱敏：不上传卡片全文/客户名）；② 第一方事件表（已有 Neon 调用链，新增 `product_events` 表即可）：`today_viewed / card_opened / followup_created / feedback_submitted / pool_filtered` 等 6–8 个事件，与现有 followup/feedback 表同库；③ 每日运营摘要脚本（事件计数 + 数据新鲜度：池大小、快照时间、同步 report 失败数）——数据管道已有 report 落盘，补一个聚合视图即可。
- **成本/收益**：M。直接解锁 G1/G2 决策质量；也是未来信息服务收费（L2 报告/数据授权）时向客户证明覆盖与准时率的证据源。

### P0-5 安全头部与环境文件卫生（S，半天）

- `vercel.json` headers 增加：`Content-Security-Policy`（至少 `default-src 'self'; frame-ancestors 'self'; base-uri 'self'; form-action 'self'`，脚本/样式按现有 Vite 产物收紧后先用 Report-Only 灰度一周再 Enforcement）、`X-Frame-Options: SAMEORIGIN`。HSTS 由 Vercel 平台保证（确认生产响应头存在即可，无需自加亦可双写）。
- `.gitignore` 增加 `.env.production`（注意现有 tracked 文件需 `git rm --cached`），并在文档中明确"VITE_* 均为公开变量、真密钥只进 Vercel/Runner 环境变量"。
- 已登录试点应用无 frame-ancestors 时存在点击劫持面；CSP 是低成本补齐。

---

## 4. P1：维护成本与运行风险（下个迭代窗口）

### P1-1 双执行路径同构维护（过去 4 个里程碑反复付的税）

- **证据**：同一流水线有两套编排——Vercel Queue 运行时（`collector_runtime.py` 1,578 行，stage 链）与 GitHub Actions 每日回退（TJ 316 行 + 区域 243 行，步骤手工对齐），外加 `publish_*` 脚本族。里程碑 I–L 每个功能都要双写并靠钉子测试防漂移。
- **改法选项**（需 owner 拍板，与 VPS 决策绑定）：A) 以 stage manifest 为单一事实源、生成 Actions 步骤（保留双通道，消灭手工对齐）；B) 确定主通道后退役另一条（省一半维护，但失去回退冗余）。在决策前，**任何新数据源接入前先问一句：这条通道是否还要**。
- **区域 job 时间贴边**：区域最坏耗时 awards 5×150s + events 5×150s ≈25 min，与 `timeout-minutes: 25` 持平，里程碑 L 实测 events 单步 518 s 已在边缘抖动。建议 events 预算 150→120 s 或 timeout 25→30（owner 决策项，见交接 §6）。

### P1-2 God 文件拆分（机会主义，不大爆炸重构）

| 文件 | 行数 | 建议切分 |
|---|---|---|
| `web/collector_runtime.py` | 1,578 | stage 状态机 / 市场市场映射 / 发布 |
| `web/pipeline/.../ccgp_detail.py` | 1,359 | 详情页解析按站点方言拆分 |
| `web/pipeline/.../ccgp_award.py` | 1,283 | 解析 / 265 号结构校验 / 合并 |
| `web/api/ai/discover.js` | 1,179 | 路由 / 续跑 / 缓存 |
| `web/api/ai/_analyzeCore.js` | 1,011 | 抽 prompt/响应校验纯函数并单测 |
| `web/api/_privateCore.js` | 968 | today / followup / feedback 三段 |
| `DiscoveryRadarPage.tsx` | 737 | 尽早随页面迭代拆 |

规则：只在下次改动该文件时顺手拆出一个子模块并补测试，不安排专门停工重构周。

### P1-3 CI 与代码风格门禁

- `verify.yml` 跑在自托管 runner（`medicalchannelai-ci`）上：owner 机器离线 = 所有 PR 验证红灯，且外部协作者无法验证。建议拆双通道：**GitHub-hosted 快速门**（python unittest + tsc + vite build + vitest）保底；self-hosted 仅承载需要本机网络/凭据的 live-CC​GP 探针类检查（可由 `workflow_dispatch` 手动触发）。
- 引入最小 eslint（typescript-eslint 推荐集）+ prettier，接入 prebuild；当前零 lint 配置意味着风格漂移全靠自觉。

### P1-4 快照落盘形态与 git-as-database

- `web/public/data/today-actions.public.json` 以 pretty 格式 2.68 MB 落盘进 git（compact 仅 1.73 MB），每日发布 commit 产生大体积 diff 噪音、可读性为零。发布端改 compact 落盘（读取端均为 JSON.parse，无感），diff 体积立降约 35%、且单行 diff 更易在 PR 中检视。
- 中长期：数据快照现状质上是"用 git 当数据库 + 每日提交"。verified snapshot 已有 DB 发布通道（`publish_snapshot_http.py`），公开静态文件通道建议在分片改造（P0-2）时一并评估是否改为对象存储/CDN 直供，git 只留最近 N 份。当前规模（.git 12 MB）不紧急，但分片后不要再往 git 里堆更多市场文件。

### P1-5 分支与 PR 治理

- 远程分支约 90 条：大量 `owner/*-probe-*`、`ops/vercel-*-probe-*`、`tmp/noop`、`ignore-this-call` 一次性分支从未清理。建议：① 合并即删（仓库设置 auto-delete head branches）；② 历史探针分支批量删除前先打 tag 归档（如 `archive/probes-2026-09`）；③ PR #71（参数证据助手，未合）、#73（战略报告）、#74（本支）分别做去留决议——尤其 #71 与 PR #74 的"品牌×型号×参数证据表"存在衔接关系，决定了下一里程碑叠哪条基线上。
- `main` 已设部署源（`vercel.json` deploymentEnabled），但**不要**为清理而动 main 的发版节奏。

---

## 5. P2：扩张期才需要（现在只记录，不动手）

| 项 | 触发条件 | 备注 |
|---|---|---|
| Pool 页虚拟滚动/窗口化渲染 | 池 >1,500 卡或单市场卡 >500 | 当前 414 卡全量渲染尚可；分页（P0-1）先行后此项优先级下降 |
| 市场调度器预算再分配 | 市场数 >10 | 现有 150 s/市场预算 + 超时跳过机制可扩展；CCG​P 限频是硬约束，需按市场价值排序跑批 |
| 公开获客层（SEO/OG/结构化） | L0 免费层上线时 | 当前全站 noindex 是试点姿态；届时首页/品类页需独立公开层（与登录后应用分离），不要给应用页开 SEO |
| 图标按钮 aria-label 全覆盖 | 无障碍合规要求出现时 | 119 按钮 13 labels，建议随页面改版顺手补，非专项工程 |
| `vite-plugin-singlefile` 未用依赖清理 | 随时 | `vite.config.ts` 已明确弃用单文件内联（注释在册），`package.json` 仍挂着 devDependency，可删（S） |
| PROJECT 更正"保留卡片 + 事实可能已变横幅" | owner 决议 | 17 张被隐藏卡中 15 张属此类；产品语义决策非运行时长问题，倾向"保卡+横幅"但需改 3 个钉子测试（见交接 §6） |

---

## 6. 建议执行顺序（与 Route C 验证门对齐）

| 顺序 | 项 | 量级 | 解锁什么 |
|---|---|---|---|
| 0 | P0-5 安全头 + .env 卫生 | S（半天） | 试点期安全下限 |
| 1 | P0-3 前端契约测试框架 | S–M（1–2 天） | 此后每次快照字段变更有红灯兜底 |
| 2 | P0-1 Pool 分页 API + Today 瘦身 | M（2–3 天） | 今日页响应 -98%；全国扩张前提 |
| 3 | P0-4 埋点 + 错误上报 + 运营摘要 | M（2–3 天） | G1/G2 决策可测 |
| 4 | P1-1 双通道 manifest（或退役决策） | M | 结束四里程碑的双写税 |
| 5 | P1-3 hosted CI 快速门 + lint | S–M | PR 验证不再单点依赖 owner 机器 |
| 6 | P0-2 快照分片 | M–L | 市场扩至 10+ 前完成 |
| 7 | P1-5 分支/PR 清理 | S（治理决议为主） | 降低协作误操作面 |
| 8 | P1-2/P1-4 机会主义拆分与 compact 落盘 | 随迭代 | 长期维护性 |

**不建议现在做的**：整体换框架（Vite/React 19 已是主流稳妥选型）、全面重构 god 文件、提前做全国分页虚拟滚动、上手头条的"推荐概率"类功能（与产品红线冲突）。冻结范围与 PR #73 报告的 8 周计划一致：技术投入只服务于"证据质量 + 可测的试点验证 + 全国扩张不爆"三件事。

---

## 7. 不优化的代价（量化备忘）

- 不做 P0-1：Today 响应随池线性恶化，31 省时单次 ≈9 MB，移动端首屏不可用——全国化 day-one 爆炸。
- 不做 P0-3：每新增快照字段的回归发现率依赖人记三处服务链（里程碑 L 已漏一处，靠人工补查）。
- 不做 P0-4：试点 6 周后仍无法回答"客户到底用没用"，G2/生死线决策无数据。
- 不做 P1-1：新数据源接入的边际成本恒为 2 倍，且双通道漂移只要漏一次就是线上数据事故（所幸钉子测试在防）。
- 不做 P0-5：点击劫持与误提交密钥的尾部风险敞口一直开着。

---

*附：测量命令（本地复现）——`du/wc` 统计源码与快照；`python3 -m json` 量 compact/gzip 体积；`grep -rn "lazy" web/src/App.tsx` 看路由拆分；`git log --follow -- web/.env.production` 看跟踪历史；`grep -n "opportunity_pool" web/api/_privateCore.js` 看 today 路由整仓下发。*

---

## 8. 最新基线修正（同日合并 `main@b64ab257` 后，以此节为准）

本文件初版基线为分支 `e3c3ff2`。其后将 `main`（b64ab257，领先 24 提交：durable Cron/Queue 审计、same-day 恢复、TJ 医院 pre-market intents、区域每日数据刷新等）合入本分支（merge `ad30860a`，仅 `collector_runtime.py` 与快照 JSON 两处冲突，双边取并集），以下修正初版结论：

1. **P0-1 初版断言不成立（已由 `main` 解决）**：初版只读了 `_privateCore.js` 便断言"Today 整仓下发"。合并后确认 `main` 已有轻量响应层——`web/api/private.js` 对默认 Today 请求剥离 `opportunity_pool`（仅 `include_pool=1` 时全量），前端 `PilotApiTodayActionsService.fullPool` 专用通道给池子页。Today 载荷问题已解决；剩余仅：服务端仍对全池做装饰后剥离（441 卡量级开销可忽略）、池子页仍全量加载（分页/分片未做，见第 2 条）。
2. **P0-2 不变且更紧迫**：合并后池 440、Python 测试 907（+2 = 本轮安全头测试后 909）。全国扩张的分片/分页仍是硬前置，未动工。
3. **合并中发现 `main` 的真实 bug（已修）**：`ccgp_discovery.BID_TYPE_CODES` 在 `main` 上为 更正公告=6 / 终止公告=10，与 2026-09-29 实测（8=更正、12=终止；6=邀请、10=竞争磋商）矛盾——即 `main` 生产的每日事件扫描（watch 项目更正/终止）一直在搜错公告类型。合并采用本分支已实测修正的表（8/12），并把 `main` 测试 `test_daily_collector_recovery` 的期望序列由 `["6","10",…]` 改为 `["8","12",…]`（附注释）。**注意**：本 PR 合入 `main` 后，生产事件扫描将开始搜对的类型，属行为变化，需 owner 知晓确认。
4. **P0-5 已完成**（`0395cf25`）：`vercel.json` 增加 CSP（`script-src 'self'`、`frame-ancestors 'self'` 等）、`X-Frame-Options: SAMEORIGIN`、`Strict-Transport-Security`。`.env.production` 经核实为有意跟踪的公开构建选择器（`VITE_BUILD_MODE=demo` 等，无密钥），故未 untrack（避免改变部署行为），改为白名单契约测试 `test_security_headers_contract.py` 守护：任何密钥样式键或超白名单键入仓即红灯。
5. **P0-3 已完成**（`872dccb4`）：引入 vitest 4.1.12（devDependency），3 个服务契约测试钉住 API / 静态快照 / verified-pool 三链对同一夹具的字段映射一致性（`official_notices`、`legal_windows`、`notice_suppressed_*`、`award_ledger`），冻结时间于快照时代保证确定性；接入 `run-prebuild.mjs`（`--omit=dev` 环境打印 SKIP 不拦截，full CI 的 `npm run build` 为门禁）。首轮运行即证伪一处疑似丢字段（实为静态链 rerank 改变卡片顺序，测试改为按 id 定位）。
6. **验证**：Node 24（CI 同版本）下 `npm run build` PASS——909 Python 测试 + 3 vitest + 全部 prebuild check + tsc + vite（主 bundle 363 KB / gzip 117 KB，懒加载分片正常）。本机 Node 20 会因 `main` 新增 `check-runtime-status.mjs` 直接 import `.ts`（依赖 Node ≥22 类型剥离）而失败，属预存环境差异，非本次引入。
7. **其余 P1/P2 结论不变**（双执行路径、god 文件——合并后 `collector_runtime.py` 已达 1,965 行、CI 结构、分支治理）。另注意：PR #77（`fix/pr74-evidence-boundaries-20261003`，137 文件 +32k 行）是基于本支内容的大分叉草案，与本支在 types/services 上必然冲突，其去留需 owner 先决，本支不主动合入。

---

## 9. P0-4 地基已落地（埋点），聚合与错误上报待续

- 后端：`private_product_events` 表（schema 版本已升至 `2026-09-29-product-events-v1`——注意 `ensurePrivateSchema` 有版本门禁，不升版本存量库不会建新表）；`POST /api/events`（`route=product-event`）批量接收（≤20/批），事件名与属性键双白名单、属性仅存原语 ≤64 字符、`opportunity_id` 限 `[A-Za-z0-9:_-]{1,128}`，DB 层另有 CHECK 约束兜底。
- 前端：`src/services/productEvents.ts` 队列 + 600ms 防抖批刷 + `sendBeacon`/`keepalive fetch` 双通道 + pagehide 刷新；失败静默丢弃。埋点四点：`today_viewed`（TodayPage 首挂载）、`opportunity_viewed`（详情页，带 market_code/有无法定窗口/有无官方通知布尔）、`followup_updated`（Pilot 服务更新跟进后）、`feedback_submitted`（推荐反馈保存后）。仅 API（pilot）模式上报，静态演示模式不报。
- 三方白名单（DB CHECK / 服务端 / 客户端）由 `test_product_events_contract.py` 钉住同步；客户端批处理/脱敏/静默失败由 vitest 覆盖（`productEvents.test.ts`，前端测试总数 6）。
- 未做：事件聚合视图/运营摘要脚本（数据已落库，下一步）、前端错误上报（脱敏接入）、静态演示模式行为统计。G1/G2 决策下一步应先补聚合（见交接会话 6 的候选方向）。

---

## 10. P0-4 下半完成：运营聚合脚本 + 前端错误上报

- **运营聚合**：`web/scripts/operations-summary.mjs`（`npm run ops:summary`，需 `DATABASE_URL`/`POSTGRES_URL`，无库时 exit 2 并明示）输出单份 JSON：近 N 天按事件计数与 distinct 用户、近 14 天逐日量、today→view→followup/feedback 漏斗（distinct 用户口径）、已查看卡的法定窗口/官方通知覆盖分布、Top10 客户端错误（错误名×路径×build），并附快照新鲜度（snapshot_as_of、池量、分市场计数、中标台账/压制项目数）。全部聚合在 SQL 内完成（契约测试钉住：含 `count(distinct user_id)`、文本中不得出现逐行标识符列、不得按用户分组）。尚未接定时任务——owner 本地或后续 workflow_dispatch 运行均可。
- **错误上报**：新增 `client_error` 事件（属性限 `error_name`/`error_message`≤200/`path`≤128/`build`/`source`，服务端按 key 分级限长），前端 `errorReporting.ts` 全局监听 `error`/`unhandledrejection`（`main.tsx` 注册），消息经脱敏（URL→`[url]`、长标识→`[id]`、去空白截断）且不含堆栈，相同签名 60 秒去重。DB 侧因 v1 表已有四值 CHECK，schema 升至 `v2-client-errors` 并追加 `DROP/ADD CONSTRAINT` 就地放宽（存量行仍合法）；三方白名单同步由契约测试扩展钉住。单测：脱敏、去重窗口（vitest +4，前端测试共 10）。
- 验证：Python 915 OK · vitest 10 OK · Node 24 `npm run build` PASS。

---

## 11. 运营摘要自动化已接（P0-4 收尾）

- 新增 `.github/workflows/operations-summary.yml`：每周一 09:00（Asia/Shanghai）定时 + `workflow_dispatch` 手动（窗口天数可调）；`ubuntu-latest` + Node 24 + `npm ci --omit=dev`（仅需 postgres 客户端）；注入仓库 secret `DATABASE_URL`（owner 一次性设置，建议 Neon 只读角色连接串）；产出 JSON+Markdown 落到运行 Summary 页与 artifacts（90 天）。
- 脚本重构：DB 入口移至 `invokedDirectly` 守卫后，纯函数 `summarizeSnapshotFile` / `buildMarkdownSummary` 可被单测直接导入（`web/scripts/__tests__/operationsSummary.test.ts`，前端测试 10→14）；JSON 形状与 SQL 口径不变，Markdown 与 JSON 同源生成。工作流由 `test_operations_summary_contract.py` 钉住关键要素（cron、secret 引用、artifact、Step Summary）。
- 运行手册：`docs/ops/OPERATIONS_SUMMARY.md`（含 secret 设置步骤与报表读法）。未设置 secret 时工作流以 exit 2 + 明确文案失败，属预期提示。

---

## 12. P0-2 第一阶段已落地：Pool 服务端分页；第二阶段（分片）设计待触发

**第一阶段（已完成）**：池子页不再全量下载 440 卡后本地筛选。

- 服务端：新增纯函数模块 `web/api/_poolPagination.js`（解析/校验/过滤/分页）。激活契约：仅当 `include_pool=1` 且带 `limit/offset/markets/q/window` 任一参数时生效（默认 limit 100、上限 500，非法参数 400 `POOL_PAGINATION_*`）；无参数时行为与旧版完全一致（全量 + `pool_total`）。-light Today 路径（`api/private.js`）不受影响：其汇总仍基于全池计算，分页只作用于 `include_pool=1` 响应。`cards`（今日 Top-N）与反馈汇总的计算路径未变。
- 筛选语义与旧客户端一致：市场多选（`markets=BJ,HE`）、窗口（`OPEN` 排除 LATE_WINDOW 与 pre-market、`PRE_MARKET_SIGNAL` 按 recommendation_mode 或 lifecycle、`LATE_WINDOW`）、文本搜索（项目/医院/科室/产品名、品类、规格）。服务端镜像了前端工具（含 `lifecycle_stage`/`lifecycle_state` 双键容错与 `products`/`product_items` 双形态）。
- 客户端：`src/utils/poolFilters.ts` 为同语义镜像，供静态快照与 verified-pool 两条已全量加载的路径本地分页；`ApiTodayActionsService` 把 `options.pool` 拼进同一次 `/today` 请求（不增加请求数，预算检查已同步更新）；池子页改为页大小 100 的"加载更多"累积模式（过滤变化 300ms 防抖后重置第一页、请求序号防竞态、按 id 去重），计数显示 `已显示 X / pool_total`。两处旧 UI 契约检查（mobile-first / pre-market-signal）已改钉新位置；三处 Python 字符串钉子（today_light / followed_scaling / today_feedback_attention）同步更新。
- 测试：新增 `poolPagination.test.ts` 14 例（服务端/客户端双向 parity + 参数校验），服务契约测试 +3（Api 参数透传、静态本地分页、verified-pool 分页），前端共 31；Python 917 全绿，Node 24 构建 PASS。
- 效果：API 模式池子页首屏从整池响应降为单页 100 条；筛选（市场/搜索/窗口）由服务端对全池执行，结果正确性与旧版一致；静态演示模式的快照文件仍整包加载（分片见下）。

**第二阶段（分片，未做；触发条件：市场 >10 或池 >1,500 或快照 >3.5 MB）**：

- 发布侧：`combine_snapshots` 之后按 `market_code` 切出每市场快照分片（JSON 文件与 verified-snapshot DB 并行），单体大文件仅保留兼容期；
- 静态客户端：按用户已选市场只加载对应分片（`verifiedSnapshotClient` 按市场 URL），Today 静态模式只读其默认市场分片；
- API 模式天然受益于 DB 分片后免于整包快照反序列化（`loadVerifiedSnapshot` 按市场取行）；
- 注意：切换期需双写双读对账 + 发布钉子测试同步更新，建议与"地区偏好账号化"迁移同窗口施工，避免两次动快照格式。

## 13. 前端测试扩面 + ESLint 门禁（2026-09-29，提交 3e0a42c9）

- **法定窗口测试**：`src/utils/__tests__/legalWindows.test.ts`（19 例：工作日历规范化、isWorkingDay、workingDaysRemaining 含节假日/调休补班/无效日期键、refresh 的 OPEN/CLOSED 与锚点不变性、primary/summary 三种标题、estimateOnly 标志）；`scripts/__tests__/legalWindowsParity.test.ts`（9 例：浏览器端与服务端双生实现的 4 种日历 × 距到期跨度 parity）。附带硬化：客户端 `normalizeWorkingCalendar` 增加非字符串条目过滤，与服务端双生实现对齐。vitest 共 59 例/7 文件全过。
- **ESLint**：flat config（`web/eslint.config.js`），recommended 集 + react-hooks（rules-of-hooks error、exhaustive-deps warn），src 浏览器全局/API 脚本 Node 全局分段；`npm run lint` + prebuild 同款守卫式接入（生产-only 安装 SKIP 且明示，完整 CI 失败即拦截）。首轮 30 错清零，过程中实修：preserve-caught-error ×4、删除 3 处真死代码（`retryDelay`、重复死 `snapshotAsOf`、未用 import）、2 处无用赋值、2 处豁免注释。
- **教训（正则字符类）**：5 处 normalize 正则的 `\[`→`[` 编辑（ESLint --fix 建议）会使 `\]` 后的 `]` 提前闭合字符类、后续字符变字面量，静默改变归一化语义——prebuild 的采购意向后续检查第一时间拦截（successor 配对变空）。最终解法为成员重排 `【】\][`，并对 5 个文件逐一以 HEAD 版本样本做等价性验证；`\/` 在字符类内的转义为语法必需，ESLint 报 useless-escape 属误报，以行内 disable 注释豁免。结论：今后对正则字符类禁用 `--fix` 自动改写，必须跑对应行为检查。
- **剩余**：typecheck 仍只靠 build 链 tsc（未单独设门禁命令）；coverage 未启用；Python 侧测试仍为全量 917。建议顺序见 §12 末尾与 handoff 会话 10。
