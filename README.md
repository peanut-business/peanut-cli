# Peanut CLI

Peanut CLI 是独立版本的 `peanut` 命令行工具，负责 Peanut 应用模板、环境配置、诊断、升级、模块工程和 Recipe 管理。

## Peanut Runner（R2 开发入口）

同一 CLI 包提供独立 `peanut-runner`，默认不依赖 PSM、WebCodex、AI 或中心源码。
macOS 已登记开发应用可选复用本机 Peanut Service Manager 的原生 MCP STDIO：
`peanut-runner psm-services --binding ID --profile dev` 检查真实服务与监听身份，
显式追加 `--restart` 才按同一工作区的原生停止/启动入口恢复原运行集合。只允许本机已授权开发绑定，不下发命令或路径，不控制其他工作区，不强杀服务。普通检查和源升级保持原协议；维护执行器在原生操作失败时保留停机现场，不能替代备份恢复或签名升级任务。
当前设备、发现与刷新均为 L0；中心 API 由真实租户授权，设备独立 HTTPS/Ed25519。
本地状态存用户专用目录 `~/.peanut/runner/<profile>/`，不落被管项目。源码 dev
尚未公开发行；完整 R2 正向 HTTPS 发现/绑定/刷新验收以交付中心回执为准。

由真实租户授权用户在中心正常签发一次性配对授权，本机在隐藏输入中输入配对码：

```sh
peanut-runner login --origin https://CENTER --tenant TENANT_ID --name DEVICE_NAME --profile dev
peanut-runner scope-add --root /absolute/approved/workspace --label WORKSPACE --profile dev
peanut-runner scope-list --profile dev
peanut-runner doctor --profile dev
peanut-runner start --profile dev
peanut-runner status --profile dev
peanut-runner stop --profile dev
peanut-runner scope-remove --scope-id SCOPE_ID --profile dev
peanut-runner revoke --profile dev
```

开发期可直接运行 `node bin/peanut-runner.js`；私有 CA 使用已信任系统 CA
（支持时 `node --use-system-ca bin/peanut-runner.js ...`）或已批准公开 CA 文件；
不得关闭 TLS。默认一次隐藏输入粘贴完整配对信息 GRANT_ID:PAIRING_CODE（英文冒号连接）；保留 --grant GRANT_ID 模式以兼容单独输入配对码。配对信息只通过隐藏输入或受控 stdin，不放 argv、日志或 Git。
scope-add 是明确本机授权；中心只能下发 opaque scope_id/root_id，不得下发文件路径。
修改本机授权前停止 Runner；根路径及目录身份变化要求重新发现、明确绑定。
移除范围或刷新到新绑定时，清理已无本机范围且无绑定引用的旧候选。保留绑定、计数器和任务回执。
Runner 仅处理固定 discover/refresh 任务，读取受限 manifest、模块锁、Composer、
前端锁摘要、Git 元数据及明确登记的端口/进程/本地 Docker 状态；不解析 pnpm
内部树，不执行项目脚本或读取私密配置。Git 采用受限原生只读 status 和本地已缓存上游 ref 对照，不 fetch；危险/未知配置、父仓越界或敏感路径证据不足时 dirty/ahead/behind 为 null。未登记服务及未验证安装态均如实未知。P0 无目标写操作、任意 Shell、SQL 或下载。
持久 capture_seq 在采集开始递增；重复任务使用本地持久结果，不复用序号；
中心挑战的高水位证明来自本地实际计数。隔离恢复通过中心授权重绑提升 revision。
中心在设备已认证 poll 时为已确认绑定自动调度五分钟周期刷新，与手工刷新共用任务合并及隔离边界；30 秒心跳、约 10 秒短轮询。不依赖外部调度器或 PSM。断网不新增任务，重连后重新核实。
目前后台进程为 Unix socket；超 103 字节路径拒绝，异常遗留 socket 需核实后处理。
stop 仅停止 Runner，等待控制 socket 关闭；不停止 APP。revoke 本地删除有效私钥，
中心仍须正常管理员撤销；重新配对使用独立 profile 或明确迁移旧本机状态。

## 发布自动化与脚手架能力协商

当前实现扩展既有入口，不另建发布服务。以下功能要求 CLI 与目标脚手架分别包含相应实现；源码 `dev` 已支持不等于 npm/GitHub 已发行或目标 APP 已升级，使用前读取 `peanut --version`、`peanut help release` 和应用的工具协议声明。

```sh
peanut doctor --path /absolute/code
peanut release --plan --path /absolute/code
peanut release --path /absolute/code
peanut release --resume --path /absolute/code
peanut module updates --channel prerelease --root /absolute/app
peanut upgrade --check --path /absolute/app
```

`release --plan` 只读列出本次版本、来源选择、相关输入指纹、已有制品和待执行阶段，不安装依赖、不写操作状态。正常 release 首次准备并生产双 Edition；同一输入已有完整原件时重核字节后返回 `reused`。已知失败时保留原项目、输出和构建参数，加上 `--resume` 沿原工作区继续：ST 已成功、MT 失败时不重打 ST；原生依赖/生成阶段也保留完成证据。改变源码、工具/依赖输入或污染已完成输出会拒绝复用。未知仍在途结果不自动重提交。已发布版本永远不覆盖，本地 `--overwrite` 也不是改写公共 Release 的授权。

目标脚手架的 `execution_protocol` 支持 `peanut.project-env.v2` 时，诊断和原生命令自动走其 `doctor` / `run`，不再强制每个工作区有 host.json。已有本机配置、显式共享 `PEANUT_TOOLCHAIN_PROFILE`、环境覆盖和自动发现按该原生合同验证；只有缺工具或明确配置漂移才需人工修正。`config` 保留为需要绑定特殊工具、本地 Core 或自定输出路径时的可选入口。历史脚手架继续其原 config/prepare/exec 合同，不把新版 CLI 冒充上游升级。

官方模块目录同时读取 v1 和增量 v2。v2 的未变化 TAR 直接引用原不可变 Release；CLI 验证引用源目录、API digest、模块身份和实际字节，不接受引用链或未知/可变来源。新目录发布前须先交付支持该协议的 CLI 与脚手架；旧 v1 目录无需重发。CLI 只负责编排与协议验证，Edition、依赖、权限、迁移和任务幂等仍由 APP 原生入口裁决。

检测升级只提供公开候选，不伪称数据库已安装；`module updates` 无 PHP/数据库依赖，真正安装升级继续调用原生受控入口。完整消费者运行及跨租户验收与发布自动化自身测试分别记录。

## 1. 安装与工作目录

开发期从 CLI 仓库安装或更新：

```sh
cd /path/to/peanut-cli
npm install -g .
```

正式版通过一个 Tag 向 GitHub Release 与 npm Registry 交付同一固定归档。完成 npm 命名空间首次发布及 OIDC 可信发行者配置后，推荐标准全局安装 `npm install -g @peanut-admin/cli`；**是否已真正上架，以 `npm view @peanut-admin/cli version` 为准，不能用 GitHub Release 成功替代核验**。在 npm 尚未完成接入时，仍从正式 GitHub Release 下载并校验 tarball。已下载 tarball 的安装形式如下，文件名仅作占位：

```sh
npm install -g /path/to/peanut-admin-cli-X.Y.Z.tgz
```

