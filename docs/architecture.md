# 系统架构

> 面向想快速理解 VeloTradeX 内部结构的读者（用户 / 二次开发 / 运维）。
> 只想跑起来，请看 [README](../README.md)；想动手改代码，请看 [CONTRIBUTING](../CONTRIBUTING.md)。

![架构流程示意](assets/architecture.svg)

> 对外简版：`architecture.svg` / `architecture.png`（2360×700），只保留主干链路，不含具体通道与模块名。
> 工程细节版：[architecture-detail.svg](assets/architecture-detail.svg)（含各通道、公共行情与数据层）。

---

## 1. 一张图看懂

系统本质上是**一条单向流水线**：外部信号进来，订单出去，全过程留痕。

| 阶段 | 做什么 | 代码位置 |
| --- | --- | --- |
| ① 信号源 | 你自己的频道 / 脚本 / 服务向 Redis 投递 JSON | 系统外部 |
| ② 消息总线 | Redis **Pub/Sub**，默认频道 `discord:msg`（`REDIS_MSG_CHANNEL`） | `src/services/RedisService.ts` |
| ③-1 信号路由 | 按 `channel_id` 匹配启用中的路由，得到解析器、交易所实例与风控参数 | `src/services/RoutingService.ts`、`src/models/SignalRoute.ts` |
| ③-2 信号解析 | 7 个解析器把文本 / 图片 / 自然语言转成结构化策略 | `src/services/parsers/` |
| ③-3 风控与幂等 | 白名单、反向开仓防护、仓位校验、策略去重、入场点选择 | `src/services/OrderPreCheck.ts`、`StrategyDeduplicationService.ts`、`EntrySelection.ts` |
| ③-4 交易执行 | 开仓 / 平仓 / 改单 / 撤单，事务化落库 | `src/services/TradeExecutor.ts`、`src/services/executor/` |
| ③-5 保护与自愈 | 止盈止损管线、软止损、断线重连对账、启动恢复 | `src/services/Protection*.ts`、`StartupRecoveryService.ts` |
| ④ 交易所 / 撮合 | Gate 永续、Gate TradFi、Lighter、虚拟交易所 | `src/services/exchanges/` |
| ⑤ 数据 · 面板 · 通知 | SQLite 持久化、Vue 3 管理面板、审计与 Trace、Webhook | `src/models/`、`admin-web/`、`WebhookService.ts` |

一句话概括调用链：

```
Redis 消息
  └─ channelMessageHandler        取路由 + 抓收讯时价格快照
      └─ strategyProcessor        按解析器分组并行解析
          └─ routeExecution       逐路由：AI 增强 → 白名单 → 风控 → 去重 → 执行
              └─ TradeExecutor    execute / open / close / update
                  └─ Exchange     WS 下单 + REST 保护单
```

---

## 2. 关键设计取舍

- **插件化解析器**：所有解析器实现同一个 `IStrategyParser` 接口。接入一个新信号源 = 新增一个解析器并注册，执行与风控主流程完全不用改。
- **三种解析方式并存**：程序文本（零成本、可复现）、AI 文本（容忍措辞与多语言）、AI 视觉（识别图表截图）。同一路由可再叠加 `aiMode` 做增强。
- **解析与执行解耦**：一条消息可以命中多条路由，每个路由独立决定用哪个解析器、发往哪个交易所实例、用什么风控参数——所以「一个信号源、多个账户、不同杠杆」是原生支持的。
- **混合通道**：开仓走私有 WebSocket 抢速度，止盈止损走 REST 求稳定；两条链路都有重试与对账，断线后自动重建。
- **虚拟交易所优先**：`virtual_gate` / `virtual_gate_tradfi` 用真实行情 + 本地撮合，执行与风控走同一套管线，适合长期验证而不烧钱。
- **可观测性内建**：每条消息生成 Trace ID，贯穿「原始信号 → 解析结果 → 订单 → 持仓 → 审计」，这也是事后核对与排障的主要入口。

---

## 3. 可编辑的 Mermaid 源码

上面的 SVG 是精修版；下面的 Mermaid 是同一张图的**可维护版本**，改结构时改这里，再重新导图即可。

```mermaid
flowchart LR
    subgraph SRC["① 信号源"]
        direction TB
        A1["交易信号频道<br/>Telegram / Discord"]
        A2["自有策略程序<br/>脚本 / 量化 / 机器人"]
        A3["HTTP 投递<br/>POST /api/message/send"]
    end

    subgraph BUS["② 消息总线"]
        B["Redis Pub/Sub<br/>channel: discord:msg"]
    end

    subgraph VTX["③ VeloTradeX 执行引擎"]
        direction TB
        C1["信号路由<br/>channel_id → 解析器 / 交易所 / 白名单"]
        C2["信号解析<br/>程序文本 / AI 文本 / AI 视觉"]
        C3["风控与幂等<br/>去重 · 仓位校验 · 反向开仓防护"]
        C4["交易执行<br/>WS 毫秒下单 + REST 止盈止损"]
        C5["保护与自愈<br/>止盈止损管线 · 重连对账 · 启动恢复"]
        C1 --> C2 --> C3 --> C4 --> C5
    end

    subgraph EXC["④ 交易所 / 撮合"]
        direction TB
        D1["Gate.io 永续"]
        D2["Gate TradFi（CFD）"]
        D3["Lighter（zk L2 DEX）"]
        D4["虚拟交易所 virtual_*"]
    end

    subgraph OBS["⑤ 数据 · 面板 · 通知"]
        direction TB
        E1["SQLite 数据层"]
        E2["Vue 3 管理面板"]
        E3["审计与全链路 Trace"]
        E4["Webhook 通知"]
    end

    A1 --> B
    A2 --> B
    A3 --> B
    B --> C1
    C4 --> D1
    C4 --> D2
    C4 --> D3
    C4 --> D4
    D1 -. 成交回报 .-> C5
    D2 -. 成交回报 .-> C5
    D3 -. 成交回报 .-> C5
    D4 -. 成交回报 .-> C5
    C5 --> E1
    C5 --> E3
    E1 --> E2
    E3 --> E4
```

> 与代码保持一致的两点细节：公共行情（Gate WS / TradFi Ticker）同时驱动虚拟撮合与保护单触发；
> 管理面板下发的路由与风控配置在运行时由 `RoutingService` / `ParserConfigService` 重新加载。

---

## 4. 从这里继续

- 信号格式与投递方式：[signal-input.md](signal-input.md)
- 本地开发、环境变量与部署：[DEVELOPMENT.md](DEVELOPMENT.md)
- 新增解析器 / 新增交易所的扩展约定：[CONTRIBUTING.md](../CONTRIBUTING.md)
