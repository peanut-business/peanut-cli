# 本地升级协议

配对、心跳、轮询和任务回执沿用 v1 设备传输。开发者使用 peanut-runner add 登记应用根目录，remove 移除。心跳只发送登记编号、名称、应用标识和版本，服务器不能指定本地目录。开发者自行管理服务启停。

| 操作 | 内容 |
| --- | --- |
| dev_check | 读取应用、模块、工作区与 origin 状态 |
| dev_plan | 原生预演，返回冲突、依赖和模块变更 |
| dev_apply | 提供预演任务的 plan_id，依次更新源码、依赖、模块锁和 API，再预演迁移、按需备份、采用和验收 |
| dev_recover | 提供原预演 plan_id，恢复代码，按旧锁重装依赖。数据库已变化时先核对 SQL 备份 |
| dev_commit_push | mode 可选 commit_and_push、commit_only 或 push_only |

管理员请求使用 request_id 去重。Runner 串行领取任务，task-ack 的 running 回执通过 result.stage 报告 1–8 步进度，completed 或 dev_failed 结束。连接中断优先补发结果。重新启动后上一次没有终态的任务标记失败，由开发者核对后重试。

设备身份和配对采用既有 HTTPS 与签名封装。生产审核独立使用 R5。原始协议向量保留用于离线传输回归。