`config` 使用选定的 Peanut Admin Code 或生成 APP 根，`release` 使用 Code 根。`doctor`、`status`、`upgrade`、`recipe` 使用对应 APP 或脚手架根。普通子目录可以向上自动寻根。进入 `.peanut/scaffold-baseline` 或其子目录时，用 `--path` 显式选择实际项目根，`module` 使用 `--root`。临时 worktree 是独立项目根。CLI 通过所选项目的 `scripts/project-env` 选用工具，通过 Code 的 `scripts/build-scaffold-release` 制包。

| 相对路径基准 | 参数和配置项 |
| --- | --- |
| 调用 `peanut` 时的当前目录 | 所有 `--path`、`module --root`；`create` 目标和 `--archive`、`--manifest`、`--module-index`、`--module-php`、`--composition-stage`；`upgrade --archive`、`--manifest`、`--source-checkout`、`--baseline-mode-manifest`、`--coordinator-root`；`release --internal-core-inputs`、`--api-tool-root` |
| 所选 Code 或 APP 根 | `config` 中工具、Core 源码、缓存、发行和备份目录参数；`core --core-php`、`--core-web`；`release --output` 和 `host.paths.release`；`module pack --output` 及原生操作的相对 TAR；`upgrade --apply-plan`、`--recover-plan` |
| 清单所在目录 | 离线模块索引中的 TAR 附件名按索引目录解析。固定 Core 归档由原生工具读取，Composer 的相对 ZIP 按 `server/`，客户端的 `file:` TGZ 按各客户端目录解析。 |

各项都接受绝对路径。含空格的路径应在 shell 中加引号。配置里的 `commands`、`caches`、`extra_path`、`watch_paths` 按 `host.path_base`（缺省为项目根）解析。`host.paths.release`、`host.core.php`、`host.core.web` 按项目根解析。维护数据库登记和 SQL 快照继续使用绝对路径。

CLI 安装和环境配置是首次准备。环境与路径不变时，日常生成脚手架只需 `peanut release`，无需手动 prepare/install/hash。

