# Perf Harness

> Enable agents to control and analyze perf data — 让 AI Agent 看得见、动得了性能分析工具。
> 目前支持 **Perfetto**；flamegraph、simpleperf 等数据源将在后续版本加入（见[路线图](#路线图)）。

浏览器单页分屏：左侧 Perfetto UI（同源 iframe），右侧 pi 原生终端（和命令行里用 pi 一模一样）。在右侧对话，Agent 就能驱动左侧界面钉轨道、框选、缩放、打标记。

## 特性

- **Agent 全控 Perfetto**：17 个 `perfetto_*` 工具——状态感知、只读 SQL、轨道定位、pin/select/zoom/marker，写操作后读回验证（`verified` / `retryable` / `unknown` 三态结局）
- **pi 原生终端**：斜杠命令、模型切换、快捷键全部保留；perfetto 工具输出默认折叠 3 行，**Ctrl+O** 展开
- **trace tab 条**：点击热切换、`+` 本地上传（流式，大小文件均可）、↻ 重扫目录
- **网页设置**：顶栏 ⚙ 配置 provider / API key / model，保存即生效（自动重启右侧 pi）

## 快速开始

```bash
npm install
./setup.sh        # 下载 Perfetto UI 预构建包（只需一次）
node server.mjs   # 打开 http://127.0.0.1:8033/
```

首次使用点右上角 **⚙ 设置** 填入 provider 和 API key（写入 `perf-harness.config.json`；该文件明文保存 key，已加入 .gitignore，请勿提交）。

依赖：Node.js、Chrome（测试用）、可用的 pi 模型服务（Kimi / OpenAI / Anthropic 等）。

## 使用

右侧终端就是命令行里的 pi，直接说人话即可，例如：

- 「列出所有轨道，把主线程钉到最上面」
- 「查一下超过 16ms 的 slice，放大到最长的那个」
- 「在这个时间点打个标记」

操作细节：

- 选择文本 **Shift+拖拽**，复制 **Ctrl+Shift+C**，粘贴 **Ctrl+Shift+V**（Ctrl+C 保留为 pi 的中断键）
- 分割条拖动调宽，**双击复位**；URL 参数 `?trace=/traces/xxx.pftrace` 指定 trace，`?trace=none` 不自动加载
- 多开页面时命令队列由单页面消费（10 秒心跳租约），其余页面 standby 自动递补

## 路线图

- [x] Perfetto（trace 加载、状态感知、SQL 查询、界面操作）
- [ ] flamegraph（火焰图数据源）
- [ ] simpleperf（Android simpleperf 数据）

## 架构

```
浏览器单页 ┌──────────────┬───────────────────┐
          │ Perfetto UI  │ pi CLI（node-pty） │
          │  (iframe)    │ xterm ◄──WebSocket──┤
          └──────┬───────┴─────────┬──────────┘
                 │ 命令队列（10s 租约心跳）
        server.mjs ◄── extension/perfetto-tools.ts（LLM 工具调用）
```

`server.mjs` 提供静态资源、命令队列和 PTY 桥接；`harness/perfetto-controller.js` 注入 iframe 读状态、执行动作；`extension/perfetto-tools.ts` 把能力暴露为 LLM 工具。

## 测试

```bash
node test/e2e.mjs             # 控制器全部 action 回执
node test/e2e-terminal.mjs    # pi 终端（需 8033 已启动 server）
node test/e2e-trace-tabs.mjs  # trace tab 切换/上传
node test/e2e-settings.mjs    # 设置 API + PTY 参数
node test/e2e-settings-ui.mjs # 设置弹窗
node test/e2e-ime.mjs         # 中文 IME 组合不顶偏界面
```

除 `e2e-terminal.mjs` 外均自起独立端口 server，互不影响；设置类测试使用临时配置文件，不碰真实 key。
