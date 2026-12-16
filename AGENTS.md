# peanut-cli

**最高研发基准条款：Core 提供底层依赖、Scaffold 提供通用底座、Module 应用开发并发行共用能力、业务应用基于脚手架安装模块后实现业务。**

**层级定位（跨层编排 CLI）**：Peanut CLI 是独立公开产品线，提供全局 `peanut` 命令、CLI UX、本地诊断、产品发现/编排与版本化可选 Recipes；不是新的业务实现层，不维护共用 Module 功能或 APP 行业规则。后续规则不得与上述分工冲突；仅按实际变化与授权执行对应层的创建、安装、升级或发行，禁止因单个 Module 变更重制 Scaffold 或 Core。

## Boundaries

- Do not depend on the private `peanut-admin-project` repository at runtime or package time.
- Do not import implementation source from `peanut-admin-code`, PHP Core, or Web Core. Shared behavior must be expressed through stable public files/protocols or independent protocol validators with compatibility tests.
- Peanut Admin and both Core repositories never import CLI implementation code.
- CLI versions are independent from Peanut Admin, scaffold, Core, downstream APP, and Recipe versions.
- Recipes have independent version identity and baseline. Installing or updating a Recipe must not silently claim or overwrite downstream-owned files.
- Do not expose placeholder success for unimplemented `create`, `upgrade`, remote download, release, or publish flows.

## Git and release

- `dev` is the development/integration branch; `main` is the release branch.
- Never force-push or rewrite shared history.
- Tags, GitHub Releases, npm publication, deployment, and package-signing are separate publication effects.