模板供 `create` / `upgrade` 消费。产品在自己的 Git `dev` 开发，人工审核后定版到 `main` 及 tag；生产采用固定 main 提交，见[产品 Git 交付合同](https://github.com/peanut-business/peanut-admin-code/blob/dev/docs/public/application-release.md)。B 包、`peanut package` 和 `release/apps` 已退役；Recipe 保留独立入口。

创建应用可显式使用 `--demo=workbench` 选择工作台演示数据，默认 `--demo=none`。选择记录在应用manifest与自有配置中，由正常首次安装写入数据；create本身不连接数据库，升级不隐式播种。旧模板不支持该preset时明确拒绝workbench选择。

## 2. 命令速查

```sh
peanut help
peanut --version
peanut doctor --path /absolute/app
peanut status --path /absolute/app
peanut recipe list --path /absolute/app
peanut recipe status app-ci --path /absolute/app
peanut recipe add scaffold-ci --path /absolute/peanut-admin-code
```

| 命令 | 用途 |
| --- | --- |
| `help`, `--version` | 查看命令摘要和 CLI 版本 |
| `config` | 选择已安装工具并保存项目环境配置 |
| `release` | 生成 Standalone、Multi-tenant 脚手架包 |
| `create` | 从官方模板或本地归档创建应用 |
| `upgrade` | 检查、规划、应用或恢复模板升级 |
| `module <operation>` | 使用 APP 已配置的 PHP 执行模块工程与生命周期操作 |
| `doctor`, `status` | 诊断或查看应用状态 |
| `recipe list` | 列出可用 Recipe |
| `recipe status [id]` | 查看全部或指定 Recipe 状态 |
| `recipe add <id>` | 安装指定 Recipe |

### 模块工程：module

```sh
peanut help module
peanut module check --root /absolute/app
peanut module updates --channel prerelease --root /absolute/app
peanut module create --help --root /absolute/app
peanut module pack --help --root /absolute/app
peanut module pack peanut.chart --output /absolute/release/modules/peanut.chart-1.0.3.tar --root /absolute/module-app
peanut module install /absolute/release/modules/peanut.chart-1.0.3.tar --sha256 "$REVIEWED_SHA256" --root /absolute/consumer-app
peanut module upgrade /absolute/release/modules/peanut.chart-1.0.3.tar --sha256 "$REVIEWED_SHA256" --root /absolute/consumer-app
peanut module upgrade peanut.file --dry-run --root /absolute/consumer-app
peanut module upgrade peanut.file --version 1.0.47 --root /absolute/consumer-app
peanut module upgrade peanut.file --version 1.0.48-rc.1 --channel prerelease --root /absolute/consumer-app
peanut module install peanut.file --root /absolute/consumer-app
```

`peanut module updates` reads the current APP's `modules.lock` and published,
digest-verified official module catalog and reports which installed modules have
newer versions. It is **read-only**, requires no PHP/DB or local environment
registration, ignores custom modules, and defaults to stable-only discovery.
Use `--channel prerelease` to opt into RC versions. The result is not a
compatibility guarantee: `peanut module upgrade <key> --dry-run` remains the
native Edition, dependency, authorization and runtime admission check.
To check the independent Scaffold release use `peanut upgrade --check --path
/absolute/app`; a newer Scaffold does not silently upgrade installed modules.

公开入口为 `peanut module <operation> [参数] [--root <APP目录>]`，支持 `create`、`check`、`compile`、`pack`、`adopt`、`install`、`upgrade`、`disable`、`uninstall`、`sync`、`reconcile`、`make`、`lock`、`release-composition`、`work`。默认向上查找 APP 根；`--root` 可用相对或绝对路径，自身相对当前工作目录解析。CLI 将其余参数按原顺序交给 APP；`--` 后停止识别 `--root`。选定 APP 根也是原生命令的工作目录，`pack --output` 和 `adopt`、`install`、`upgrade` 接收的相对 TAR 都以 APP 根为基准。各原生操作参数以 `peanut module <operation> --help` 为准；在线参数见 `peanut help module`。

`upgrade|install peanut.<模块名>` 从固定公共仓库 `peanut-opensource/peanut-module-code` 的 GitHub Release 附件获取模块。默认 `--channel stable`，在所有已发布 Release 的索引中独立按模块 SemVer 选择最高兼容稳定版；仓库 Tag 和模块版本可以不同。`--version` 只接受精确版本，精确 RC 也必须显式 `--channel prerelease`；该通道允许稳定版和预发行版。草稿、未发布 Release、原始 HEAD、候选目录、本地 tar 都不会成为在线发现的替代来源。没有已发布附件即报错，不伪称已安装。

在线升级先以固定 SHA 调用原生 `ModuleUpdatePackage --dry-run`，核对目标身份、Edition、宿主能力、依赖和已安装版本，再通过原生受控入口实际升级；指定 `--dry-run` 时只返回原生计划。默认选择只在原生明确报告 Edition、宿主能力或依赖不兼容时尝试下一版；精确版本不回退，任何摘要/身份/运行错误立即停止，不默认或显式降级。在线安装直接使用 `ModuleInstallPackage --dry-run`，成功并核对计划身份后才调用相同 TAR+SHA 的 install；`install --dry-run` 仅返回计划。CLI 不新增依赖求解器、安装器或权限系统；APP 需已有相应原生入口。v2 自动发现 PHP，旧协议应用使用已有 host 或先运行 `peanut config`。具体维护权限由 APP 决定。这是已有 APP 的原生模块操作，不是新建薄模板的数据库 bootstrap 前源码准备入口。

发布者需在每个 Release 附带 `module-release-index.json`，唯一生产入口是模块仓的 `scripts/build-module-release-index`。`modules` 必须是数组，一个索引可列出多个模块，每个模块仅一个精确版本。协议如下（摘要、长度与 commit 为形状示例，发布时必须替换为真实值）：

```json
{
  "schema_version": 1,
  "protocol": "peanut.module-release-index.v1",
  "repository": "peanut-opensource/peanut-module-code",
  "tag": "v1.0.0-rc.1",
  "commit": "0123456789abcdef0123456789abcdef01234567",
  "modules": [
    {
      "key": "peanut.file",
      "version": "1.0.47",
      "asset": "peanut.file-1.0.47.tar",
      "sha256": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      "bytes": 12345,
      "license": "Apache-2.0",
      "editions": ["multi-tenant", "standalone"],
      "kernel_constraint": "^1.0",
      "dependencies": [
        { "module_key": "peanut.identity", "version": "^4.0.0-rc.32" },
        { "module_key": "peanut.content-tools", "version": "1.0.1 || 1.0.2" }
      ]
    }
  ]
}
```

CLI 校验 GitHub Release 的官方仓库/API 身份、Tag 页面和附件 `browser_download_url`。索引和 tar 的实际下载字节都必须匹配 GitHub Release API `assets[].digest` 的 `sha256:…`；tar 还必须匹配索引 SHA 和字节长度，不能仅信任索引自述。缺失 digest 即停止。模块 manifest 的 key/version/license/kernel_constraint/dependencies、composer 的 Edition 声明须匹配所选索引项，tar 内 `META-INF/files.sha256` 覆盖及摘要也须一致；完整 schema、版本约束匹配和业务准入由原生入口再次验证。同模块同版本跨 Release 出现不同 SHA 会拒绝，另一版本的 TAR 即使 SHA 相符也不能冒名。同一发行快照的 Tag、固定 commit 和模块版本相互独立；索引 commit 是已验证附件中的来源记录，不用于拉取 HEAD 或执行本地源码。

下载缓存在 APP `.local/module-downloads/<SHA256>/<附件名>`，仅用于保存本次已验证字节。每次命令重新下载并验摘要；单次命令只发现一次 Release 列表，每个索引和候选 tar 下载一次，不轮询或重新解析 Tag。实际原生写入继续使用选定的绝对 tar 路径与 SHA。升级 dry-run 会写下载缓存及原生临时暂存，不写模块产品状态。

S2 与 Code 已交付的原生首次安装预检接口：沿用 stdin JSON `{ "operation": "install", "arguments": ["/absolute/module.tar", "--sha256", "<固定摘要>", "--dry-run"] }`，由 `server/module` 的既有 `ModuleInstallPackage` 入口提供原生只读计划。成功返回退出码 0，采用升级计划已有字段 `schema_version: 1`、`operation: "install"`、`dry_run: true`、`package_key`、`source: null`（尚未安装）及 `target.version/archive_sha256/artifact_sha256/modules`；原生负责先完成包、Edition、Kernel/宿主、依赖、安装状态和迁移身份校验。失败返回非零及 `code/reason/remediation`，`PLUGIN_NOT_INSTALLED` 不作为成功计划。dry-run 只允许可清理暂存，不提升源码、改锁、写安装/授权/迁移状态。CLI 在 Code 接口交付后核对计划身份，再用同一 TAR+SHA 调用 install；CLI 已按 Code 公共合同实际接入该预检，在线 `install --dry-run` 取得并校验官方 TAR 后调用原生安装只读计划，不提升业务产品状态。旧借用升级错误的首次安装准入已退出；实际 DB 安装及浏览器验收仍须另做。

S1 资格须分别记录 CLI 协议测试和真实公开 Release 下载。受控 fetcher 与原生桥模拟只证明 CLI 编排；至少一个真实 GitHub RC 的发现、索引/API 摘要、逐包校验及隔离宿主调用通过后，才能宣称 Gate S1 端到端通过。未核实公开 Release 或 stable 依赖闭包时保留 NOT_RUN/UNKNOWN，不用本地 TAR 或 RC 替代 stable 资格。

### ST/MT 创建与官方组合规划

推荐使用 `create --standard --plan`。显式 `--ref` 和 `--module-release` 预检一个固定组合。稳定脚手架随归档提供已验证配对时，可省略目录 tag。没有配对记录时，CLI 会在创建 stage 前要求显式选源。原薄模板命令继续服务需要自行组装的脚本。

`create --plan` 从所选模板包内的 `server/config/module_composition.json` 读取版本化 `peanut.application-module-composition.v1` 清单。Code 是唯一产品成员来源；CLI 不维护第二份必选、默认或可选模块表。`standard` 选择 mandatory + default，`minimal` 只选择 mandatory，`--modules` 仅允许清单明确列入 optional 的额外项。必选不会被省略；依赖闭包仍交给 Code 原生检查。

```sh
peanut create /absolute/new-app --name Example --slug example --package example/app \
  --edition multi-tenant --archive /absolute/template.tgz --manifest /absolute/template.json \
  --plan --module-preset standard --module-release "$MODULE_RELEASE_TAG" --module-channel prerelease

# 使用独立索引 SHA 和索引旁的同名 TAR 离线重现；不会联网。
peanut create /absolute/new-app --name Example --slug example --package example/app \
  --edition multi-tenant --archive /absolute/template.tgz --manifest /absolute/template.json \
  --plan --module-preset minimal --module-release "$MODULE_RELEASE_TAG" --module-channel prerelease \
  --module-index /absolute/module-release-index.json --module-index-sha256 "$REVIEWED_INDEX_SHA256"
```

在线核验显式 tag 的已发布不可变 Release、API digest 固定的索引及 catalog TAR；离线核验显式索引、独立 SHA 和同目录 TAR，不声称验证了 GitHub 发行状态。两者保留原始索引字节、commit 和精确制品身份，完整依赖闭包交给 Code。模板与模块渠道独立，RC 须显式选择；离线只接受显式 prerelease。缺少组合清单的旧模板不能规划外置组合。

`--plan` 返回私有 `composition_stage` 与暂存消费者，通过显式 `--module-php <php路径>` 调用 Code 原生 plan；缺本消费者的 bridge/vendor 时报告精确 blocker 并保留暂存目录。依赖须通过该消费者原生工具准备，不复制其他应用 vendor。重复同一固定参数并加 `--composition-stage` 可继续 plan。审阅后用 `--plan-sha256 <native-sha>` 替换 `--plan`，Code 在原 writer 内复算并比较 hash，原生 `source-prepared` 成功后才提升到目标，返回 `source-created`。错误保留原生退出码、诊断和恢复身份；目标在 plan 或失败时不写入。完整命令、离线约束及恢复见 [MT 组合合同](docs/mt-create-module-planning.md)。以上命令是 MT 示例；选择 ST 时将 Edition 参数改为 standalone，并同时使用独立 ST 模板原件及与 ST 兼容的 Module 发行索引。当前官方 ST/MT 模板是薄模板，默认不带官方模块源码，modules.lock 为空。需要模块时由模块专用开发应用独立发行，消费者按实际选择和依赖闭包采用；CLI plan 只确认源码范围，不执行依赖/API/模块编译、数据库首装或业务验收。

在 v2 自动发现工具的应用上无需首次强制配置；仅旧 APP 或确需固定特殊工具/Core 时使用 `peanut config --path /absolute/app` 配置工具。模块命令通过 APP 的 `scripts/project-env` 选择 PHP，执行内部 `server/module`，以 stdin JSON `{ "operation": "check", "arguments": [] }` 传参；无需 HTTP 或启动站点。APP 的 stdout、stderr 与退出码直接返回，失败不会包装成成功。

模块包默认输出到 APP `.local/toolchain/host.json` 的 `paths.release` 下的 `modules`，未配置发行路径时为 APP `release/modules`；相对发行路径以 APP 根解析。操作支持的显式输出参数由 APP 处理，CLI 不依赖私有工作区路径或 Project 仓库。

## 3. 配置环境：config

```sh
peanut config --path /absolute/peanut-admin-code
peanut config --path /absolute/peanut-admin-code --php /usr/bin/php --node /usr/local/bin/node
peanut config --path /absolute/peanut-admin-code --yes
```

| 参数 | 取值 | 默认或复用 | 作用 |
| --- | --- | --- | --- |
| `--path` | Code 或生成 APP 根目录 | 从当前目录向上自动查找 | 选择配置项目；自身相对当前目录解析 |
| `--php`, `--node`, `--npm`, `--pnpm`, `--composer`, `--python` | 已安装工具路径 | 显式参数 > 有效配置 > 自动发现 | 选择本机工具；首次配置 Core 时沿用本项目已选择的工具；已有 Core 配置时保留其已选工具 |
| `--core-php`, `--core-web` | 本地 Core 源码目录（可相对所选项目根） | 显式参数 > `peanut.local.json` > 已激活选源或旧配置 > 显式联调时的邻接发现 | v2 保存用户给出的项目相对或绝对路径，正常 APP 继续使用锁定依赖 |
| `--core-mode` | `path` 或 `release` | 省略时保留原生选择 | 显式切换依赖；需项目提供 `scripts/core-dev`。`release` 不接受 Core 路径参数 |
| `--release`, `--backups` | 路径 | release=`release`；backups 初次=`../backups` | 保存发行输出根和备份位置；已有值继续复用 |
| `--release-database-registry`, `--release-database-resource`, `--release-database-sql` | 绝对登记文件、稳定资源 ID、绝对 `.sql` 文件 | 默认关闭；启用后三项复用 | 可选维护配置，制包前导出开发库快照；登记、SQL 和备份目录均须位于源码与 release 输出目录之外；已有目录冲突时拒绝保存，须显式更正 |
| `--no-release-database-backup` | 开关 | 默认保留现有选择 | 清除已保存的数据库备份配置；不删除已有快照 |
| `--pnpm-cache`, `--npm-cache`, `--composer-cache` | 路径 | 显式目录 > 已保存配置 > 已有可写系统缓存 > 项目本地缓存 | 分别配置 pnpm store、npm cache 和 Composer cache |
| `--extra-path`, `--watch-path` | 路径，可重复 | 未指定时复用已存值 | 显式指定额外搜索目录或观察路径列表 |
| `--yes` | 开关 | 默认预览后询问 | 确认传统工具注册和 prepare；仅编辑 v2 本机偏好时无依赖动作 |

v2 的 `peanut config` 显示本机偏好。仅传 `--core-php`、`--core-web` 或脚手架的 `--release`、`--backups` 时，在应用根 `peanut.local.json` 保存指定项，路径相对项目根，其他偏好照旧。手工声明可用 `core.php`、`core.web`、`paths.release`、`paths.backups`。请将凭据留在应用原有的私有入口。

使用 `peanut core path --path <APP>` 显式联调，`peanut core release --path <APP>` 切回当前锁定包。两者均处理 PHP。使用 `--client` 可限定受影响前端；省略时处理实际存在的前端。查看逐端实际来源使用 `peanut core status`。日常运行中的源链接记录在 `.local/core-dev.json`，手工偏好可留给下一批。

工具、缓存、观察路径及备份设置仍走现有 `.local/toolchain/host.json` 与共享 profile。已有工具配置可继续使用。旧脚手架沿用自身支持的命令和 host 配置协议。

## 4. 生成脚手架：release

```sh
cd /absolute/peanut-admin-code
peanut release
peanut release --output ../artifacts --overwrite
peanut release --with-local-core
```

| 参数 | 取值 | 默认或复用 | 作用 |
| --- | --- | --- | --- |
| `--path` | Code 根目录 | 从当前目录向上自动查找 | 选择脚手架源码根；相对路径以调用目录解析 |
| `--version` | 版本号 | `release-versions.json.scaffold_template` | 匹配断言，不自动递增 |
| `--core-php`, `--core-web` | 已发行版本 | 未指定时由 Code 复用已锁本地归档；无归档声明才解析最新稳定版 | 显式选择 PHP/Web Core 公开版本；Web 六包同版 |
| `--with-local-core` | 开关 | 默认不携带 | 携带 PHP Core 源码包和 Web Core 构建库包 |
| `--output` | 路径 | 配置 `paths.release` 或 `./release` | 指定输出根；相对路径以 Code 根解析 |
| `--overwrite` | 开关 | 已有版本默认拒绝 | 原位替换已知产物；存在未知内容时拒绝 |

输出为“解析后的输出根/<版本>/{standalone,multi-tenant}”；仅当输出根为相对路径时才拼接 Code 根。Code 已锁定的本地 PHP ZIP 和六个 Web TGZ 随模板复用，声明的归档缺失或损坏时停止；本地 Core 源码配置目录不会自动随包携带，重新从源码构建须显式选择 `--with-local-core`。前端依赖采用 Core 构建库模式。CLI负责参数、环境调用、输出核对和原子采用；Code既有`prepare-product-release-candidate`负责输入准备、Core冻结/锁投影、依赖与API/inventory生成，`build-scaffold-release`负责Edition封装。环境未变时日常只需`peanut release`，不发布或部署。

可选维护备份保存在私有 `host.json.release_database_backup`（`registry`、`resource_id`、`output`），不依赖任何固定私有仓库路径。启用后，CLI 在默认源码准备或固定 Git 制包之前调用 Code `scripts/export-release-database` 一次，两 Edition 共用该快照；失败即停止。普通开发备份按登记核对数据库、宿主与私有输出目录，并协调真实冲突写入，不要求额外 lease proof。SQL 使用登记远端容器内的原生 mysqldump；旧文件保全后原子替换，旁边 `.sql.json` 记录摘要和来源。SQL 与 receipt 不进入应用模板或发行附件；完整快照可能包含业务秘密，只能在合适的私有备份仓库管理，CLI 不自动提交或推送 Git。`build-scaffold-release --check` 不触发备份。

本次可变工作区位于Code `.local/release/build-*/`，正常结束清理；最终输出同卷暂存仅在输出根短暂使用`.<版本>.stage-*`，覆盖恢复临时使用`.<版本>.previous-*`。本机工具配置仍位于`.local/toolchain`。模板声明统一由Code的`scripts/scaffold-runtime/scaffold.conf.json`登记：源码过滤与交付排除分开，文件映射、归属、profile、既有transform选择及文本替换由Code展开和执行；CLI仅读取其中的`source_snapshot`计算升级本地源码摘要。未登记配置的本地源码输入明确失败，不用CLI内置规则替代。配置原样进入APP受管载荷；既有归档仍按固定manifest、来源证明和原生升级器读取，不改写历史制品。

## 5. 创建应用：create

```sh
peanut create /absolute/new-app --name "Business App" --slug business-app --package example/business-app --edition standalone
peanut create './Business App' --name "Business App" --slug business-app --package example/business-app --edition standalone --archive './artifacts/template.tgz' --manifest './artifacts/template.json'
```

| 参数 | 必需/默认 | 说明 |
| --- | --- | --- |
| `<目标>` | 必需 | 相对路径以调用目录解析；目标必须不存在或为空目录 |
| `--name`, `--slug`, `--package` | 必需 | 产品名、应用 slug、`vendor/name` |
| `--edition` | 交互终端可选择；非交互必需 | `standalone` 或 `multi-tenant`，没有隐式默认 |
| `--application-version` | 模板声明的默认值 | 设置独立 APP 版本 |
| `--ref` | 最新 stable | 固定官方模板版本；`--channel` 可选 `stable`/`prerelease` |
| `--archive`, `--manifest` | 必须成对 | 使用固定本地包；相对路径以调用目录解析。不可与 `--ref`、`--channel` 同用 |
| `--profile`, `--workflow` | 模板固定值 | 可作一致性断言；不匹配会拒绝。Workflow 可为 `none`/`runtime`/`full` |

## 6. 升级应用：upgrade

```sh
peanut upgrade --check --path /absolute/app
peanut upgrade --plan --ref 5.0.2 --path /absolute/app
peanut upgrade --apply-plan /absolute/plan.json --path /absolute/app
peanut upgrade --recover-plan /absolute/plan.json --path /absolute/app
```

| 参数 | 必需/默认 | 说明 |
| --- | --- | --- |
| `--path` | 从当前目录向上自动查找 | APP 根目录；相对路径以调用目录解析 |
| `--check` 或 `--plan` | 两者择一；都省略则创建计划 | 不能与 apply/recover 组合 |
| `--ref`, `--channel` | 默认 stable | 选择官方版本/通道；通道为 `stable` 或 `prerelease` |
| `--archive`, `--manifest` | 必须成对 | 固定本地归档及清单；相对路径以调用目录解析。不可与 `--ref`、`--channel` 同用 |
| `--source-checkout` | 可选 | 本地开发包的来源证明 checkout，相对路径以调用目录解析；须与 archive/manifest 同用 |
| `--baseline-mode-manifest` | 可选 | 为旧 APP 基线模式提供原始发布清单；相对路径以调用目录解析 |
| `--apply-plan` | 使用已有计划时必需 | 应用指定计划；可配 `--confirm-plan-sha256`、`--preserve-paths`、`--replace-paths` |
| `--recover-plan` | 恢复时必需 | 按原计划执行文件恢复；不可与来源选择参数同用 |
| `--confirm-major-upgrade` | 跨主版本 apply 时必需 | 确认跨主版本或 development→stable 正式来源切换；先审阅计划并获授权 |

`--apply-plan` 与 `--recover-plan` 是真实命令选项；CLI 没有单独的 `--apply` 开关。`--preserve-paths` 与 `--replace-paths` 使用路径列表，空列表写 `-`。

`peanut upgrade --prune [--keep-backups <正整数>] --path /absolute/app` 是只读历史保留预检。它从现有应用清单、原生升级计划、引擎绑定、journal 与恢复前像列出当前及历史基线、仍依赖原基线的恢复记录、较早的 verified 恢复、未闭合 journal 和可能未引用的模板缓存。`--keep-backups` 仅设置本次建议保留的最近 verified 恢复数量，不会使旧恢复自动失效。此入口不删除文件、不改变备份、不重新运行历史计划，不能与 `--yes` 或升级参数联用；清单覆盖情况不是备份字节或实际恢复资格证明。

缺失的历史基线已有精确保全归档时，使用 `peanut upgrade --restore-baseline <原计划> --baseline-archive <归档文件> --baseline-archive-sha256 <已记录摘要> --check --path <APP>` 先核对。归档须含原应用根、原恢复候选、完整受管文件及 recorded manifest 的清单；工具沿 APP 原生 Python 选择和升级锁验证实际归档、原计划与恢复前像，拒绝链接、内容漂移、当前基线或不完整旧目录。不带 `--check` 只在该历史版本整个目录缺失时恢复完整基线，不改写现有文件，不运行旧引擎、不回滚当前 APP、数据库或业务记录。实际 recover 仍是另一个原生动作，应独立核对其作用范围及批准。此入口目前不删除或自动过期任何历史资料。

`peanut upgrade --retire-baseline <原计划> --baseline-archive <APP 内 .peanut/upgrades/baseline-history/归档> --baseline-archive-sha256 <已记录摘要> --check --path <APP>` 仅检查单个历史版本的可退役条件。删除模式须显式去掉 `--check`，并遵循原清理授权；只允许完整的、已验证且独立保全的非当前版本目录，所有相关计划须已终止，其他恢复引用须由相同归档覆盖，任何未登记文件或字节漂移均拒绝。原计划、journal、引擎绑定、模板缓存、恢复备份和归档全部保留；旧恢复前先用 `--restore-baseline` 原样还原该版本。`--prune` 仍为全局只读保留预检，不根据年龄或数量自动删除恢复记录。

## 7. 诊断、状态与 Recipe

```sh
peanut doctor --path /absolute/app
peanut status --path /absolute/app
peanut recipe list --path /absolute/app
peanut recipe status --path /absolute/app
peanut recipe status app-ci --path /absolute/app
peanut recipe add scaffold-ci --path /absolute/peanut-admin-code
```

| 命令/参数 | 必需/默认 | 说明 |
| --- | --- | --- |
| `doctor`, `status` | `--path` 默认当前目录 | 检查或输出应用/脚手架状态；根目录须含有效应用清单或脚手架 inventory 及版本合同 |
| `recipe list` | `--path` 默认当前目录 | 列出内置可用 Recipe；不接受 id |
| `recipe status [id]` | id 可省略 | 查看全部或指定 Recipe 状态 |
| `recipe add <id>` | id 必需 | 添加 `app-ci` 或 `scaffold-ci`；路径选 APP 或脚手架仓 |

`config --core-php/--core-web` 的参数值是**本地源码目录**，可相对所选 Code 根输入，但配置始终保存绝对路径，以固定绑定实际 Core 位置，避免改变 Code 工作目录后按另一基准解析。`.local` 配置不随 Git 合并，因此新工作区须重新运行 `config`；Code 或 Core 目录位置变化后也须重新运行并提供新的 Core 位置。`release --core-php/--core-web` 的参数值是**已发行版本号**。

<details>
<summary>维护者参考：高级合同、来源校验与固定发行示例</summary>

### config / release 实现合同

- `config` 先预览工具、推荐版本、路径、来源文件和写入对象，再由用户确认；`--yes` 只跳过最终确认，仍写入并调用 Code `scripts/project-env prepare`。它不消解歧义选择。拒绝确认不改文件；未提供新参数时复用有效绑定和路径。
- 配置只登记已安装工具，不安装软件或修改全局 PATH。Core 要求分别来自其 `composer.json` / `package.json`；Core 源码只读，独立 host 位于项目 `.local/toolchain/cores/php|web/`。Core 首次选择继承主工具已选 scope，既有 Core scope 复用自身绑定。无显式目录、已保存配置和可写系统缓存时，主缓存回退到 `.local/toolchain/cache/{pnpm,npm,composer}`，Core 缓存回退到 `.local/toolchain/cores/{php,web}/cache/<tool>`。
- 推荐版本差异只告警；manifest/platform 要求和原生锁仍受校验。外部 Composer 绑定本地路径、版本与文件 SHA-256，用于发现本地文件替换，不证明官方来源。
- `release` 对当前磁盘源码快照发行（包含未提交内容），排除 Git 元数据、本地配置、依赖、运行数据和旧输出。Core 默认策略由目标脚手架实现；当前脚手架保留已锁定的本地 Core 归档，没有归档锁时解析正式稳定版。显式公开版本或 `--with-local-core` 沿对应入口选择来源。PHP 与 Web 版本独立，Web 六包同版；Core 来源与摘要写入清单，归档模式携带锁定制品。
- 固定 Git/CI 流程可用 `--source-commit` 固定源码提交、`--workflow` 选择投影、`--internal-core-inputs` 消费内部候选冻结 Core 回执、`--api-tool-root` 选择 API 工具入口。它们须符合固定候选来源/工作流合同；普通本地发行不使用这些参数，不能用占位 Git 身份替代正式检查。

The current source catalog separates `app-ci@1.0.0` from `scaffold-ci@1.0.0`. APP CI still calls the existing server-only producer with its explicit root; it has not been adapted to the product Git delivery workflow and is not a routine production prerequisite. Scaffold CI calls the same native template producer as `peanut release`, serially for both Editions, and uploads the four fixed template files. These workflows prepare candidates; formal GitHub publication still requires release qualification and authorized CI publication. The CLI repository's own release workflow publishes only CLI artifacts. Source installation does not publish or execute CI.
`peanut create` defaults to the latest official stable GitHub template attachment. `--ref <version>` pins a release; prereleases require explicit `--channel prerelease`. Releases without the paired Edition template attachments fail closed. Local `--archive` and `--manifest` are resolved from the invocation directory when relative and cannot be combined with release/channel selection. Local provenance remains development/local. There is no Git-source or dev fallback, implicit dependency install, database operation or service start.

Template packages require `peanut.template-package.v1` and its complete creation payload. Historical releases without these attachments cannot be consumed by archive creation; updating CLI does not retrofit published assets.

When a developer runs `peanut create` in an interactive terminal without `--edition`, the CLI requires an explicit choice between `multi-tenant` and `standalone`. Machine/CI usage remains fail-closed and must pass `--edition`. There is no implicit Edition default.

Profile and Workflow are fixed by the template. Optional `--profile`/`--workflow` are assertions; mismatches fail. `--application-version` sets the independent APP version; omission uses the template's declared default. Product names accept Unicode and spaces up to 80 UTF-8 bytes; control characters and code/markup delimiters are rejected.

The two Editions are separate deliverables and deployments. `standalone` produces the single-tenant projection and omits the Platform bundle; `multi-tenant` produces the Platform/tenant-management projection. Their runtime directories, configuration and deployment identities must not be mixed, and normal APP/scaffold upgrades remain within the recorded Edition rather than changing Edition as a side effect.

Creating a template or APP does not establish runtime, upgrade or production qualification. Record verification against the actual selected source and Edition; reuse evidence only when its inputs and behavior remain applicable. Existing APP directories, installation identities and data remain intact. This public CLI contract does not require access to maintainer environments or authorize test runs.

Creation validates package/file digests, fixed source, Edition, member uniqueness, regular-file types, size and path boundaries before staging. It records package provenance and rebuilds final file/tree hashes and managed baselines while retaining app-owned defaults. Official Module contents remain fixed; APP branding changes host identity. Composer content-hash and API input hashes use final bytes without dependency resolution. An absent or strictly empty target is accepted; hidden files, `.git`, any other content and symlink path components are refused. Failure removes only the unadopted staging tree.

## Development APP upstream upgrades

`peanut upgrade` selects the same versioned template format used by `create`, from exact official GitHub release attachments or an explicit local archive/manifest pair. It validates and caches the complete fixed archive before calling its native `scripts/scaffold-upgrade`; CLI implements transport and binding, while the PHP runner owns baseline comparison, conflicts, apply, verification, journal and recovery. PHP is required for planning/apply/recovery. Composer, Python and an extra prepare command are unnecessary. A source checkout is needed only for the explicit development successor proof described below. Upgrade tooling dependencies are sealed separately inside the template; they are never installed into the APP by this command.

```sh
peanut upgrade --check --path /absolute/app
peanut upgrade --plan --ref 5.0.2 --path /absolute/app
peanut upgrade --plan --archive './artifacts/template.tgz' --manifest './artifacts/template.json' \
  --baseline-mode-manifest './artifacts/exact-original-release.json' --path './Business App'
```

Discovery defaults to stable releases within the APP's existing major and Edition. Prereleases and cross-major versions require explicit selection. Local packages record development plus the exact archive identity; official acquisition provenance is recorded independently of the template producer's original source channel. Unknown official source identity, ahead/diverged development sources, downgrades and equal-version official source changes are refused. A content-equivalent development-to-official adoption still needs the native comparison of every recorded baseline byte and mode. Old APP manifests without `baseline_mode` need the exact original release manifest as mode evidence; live file modes are never substituted for missing baseline modes.

A recorded local development baseline can select a newer official release without inventing Git ancestry or changing the old source identity. Discovery reports `recorded_local_baseline` with unknown content equivalence; the official template's native runner must validate the APP's retained baseline bytes and modes, then classify customized files and Module boundaries in the normal three-way plan. This path does not use `--source-checkout` or a development intermediate package. Equal-version local-to-official adoption remains refused until its content equivalence can be established.

An explicitly selected local **snapshot** archive can also upgrade an APP recorded against an official stable/prerelease Git baseline. CLI and the native runner validate that baseline's repository, version/ref/channel and identity, then bind the target's complete snapshot, payload, Edition, profile and Workflow proof to the normal plan. This is a development adoption, never an official release or a claim of Git ancestry. Downgrades remain refused; retained baseline bytes/modes, conflict choices, apply verification and recovery are unchanged. No manifest editing or intermediate APP is required. A source checkout is unnecessary for a sealed snapshot archive; when explicitly supplied, its digest must match the target.

For an explicitly selected Git-backed development package at the current or a newer template version, add `--source-checkout /absolute/peanut-admin-code` to `--check` or `--plan`. Both current and target sources must be development identities; the target producer ref must be its exact commit. CLI reads immutable Git objects from that checkout and verifies its official origin, both commit/tree/inventory/Edition-profile identities, the APP's current recorded base and Edition, each profile's declaration in its source inventory, the declared Workflow, and that the current commit is an ancestor of or equal to the target. A matching Code source is up to date only when the recorded template archive digest also matches: the archive fixes the complete Code, PHP Core and Web Core projection. A Core-only change can therefore enter the same native three-way plan without manufacturing a Code commit. Applying records the selected package digest for the next comparison. The APP's retained profile is its own identity; an explicitly selected `full` template does not rename a `standard` APP or add a missing Workflow identity field. It rejects shallow or grafted history, missing objects, unknown identities and divergent or older sources before writing any APP cache or plan. It does not fetch, edit the checkout or require its working tree to match the fixed target. CLI forwards the canonical checkout to native `template-plan` and requires its returned source relation and exact five-field development context: `profile`, `workflow`, `workflow_present`, `workflow_paths_sha256` and `excluded_paths_sha256`. An explicit Workflow value must match the APP; an absent field stays absent while native proves the selected target Workflow against the recorded baseline and fixed base inventory. The presence bool and baseline-path digest remain distinct from the selected value. A template without this native proof remains refused; CLI does not issue an internal-preinstall or runtime context to bypass it. Normal archive checks and native conflict, protection, backup and recovery gates still apply. The native proof and checkout are saved with the engine binding and retained through conflict resolution. Saved apply, verify and recovery reuse that fixed selection and require the same checkout to remain available for native proof revalidation; they do not rediscover a source. This option does not permit a different source at the same official release version.

The default command creates an immutable plan and returns its path. A conflict returns `blocked` without applying managed changes. Review every conflict and explicitly preserve or replace each path; use `-` for an empty decision list:

```sh
peanut upgrade --apply-plan .peanut/upgrades/plans/<candidate>.json \
  --confirm-plan-sha256 sha256:<plan-digest> \
  --preserve-paths path/to/customized-file --replace-paths - --path /absolute/app
```

A ready plan uses `peanut upgrade --apply-plan <plan> --path /absolute/app`. Cross-major and development-to-official transitions additionally require `--confirm-major-upgrade` under the existing human authorization boundary. An AI/Agent must explain the versions and risk and obtain authorization for that scope; prior explicit authorization is sufficient. Neither a ref nor conflict choices replace that authorization. Saved apply and recovery reuse the bound archive, source, engine and plan; they never discover latest again. Altered engine/tooling files, undeclared execution inputs, symlinks and changed plan bindings are rejected.

After a failed apply, inspect the native journal and use `peanut upgrade --recover-plan <plan> --path /absolute/app`. This restores source only. Source upgrades do not install APP dependencies, build clients, run migrations, start services or deploy production. Prepare the APP runtime according to changed locks and affected clients; product Git versioning and production adoption are separate stages.

A template that implements native installed-source adoption can bind an already installed generated APP to its immutable installation receipt/baseline and current configuration, under the existing source and instance locks. Its source coordinator requires actual stopped-process/open-file/container observations; a missing Docker configuration file is not evidence of no containers. Python 3 from the template's toolchain, `ps`, `lsof` and a complete readable Docker container view must be available. Missing tools, inaccessible observations, active users or unknown operations are refused, without installing tools or stopping services implicitly. The verified cached template supplies the native tooling, so the old APP does not need a manual upgrade-script patch. Source apply retains maintenance until the same plan is verified or recovered, and does not reopen traffic. Protected runtime projections, partial installations and server deployments retain their full controlled maintenance workflow. File recovery does not establish database recovery qualification.

Native conflict plans use exit 2 with a valid blocked JSON response; CLI preserves the plan binding and returns exit 1. Invalid inputs, download failures or native errors return exit 2. A successful check, plan, apply or recovery returns exit 0. The package/plan/native journal remain under `.peanut/upgrades/` for review and recovery.

The retired combined `github-ci` source bundles are removed from the current catalog. Existing installed Recipe baselines and customized workflows are preserved; adding a new Recipe refuses a colliding file instead of overwriting it.

The CLI has no npm runtime dependencies. It reads stable public Peanut application/release/Recipe protocols and does not import implementation source from Peanut Admin or either Core repository.

## Local development

```sh
npm test
npm run check
node bin/peanut.js --version
```

A checkout can be installed locally for CLI testing with `npm install -g .`. The team development policy is to use the newest approved CLI build from `dev`. Public distribution uses the same fixed tarball in GitHub Release and npm Registry, after the one-time npm bootstrap and OIDC binding are completed. `npm install -g @peanut-admin/cli` is supported only after the target version is confirmed in npm Registry; an unqualified development checkout is never a formal release.

## Public release contract

Peanut CLI is licensed under Apache-2.0 from the source commit introducing
the license declaration. New releases include the complete LICENSE, NOTICE
and THIRD_PARTY_NOTICES.md. The fixed release archive is accompanied by
`cli-release-sbom.spdx.json` (SPDX 2.3) and the existing per-file source receipt;
separately installed tools and downloaded artifacts retain their own licenses.
Previously published archives are not repacked or relicensed by this change.

`.github/workflows/release.yml` publishes only an annotated `vX.Y.Z` or `vX.Y.Z-rc.N` tag at the current `origin/main` commit in `peanut-business/peanut-cli`. The tag version must equal `@peanut-admin/cli`'s package version and its repository/public package identity. The GitHub-hosted job uses Node `22.23.2`, npm `11.15.0` and `npm run check`.

The job packs a temporary archive of that fixed source, adding only the actual source commit as `package.json.gitHead`. It verifies every declared package file against the source bytes and modes, including both `bin/peanut.js` and `bin/peanut-runner.js` mode `0755`, and records the archive SHA-256, SHA-512 SRI and per-file SHA-256 in `cli-release-source.json`. `gitHead` records source identity; content digests prove the selected bytes, not publisher authentication.

The workflow creates a GitHub Release carrying that exact tarball, source receipt and SPDX package inventory, then downloads all three assets and compares their bytes. An existing release must have the same tag, published/prerelease state and exactly matching assets; it is never overwritten. Stable tags create formal releases and `-rc.N` tags create prereleases. The next step publishes **that identical tarball** to npm Registry using GitHub Actions OIDC (`id-token: write`), without a long-lived npm publish token. Existing registry versions are accepted only when the package name, exact version and SHA-512 integrity match the GitHub archive; a differing immutable version fails instead of being overwritten. Stable versions use npm dist-tag `latest`, prereleases use `rc`. The GitHub Release may exist when the npm step fails; do not mark the entire release successful in this case. Inspect registry and the original workflow run before rerunning the same tag.

### 当前 npm 与 GitHub 发行合同

CLI 的唯一公开包名是 @peanut-admin/cli，GitHub 源仓为 peanut-business/peanut-cli。2026-11-12 已从 npm Registry 直接核实 latest=0.3.4、rc=0.3.4-rc.1；安装前仍应以实际 npm view 输出为准：

    npm view @peanut-admin/cli version dist-tags --json
    npm install -g @peanut-admin/cli

CLI 与 Code 脚手架、Core、模块和业务 APP 各自独立版本；不能用 CLI 发布替代应用首次安装、模块采用或项目升级。CLI 发行使用已登记的 GitHub 工作流 release.yml 与可信 npm OIDC 发行者。仅当前 npm 包名、同一固定发布归档、tag/源提交、GitHub Release 与 npm 实际 tarball/SRI 均核验通过，才算 CLI 两渠道完成。

以前 v0.3.3 的旧包名 @peanut/cli 和首次 npm 命名空间引导操作是历史记录，只在 Git 历史或旧发行回执里追溯，不是现在需要重复执行的日常步骤。不要再次手工 npm bootstrap、设置 Token、重发未改变版本或把旧包名复活。若发行失败，先查原 GitHub run/npm 公开对象及 OIDC 状态，只恢复缺失的一环；版本身份和摘要不一致时拒绝发布。

## Branches

- `dev`: development and integration
- `main`: release line

## Optional collaboration service: compatibility boundary

The current CLI wrapper validates only `peanut.collaboration.lifecycle.v1`. That is a **legacy APP protocol**, not the new direct-Compose contract in current Code/Hocuspocus. Do not run these wrapper commands against a new APP that no longer supplies this protocol, and do not weaken result validation to make it appear compatible.

For current Code, use the APP-owned `server/docker/scripts/configure-collaboration.py` contract and the matching Hocuspocus README/Compose configuration. PHP decides identity, tenant membership, owner and read/write permissions; Node executes trustworthy grants, rooms, expiry/revocation, synchronization, saving and draining. Ordinary startup has no global register/activate/deployment-prepare ceremony. A document-save prepare is a different protocol and remains necessary where implemented.

For an existing old APP that actually implements lifecycle.v1, the retained wrapper supports plan/enable/status/disable and requires explicit `--path`. It invokes that APP's ordinary single-link entry through Python with literal argv; it does not read secret files or call Node directly. Legacy enable performs its native preparation only; status without probe is not health. Disable keeps the original drain ID on unknown outcomes and requires the exact protocol-2 durable-drain and native-stop proof. Retaining compatibility commands does not authorize restarting a stopped environment.

Strict keys/types/action/exit consistency, signed and paired readiness, holder binding, failure and unknown behavior remain enforced by the existing validator. A malformed response fails closed. Updating this adapter to the new native contract is a separate implementation task; no new service capability or runtime qualification is claimed here.

</details>

## Runner R4: local-only deep evidence and native preflight

R4 is an extension alongside the frozen R0 L0 protocol. Existing paired runners
continue heartbeat/discovery/refresh without re-pairing or an agent update.
R4 commands run on the device that owns an admitted application binding.
They do not accept a remote shell, arbitrary download, SQL or apply task.

```sh
peanut-runner analyze --binding BINDING_ID --profile PROFILE
peanut-runner trust-preflight --binding BINDING_ID --ref vVERSION --php /absolute/path/to/php --profile PROFILE
peanut-runner trust-preflight --binding BINDING_ID --archive-sha256 ARCHIVE_SHA256 --metadata-sha256 METADATA_SHA256 --php /absolute/path/to/php --profile PROFILE
peanut-runner preflight --binding BINDING_ID --profile PROFILE
peanut-runner preflight-check --binding BINDING_ID --profile PROFILE
peanut-runner untrust-preflight --binding BINDING_ID --profile PROFILE
```

For an original development apply task whose native authorization never
started, stop the paired Runner and use the narrow local settlement command:

```sh
peanut-runner reconcile-unstarted --profile PROFILE --binding BINDING_ID --task TASK_ID --execution-id EXECUTION_ID --confirm-plan-sha256 PLAN_SHA256 --check
```

After the read-only proof succeeds, omit `--check` to send the signed
correction to a compatible center. This is not apply or recovery. The exact
original receipt, trust, clean source HEAD, root guard and native journal must
match; an execution plan, execution backup, journal authorization or partial
write prevents settlement. Keep the original task and its evidence. Only a
successful center acknowledgment permits the Runner to release the local
guard. A failed or unavailable acknowledgment leaves the operation frozen.

- With a center supporting instance evidence, pipe one local JSON object to
  `analyze --instances-stdin` with `binding_id`, `manifest_sha256`,
  `module_lock_sha256` and `instances` (see `lib/runner/contracts/r4/instances.json`).
  Use the current binding and its actual manifest and lock digests. Send counts
  and opaque identifiers only. Never include credentials, paths or raw records.
  Reports record local observations only and grant no write access. Analysis
  keeps its own receipt so the previous native plan remains available for checking.
- For one bound application with no instance plan, analysis can associate a
  previously saved local plan after native input recheck. A stale or mismatched
  target is reported as unknown. The older observation time remains in force.
  Multiple runtime instances and the delivery center never inherit a workspace
  plan. This does not run a new preflight or authorize any writes.
- Analyze hashes only safe managed inventory paths against recorded baseline
  bytes and projects module dependency declarations and fixed Core metadata.
  Duplicate ownership records are blocked evidence, not permission to pick a
  winner. App-owned files are not overwritten. Source/installed-package metadata
  does not establish live process loading. Frontend lock versions are not
  inferred from their digest. Links outside admitted Core roots remain unknown;
  no raw path specifications or package metadata contents are uploaded.
- Local trust is per binding/revision, root/scope, installation epoch, fixed
  archive and metadata bytes, and PHP binary hash. Prefer an exact official
  `--ref vVERSION`: the native published-release verifier resolves and checks
  the original release lock, Edition archive and metadata, then records fixed
  archive, canonical cache metadata and candidate-lock SHA-256 values. The plan
  invocation independently revalidates that same release and all three pins;
  it never converts an official release into a local development selection.
  For an explicitly local input the archive and metadata must already exist
  under the native `.peanut/upgrades/template-packages/<archive-sha256>/`
  cache. The directory
  `.peanut/upgrades/` must be Git-ignored and contain no tracked paths.
  Only native `peanut upgrade --plan` is invoked. No apply, install, migrate,
  build, reset, or arbitrary script invocation is exposed. The center's own
  application and ambiguous inventory are denied.
- A same-version, equivalent fixed input may return `up_to_date` without a plan.
  Do not manufacture a downgrade to force a plan. Native plans and engine
  bindings stay local; only bounded actions, status, hashes and counts are
  reported. `preflight-check` rechecks local inputs and the saved plan when
  present, including the saved engine binding and sealed cached engine files.
  Protected native-only paths are counted, not read by the observation probe;
  they still require the native full pre-state check under its own lock before
  any actual write. A partial observation is not full native qualification.
  The ordinary native CLI `peanut upgrade --verify-plan <original-plan>`
  reuses the saved verified engine and invokes only native verify, not apply
  or recover. None of these checks grants Runner apply permission.
- R4 sends a separate canonical signed report to the existing pinned HTTPS
  center. The server validates the active binding, revision, tenant, device,
  L0 manifest/lock evidence and report idempotence. A report is not an approval,
  runtime health check, or release qualification. Report freshness is independent
  of ordinary heartbeat. R5 requires separate authorization and write-security
  qualification; module writes remain prohibited.

## Runner R5: write-security qualification (not enabled)

\`peanut-runner write-readiness --binding BINDING_ID --profile PROFILE\` is a
local read-only check of the current admitted application and R4 receipt. It
does not generate a native plan, contact the center for write authority or run
apply/recover. R5 security/approval gates remain closed and
\`apply_authorized\` is always false. Existing L0 runners continue unchanged.

The independent R5 schema, root/delegated-key and actual TLS evidence
validators, and checkpoint ledger are source-level qualification primitives.
The live mTLS/key-custody, atomic approval/challenge/anchor and native
execution adapter must qualify separately before any write entry is enabled.

### 无迁移组件采用结果核销

仅当原生操作未开始或已明确验证成功、而服务恢复未完成时，停止对应 Runner 后使用 `peanut-runner adoption-reconcile --profile NAME --binding ID --task ID --check` 核对原任务与服务，随后以 `--confirm-plan-sha256 SHA` 替代 `--check` 恢复原运行集合并回执。实际数据库写入结果未知时拒绝此入口，保留维护现场；不得重新执行原采用任务。

For a development Runner that should accept source apply, recovery, and prepared adoption tasks for a single binding, start it with `--dev-local --dev-local-write-binding BINDING_ID`. This option is mutually exclusive with `--dev-local-write`. The bound task still requires the existing local scope and operation-specific checks. Git delivery uses its separate project grant.
