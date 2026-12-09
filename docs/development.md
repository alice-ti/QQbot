# 开发与静态检查

本文档适用于 `src/**/*.ts` 和 `test/**/*.ts`。ESLint 负责结构和可维护性检查，Prettier 负责单行排版；以下规则均作为错误阻止 `pnpm lint` 通过。

| 规则                     | 限制                                                      | 适用范围                           |
| ------------------------ | --------------------------------------------------------- | ---------------------------------- |
| `max-lines`              | 每个文件最多 400 行，忽略空行和纯注释行                   | 源码、单元测试、e2e 和测试 fixture |
| `max-lines-per-function` | 每个函数最多 120 行，忽略空行和纯注释行，包含立即执行函数 | 生产源码                           |
| `max-depth`              | 语句块最多嵌套 4 层                                       | 源码和测试                         |
| `no-nested-ternary`      | 禁止嵌套三元表达式                                        | 源码和测试                         |

测试文件关闭函数行数限制，因为 `describe` 回调会容纳多个独立用例；文件行数、嵌套深度和三元规则仍然生效。测试应按行为领域拆分，共享 mock 和应用初始化放在对应测试辅助文件中，各测试独立创建可变状态，并在结束后关闭 Nest application。

超过限制时，优先按职责提取：协议解析、业务编排、外部调用、配置校验和纯数据处理应有清晰边界。Nest service 通过模块注册和依赖注入装配；纯计算与数据转换可提取为普通函数。长函数使用命名清楚的步骤和提前返回减少嵌套，嵌套三元改为 `if`、`switch` 或明确映射。

目录按能力聚合，模块根目录保留装配入口。Bot 的 API、事件、会话和回复分别归档，历史文件存储集中在 `history/storage/`。完整结构见 [目录聚合与测试](./architecture.md#目录聚合与测试)。

单个单元测试与实现相邻；同一能力拆出多份场景测试时，统一放入其 `testing/`，共享工厂使用 `*.fixture.ts` 命名。生产文件不得依赖 `testing/`；`tsconfig.build.json` 和 Jest 的覆盖率配置均排除该目录。e2e 放在 `test/e2e/<feature>/`，专用 fixture 就近放在 `fixtures/`，跨单元测试和 e2e 的共用数据放在 `test/shared/`。

提交前运行：

```bash
pnpm lint
pnpm build
pnpm test --runInBand
pnpm test:e2e --runInBand
```

单元测试使用外部 provider/service mock，不调用真实 QQ、DeepSeek、MiniMax 或 Tavily。长度限制不依赖额外 ESLint 插件，也无需更新依赖。
