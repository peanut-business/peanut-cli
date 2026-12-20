#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import {
    commandExists, existingFileWithin, phpEnvironmentChecks, projectPath,
    readJsonObject, resolveWorkingRoot, validateReleaseVersions,
} from '../lib/protocol.js';
import { RecipeManager } from '../lib/recipe-manager.js';
import { createProject } from '../lib/create-project.js';
import { buildProject, parseBuildArguments } from '../lib/build-project.js';
import { upgradeProject } from '../lib/upgrade-project.js';
import { parseCollaborationArguments, serviceCollaboration } from '../lib/service-collaboration.js';
import { configureProject } from '../lib/configure.js';
import { parseCoreArguments, runCoreDev } from '../lib/core-dev.js';
import { MODULE_OPERATIONS, parseModuleArguments, runModule } from '../lib/module.js';
import { automaticEnvironment, inspectEnvironment } from '../lib/project-environment.js';

const toolRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI_VERSION = readJsonObject(path.join(toolRoot, 'package.json')).version;

const commandHelp = {
    create: {
        synopsis: 'peanut create <target> --name <name> --slug <slug> --package <vendor/name> [--edition standalone|multi-tenant] [--application-version <semver>] [--ref <version>] [--channel stable|prerelease]\n'
        + '       peanut create <target> --name <name> --slug <slug> --package <vendor/name> --edition standalone|multi-tenant --archive <template.tgz> --manifest <template.json>\n'
        + '       peanut create <target> --name <name> --slug <slug> --package <vendor/name> --edition standalone|multi-tenant --standard --plan [--module-release <tag>]\n'
        + '       peanut create <target> --name <name> --slug <slug> --package <vendor/name> --edition standalone|multi-tenant --plan --module-release <tag> [--module-preset standard|minimal] [--module-channel stable|prerelease] [--modules <optional-key,...>]\n',
        details: 'Interactive create prompts for an Edition when --edition is omitted; non-interactive create requires --edition.\n'
        + 'Edition, profile and workflow are fixed by the selected template package; an explicit mismatch is refused.\n'
        + 'Relative target, --archive, --manifest, --module-index, --module-php and --composition-stage paths use the current working directory.\n'
        + 'Create --demo none|workbench defaults to none; the selection is recorded and workbench data is seeded only during first installation.\n'
        + 'Standalone and multi-tenant are separate application artifacts and deployments; normal upgrades remain within the same Edition.\n'
        + 'Create defaults to the latest official stable template attachment. Local archives require their paired manifest. No Git clone, PHP, dependency installation, database or service operation occurs. Target must be absent or strictly empty, including hidden files.\n'
        + 'ST/MT create --standard --plan uses the selected stable template’s verified catalog pairing when available. Otherwise, specify --ref and --module-release to review an explicit pair. Prepare missing native dependencies in the staged consumer. PHP is discovered on v2; use --module-php to override it. Resume with --composition-stage <returned-stage>; approve with --plan-sha256 <reviewed-native-sha> instead of --plan. The approved source moves to the target for native first-install preparation. Offline input requires --module-index <json> --module-index-sha256 <trusted-sha> --module-channel prerelease and indexed TARs beside the index.\n',
    },
    upgrade: {
        synopsis: 'peanut upgrade [--check|--plan|--yes] [--ref <version-or-tag>] [--channel stable|prerelease] [--confirm-major-upgrade] [--path <application>]\n'
        + '       peanut upgrade [--check|--plan|--yes] --archive <template.tgz> --manifest <template.json> [--source-checkout <official-source-checkout>] [--baseline-mode-manifest <exact-old-release.json>] [--path <application>]\n'
        + '       peanut upgrade --apply-plan <plan> [--confirm-plan-sha256 <digest> --preserve-paths <paths|-> --replace-paths <paths|->] [--confirm-major-upgrade] [--path <application>]\n'
        + '       peanut upgrade --recover-plan <plan> [--path <application>]\n'
        + '       peanut upgrade --resolve-plan <plan> --confirm-plan-sha256 <sha256:...> --preserve-paths <paths|-> --replace-paths <paths|-> [--path <application>]\n'
        + '       peanut upgrade --verify-plan <plan> [--path <application>]\n'
        + '       peanut upgrade --journal-plan <plan> [--path <application>]\n'
        + '       peanut upgrade --authorize-plan <plan> --execution-id <exec_32hex> --confirm-plan-sha256 <sha256:...> [--path <application>]\n'
        + '       peanut upgrade --prune [--keep-backups <count>] [--path <application>] (read-only retention preview)\n'
        + '       peanut upgrade --restore-baseline <plan> --baseline-archive <file> --baseline-archive-sha256 <sha256> [--check] [--path <application>]\n'
        + '       peanut upgrade --retire-baseline <plan> --baseline-archive <file> --baseline-archive-sha256 <sha256> [--check] [--path <application>]\n'
        + '       Upgrade coordinator override: --coordinator-root <canonical-git-root> --coordinator-commit <40hex> --installation-source-commit <40hex> (all required; persisted for apply/recover).\n',
        details: 'Fixed-release APP discovery stays within the current major; development APP checks the latest published release. Applying a development source transition requires explicit --ref.\n'
        + 'Risk feature: cross-major upgrades may break custom business code, dependencies, APIs or migrations. Review the plan, keep a recoverable backup and resolve known risks before attempting apply.\n'
        + 'Relative --path, --archive, --manifest, --source-checkout, --baseline-mode-manifest and --coordinator-root paths use the current working directory. Relative --apply-plan and --recover-plan paths use the selected APP root.\n'
        + 'Cross-major apply requires --confirm-major-upgrade. AI/Agent operators must explain source to target, risks and plan and obtain human authorization before passing this flag; prior explicit authorization for this upgrade or a defined cross-major scope is sufficient, but generic development authorization is not.\n',
    },
};
const helpTopics = ['config', 'core', 'release', 'module', ...Object.keys(commandHelp)];

function usage(topic = null) {
    if (Object.hasOwn(commandHelp, topic)) {
        const { synopsis, details } = commandHelp[topic];
        process.stdout.write(`Usage: ${synopsis}\n${details}`);
        return;
    }
    if (topic === 'module') {
        process.stdout.write(
            '用法：peanut module <operation> [参数] [--root <APP目录>]\npeanut help module\n\n'
            + `操作：${MODULE_OPERATIONS.join(', ')}\n\n`
            + '默认向上查找 APP 根；在 .peanut/scaffold-baseline 内须用 --root 指定项目根。--root 自身相对当前工作目录解析。本地包及其他操作的参数原样传给 APP，操作参数帮助使用 peanut module <operation> --help。\n'
            + '本地 adopt/install/upgrade 的 TAR、pack 的 --output 等原生相对路径以 APP 根解析。\n'
            + '在线：peanut module upgrade|install peanut.file [--version 1.0.47] [--channel stable|prerelease] [--root APP]\n'
            + '发现更新：peanut module updates [--channel stable|prerelease] [--root APP]（只读、无需本机 PHP/环境登记；安装仍须原生预检）。\n'
            + '在线 upgrade 和 install 支持 --dry-run，由 APP 原生预检处理。\n'
            + '在线默认选择最高兼容稳定模块版本；精确 RC 也必须 --channel prerelease。仅使用 peanut-opensource/peanut-module-code 已发布 Release 的 module-release-index.json 和 tar 附件，并按 GitHub API assets[].digest 验证两者。缓存位于 APP .local/module-downloads，每次重新下载验 SHA；原生预检和受控写入负责 Edition、依赖、权限及已安装版本，禁止降级。\n'
            + '模块操作复用 APP scripts/project-env 选择 PHP，并通过 JSON stdin 调用 server/module，无需 HTTP 服务。新协议 v2 自动发现已安装工具，无需首次运行 peanut config；仅旧 APP 的本机 host 或需要指定特殊工具/Core 时才运行 peanut config。\n'
            + '模块包默认输出至 APP 配置 paths.release 下的 modules（默认 release/modules）；paths.release 相对 APP 根解析。操作结果和退出码由 APP 返回。\n',
        );
        return;
    }
    if (topic === 'core') {
        process.stdout.write(
            '用法：peanut core [status|path|release] [选项]\npeanut help core\n\n'
            + '查看或切换提供 scripts/core-dev 的项目（含生成 APP）的 Core 模式。普通子目录向上寻根；在 .peanut/scaffold-baseline 内须用 --path 指定项目根。\n\n'
            + '操作：\n'
            + '  status                            查看 PHP/Web Core 当前模式（local-path/release）与锁定版本同步状态（默认）\n'
            + '  path (link|local)                 一键切换为本地 Core 源码 path 软链开发模式（不修改 Git 清单）\n'
            + '  release (reset|unlink|fixed)      一键重置并同步回 composer.lock / package.json 锁定的正式发行版\n\n'
            + '选项：\n'
            + '  --path <目录>                     项目根（默认从当前目录向上自动查找）\n'
            + '  --core-php <目录>                 指定本地 PHP Core 目录（相对项目根）\n'
            + '  --core-web <目录>                 指定本地 Web Core 目录（相对项目根）\n'
            + '  --client <all|web,platform,pc,uniapp>  仅操作或检查指定前端端（默认 all）\n',
        );
        return;
    }
    if (topic === 'config') {
        process.stdout.write(
            '用法：peanut config [选项]\npeanut help config\n\n'
            + '为当前 Peanut Admin Code 项目或已创建应用选择本机已安装工具，并写入忽略目录 .local/toolchain/host.json；随后调用现有 scripts/project-env prepare。不会安装软件或修改全局 PATH。默认从当前目录向上查找所在项目根；在 .peanut/scaffold-baseline 内须用 --path 指定项目根。普通 config 保留原生 Core 选择；生成 APP 默认使用锁定依赖，可显式选择 path 联合开发。\n\n'
            + '路径基准：--path 相对当前工作目录；工具、Core 源码、缓存和输出参数相对所选项目根。host 中工具路径按 path_base（缺省为项目根），paths.release 和 core.php/web 按项目根。维护数据库登记与 SQL 快照使用绝对路径。已保存的 Core 目录为绝对路径，迁移工作区后重新 config 绑定。\n\n'
            + '选项：\n'
            + '  --path <目录>                   Code 或生成 APP 根，默认从当前目录向上查找\n'
            + '  --php <文件>                    PHP 可执行文件\n'
            + '  --node <文件>                   Node.js 可执行文件\n'
            + '  --npm <文件>                    npm 可执行文件\n'
            + '  --pnpm <文件>                   pnpm 可执行文件\n'
            + '  --composer <文件>               Composer 可执行文件或 PHAR\n'
            + '  --python <文件>                 Python 3 可执行文件\n'
            + '  --core-php <目录>               本地 PHP Core 源码目录（本机偏好）\n'
            + '  --core-web <目录>               本地 Web Core 源码目录（本机偏好）\n'
            + '  --core-mode <path|release>      显式切换本地源码或锁定发行版；release 不接受 Core 路径\n'
            + '  --release <路径>                release 输出根，默认 release（仅维护仓）\n'
            + '  --backups <路径>                backups 目录，首次默认 ../backups；启用数据库备份时须在源码与 release 外\n'
            + '  --release-database-registry <绝对文件>  可选维护数据库登记，与下两项配套\n'
            + '  --release-database-resource <ID>       维护数据库稳定资源 ID\n'
            + '  --release-database-sql <绝对文件>       制包前原生 SQL 快照，必须在源码与制品外\n'
            + '  --no-release-database-backup           关闭此前保存的制包数据库备份\n'
            + '  --pnpm-cache <路径>              pnpm 缓存目录\n'
            + '  --npm-cache <路径>               npm 缓存目录\n'
            + '  --composer-cache <路径>          Composer 缓存目录\n'
            + '  --extra-path <目录>              指定额外搜索目录，可重复\n'
            + '  --watch-path <路径>              登记环境指纹观察路径，可重复\n'
            + '  --yes                            跳过最终确认；仍预览、写配置并执行 prepare\n\n'
            + 'pnpm store、npm cache、Composer cache 各自优先使用显式目录或已有配置，再选已有可写系统缓存，最后使用项目或 Core scope 的本地缓存。\n\n'
            + '工具优先级：显式参数 > 已保存的有效绑定 > 自动发现；已有 host 中未改动的工具及路径设置会复用，不重复选择。失效绑定会报错，不静默改选。多个发现候选会提示选择；推荐版本差异只提示，manifest/平台及原生锁的实际兼容约束仍按 project-env 检查。npm/pnpm 使用同一所选 Node，Composer 使用所选 PHP。Core 工具要求分别从各自 composer.json/package.json 读取；不要求 Core 仓库包含 tools/toolchain.json 或 project-env。Core 源码目录只读，独立配置保存在 Code .local/toolchain/cores/<php|web>/host.json。\n',
        );
        return;
    }
    if (topic === 'release') {
        process.stdout.write(
            '用法：peanut release [选项]\npeanut help release\n\n'
            + '使用 Code 项目配置的工具环境调用其 scripts/build-scaffold-release，生成 Standalone 与 Multi-tenant 两个脚手架包；失败即停止。默认从当前目录向上查找 Code 根。\n\n'
            + '路径基准：--path、--internal-core-inputs 与 --api-tool-root 相对当前工作目录；--output 与 host.paths.release 相对选中的 Code 根。两种基准均支持绝对路径。\n\n'
            + '选项：\n'
            + '本地发行选项：\n'
            + '  --path <目录>                    Code 脚手架项目根，默认向上自动查找\n'
            + '  --plan                           只读列出固定输入、已有制品与待执行阶段\n'
            + '  --resume                         在保留原项目、输出和构建参数的情况下继续已知失败操作\n'
            + '  --version <版本>                 匹配 release-versions.json.scaffold_template\n'
            + '  --core-php <版本>                指定已发布 PHP Core 版本\n'
            + '  --core-web <版本>                指定已发布 Web Core 版本（六包同版）\n'
            + '  --with-local-core                随包携带配置登记的本地 Core\n'
            + '  --output <路径>                  输出根，默认 host.paths.release 或 ./release\n'
            + '  --overwrite                      替换已知产物；遇未知文件或目录拒绝\n\n'
            + '固定 Git/CI 维护选项：\n'
            + '  --source-commit <40hex>          由固定 Git 候选/CI 明确指定真实源码提交\n'
            + '  --workflow <none|runtime|full>    固定生产工作流投影；需与候选合同匹配\n'
            + '  --internal-core-inputs <回执>      消费固定内部候选的 Core 冻结回执；必须与该候选工作流组合使用\n'
            + '  --api-tool-root <目录>             固定 CI/API 工具入口根目录\n'
            + '高级选项用于已固定输入的维护流水线，普通本地发行无需填写；互斥或不完整组合会拒绝。\n\n'
            + 'Core 默认策略由目标脚手架决定：当前脚手架保留已锁定的本地归档，没有归档锁时解析正式稳定版。显式 --core-php/--core-web 选择公开版本，--with-local-core 从登记的 Core 源码准备开发输入。PHP 与 Web 版本独立，Web 六包保持同版。最终目录为 <output>/<版本>/standalone 和 multi-tenant。已存在同版本目录默认拒绝。可选 release_database_backup 维护配置启用后，在准备/双 Edition 制包前只导出一次原生 SQL；失败即停止，旧快照保存在 paths.backups，SQL 不进入应用包。备份默认关闭。Core 选择、来源和摘要写入包清单；归档模式携带已锁定的固定制品。此命令不发布或部署。\n',
        );
        return;
    }
    process.stdout.write(
        `Peanut CLI ${CLI_VERSION}\n`
        + 'Usage: peanut <command> [options]\n'
        + `       peanut help [${helpTopics.join('|')}]\n`
        + '       peanut module <operation> [args] [--root <application>]\n'
        + '       peanut module upgrade peanut.file [--version <semver>] [--channel stable|prerelease] [--dry-run] [--root <application>]\n'
        + '       peanut module install peanut.file [--version <semver>] [--channel stable|prerelease] [--root <application>]\n'
        + '       peanut module updates [--channel stable|prerelease] [--root <application>]\n'
        + '       peanut config [--path <project-root>] [--php <path>] [--node <path>] [--npm <path>] [--pnpm <path>] [--composer <path>] [--python <path>] [--core-php <path>] [--core-web <path>] [--core-mode path|release] [--release <path>] [--backups <path>] [--pnpm-cache <path>] [--npm-cache <path>] [--composer-cache <path>] [--extra-path <path>]... [--watch-path <path>]... [--yes]\n'
        + '       peanut core [status|path|release] [--path <project-root>] [--core-php <path>] [--core-web <path>] [--client <all|web,platform,pc,uniapp>]\n'
        + '       ' + commandHelp.create.synopsis
        + '       peanut doctor|status [--path <application>]\n'
        + '       peanut release [--path <scaffold>] [--version <semver>] [--core-php <version>] [--core-web <version>] [--with-local-core] [--output <path>] [--overwrite]\n'
        + '       ' + commandHelp.upgrade.synopsis
        + '       peanut service collaboration plan|enable|status|disable --path <application> [--configuration <non-secret-json>] [--expected-revision <n>] [--probe] [--drain-id <original-id>]\n'
        + '       peanut recipe list|status [<id>] [--path <application>]\n'
        + '       peanut recipe add app-ci|scaffold-ci [--path <repository>]\n'
        + '路径规则：--path 和 module --root 相对当前工作目录；release --output、config 的工具和 Core 源码相对所选项目根。详见各命令帮助。\n'
        + 'config 配置已安装工具并写入项目 .local/toolchain/host.json，不安装软件、不修改全局 PATH。缺省从 PATH 和常见安装目录发现工具；多个版本会交互选择，并显示推荐版本与实际版本差异。\n'
        + 'config 参数：--path 项目根；--php/--node/--npm/--pnpm/--composer/--python 指定对应可执行文件；--core-php/--core-web 指定本地 Core 仓库（可相对 Code 根输入，按绝对路径保存；新工作区或目录位置变化后重新 config 并指定当前 Core 位置）；--release/--backups 设置发行与备份目录；--pnpm-cache/--npm-cache/--composer-cache 设置缓存；--extra-path/--watch-path 可重复指定搜索与观察路径。优先级为显式参数 > 已保存的有效配置 > 自动发现；未改动的配置直接复用，不重复选择。详见 peanut help config。\n'
        + 'release 参数：--path 脚手架项目根（默认向上查找）；--version 指定版本，必须等于 release-versions.json.scaffold_template；--core-php/--core-web 固定已发行 Core 版本；--with-local-core 使用 config 选择的本地 Core 快照；--output 指定发行根；--overwrite 仅允许覆盖该版本可识别的脚手架产物，遇到未知文件拒绝。\n'
        + 'release 默认输出到项目 ./release/<版本>/standalone 和 multi-tenant；不会自动递增版本。\n'
        + commandHelp.create.details
        + commandHelp.upgrade.details,
    );
}

function output(result) { process.stdout.write(JSON.stringify(result, null, 4) + '\n'); }

function parseArguments(raw) {
    const arguments_ = [];
    let pathValue = null;
    for (let index = 0; index < raw.length; index += 1) {
        const argument = raw[index];
        if (argument === '--path' || argument.startsWith('--path=')) {
            if (pathValue !== null) throw new Error('PEANUT_DUPLICATE_PATH');
            pathValue = argument === '--path' ? (raw[++index] ?? '') : argument.slice(7);
            if (pathValue === '') throw new Error('PEANUT_PATH_REQUIRED');
        } else if (argument.startsWith('-')) {
            if (['--help', '-h'].includes(argument) && raw.length === 1) return { special: 'help' };
            if (argument === '--version' && raw.length === 1) return { special: 'version' };
            throw new Error('PEANUT_OPTION_UNSUPPORTED');
        } else {
            arguments_.push(argument);
        }
    }
    return { arguments: arguments_, pathValue };
}

function regularFile(file) {
    try {
        const stat = fs.lstatSync(file);
        return stat.isFile() && !stat.isSymbolicLink();
    } catch {
        return false;
    }
}

function parseCreateArguments(raw) {
    const target = raw[0] ?? '';
    if (target === '' || target.startsWith('-')) throw new Error('PEANUT_CREATE_TARGET_REQUIRED');
    const values = {};
    const map = new Map([
        ['--name', 'name'], ['--slug', 'slug'], ['--package', 'package'], ['--edition', 'edition'],
        ['--profile', 'profile'], ['--workflow', 'workflow'], ['--demo', 'demo'], ['--application-version', 'applicationVersion'],
        ['--archive', 'archive'], ['--manifest', 'manifest'], ['--ref', 'ref'], ['--channel', 'channel'],
        ['--module-preset', 'modulePreset'], ['--module-release', 'moduleRelease'], ['--module-channel', 'moduleChannel'],
        ['--module-index', 'moduleIndex'], ['--module-index-sha256', 'moduleIndexSha256'], ['--modules', 'modules'],
        ['--composition-stage', 'compositionStage'], ['--module-php', 'modulePhp'], ['--plan-sha256', 'planSha256'],
    ]);
    for (let index = 1; index < raw.length; index += 1) {
        const argument = raw[index];
        const equals = argument.indexOf('=');
        const flag = equals === -1 ? argument : argument.slice(0, equals);
        if (flag === '--plan' || flag === '--standard') {
            const key = flag.slice(2);
            if (equals !== -1 || values[key] !== undefined) throw new Error('PEANUT_CREATE_ARGUMENTS_INVALID');
            values[key] = true;
            continue;
        }
        const key = map.get(flag);
        if (!key || Object.prototype.hasOwnProperty.call(values, key)) throw new Error('PEANUT_CREATE_ARGUMENTS_INVALID');
        const value = equals === -1 ? (raw[++index] ?? '') : argument.slice(equals + 1);
        if (value === '') throw new Error('PEANUT_CREATE_ARGUMENTS_INVALID');
        values[key] = value;
    }
    if (values.workflow !== undefined && !['none', 'runtime', 'full'].includes(values.workflow)) {
        throw new Error('PEANUT_CREATE_WORKFLOW_INVALID');
    }
    if (values.demo !== undefined && !['none', 'workbench'].includes(values.demo)) {
        throw new Error('PEANUT_CREATE_DEMO_INVALID');
    }
    return { target, ...values };
}

async function chooseCreateEdition(options) {
    if (options.edition) return options;
    if (!process.stdin.isTTY || !process.stderr.isTTY) {
        throw new Error('PEANUT_CREATE_EDITION_REQUIRED');
    }

    process.stderr.write(
        'Choose application Edition:\n'
        + '  1) multi-tenant  Multi-tenant deployment with Platform and tenant management\n'
        + '  2) standalone    Single-tenant independent deployment\n'
        + 'The two Editions are generated, deployed, and upgraded separately.\n',
    );
    const prompt = createInterface({ input: process.stdin, output: process.stderr });
    try {
        const answer = (await prompt.question('Edition [1/2]: ')).trim().toLowerCase();
        const edition = answer === '1' || answer === 'multi-tenant'
            ? 'multi-tenant'
            : answer === '2' || answer === 'standalone'
                ? 'standalone'
                : null;
        if (edition === null) throw new Error('PEANUT_CREATE_EDITION_INVALID');
        return { ...options, edition };
    } finally {
        prompt.close();
    }
}

function parseUpgradeArguments(raw) {
    const values = {};
    const map = new Map([
        ['--path', 'path'], ['--ref', 'ref'], ['--channel', 'channel'], ['--apply-plan', 'applyPlan'], ['--resolve-plan','resolvePlan'],
        ['--recover-plan', 'recoverPlan'], ['--verify-plan','verifyPlan'], ['--journal-plan','journalPlan'], ['--confirm-plan-sha256', 'confirmPlanSha256'],
        ['--authorize-plan', 'authorizePlan'], ['--execution-id', 'executionId'],
        ['--preserve-paths', 'preservePaths'], ['--replace-paths', 'replacePaths'],
        ['--archive', 'archive'], ['--manifest', 'manifest'], ['--baseline-mode-manifest', 'baselineModeManifest'],
        ['--expected-archive-sha256','expectedArchiveSha256'],['--expected-metadata-sha256','expectedMetadataSha256'],['--expected-candidate-lock-sha256','expectedCandidateLockSha256'],
        ['--source-checkout', 'sourceCheckout'],
        ['--coordinator-root', 'coordinatorRoot'], ['--coordinator-commit', 'coordinatorCommit'],
        ['--installation-source-commit', 'installationSourceCommit'],
        ['--check', 'check'], ['--plan', 'plan'], ['--yes', 'yes'], ['--confirm-major-upgrade', 'confirmMajorUpgrade'],
        ['--prune', 'prune'], ['--keep-backups', 'keepBackups'],
        ['--restore-baseline', 'restoreBaseline'], ['--baseline-archive', 'baselineArchive'], ['--baseline-archive-sha256', 'baselineArchiveSha256'],
        ['--retire-baseline', 'retireBaseline'],
    ]);
    for (let index = 0; index < raw.length; index += 1) {
        const argument = raw[index];
        const equals = argument.indexOf('=');
        const flag = equals === -1 ? argument : argument.slice(0, equals);
        const key = map.get(flag);
        if (!key || Object.hasOwn(values, key)) throw new Error('PEANUT_UPGRADE_ARGUMENTS_INVALID');
        if (key === 'check' || key === 'plan' || key === 'yes' || key === 'confirmMajorUpgrade' || key === 'prune') {
            if (equals !== -1) throw new Error('PEANUT_UPGRADE_ARGUMENTS_INVALID');
            values[key] = true;
        } else {
            const value = equals === -1 ? (raw[++index] ?? '') : argument.slice(equals + 1);
            if (!value || value.startsWith('--')) throw new Error('PEANUT_UPGRADE_ARGUMENTS_INVALID');
            values[key] = value;
        }
    }
    if ((values.restoreBaseline && values.retireBaseline)
        || ((values.restoreBaseline || values.retireBaseline) && (Object.keys(values).some(key => !['path', 'restoreBaseline', 'retireBaseline', 'baselineArchive', 'baselineArchiveSha256', 'check'].includes(key))
            || !values.baselineArchive || !/^[a-f0-9]{64}$/.test(values.baselineArchiveSha256 ?? '')))
        || (!values.restoreBaseline && !values.retireBaseline && (values.baselineArchive !== undefined || values.baselineArchiveSha256 !== undefined))
        || (values.prune && Object.keys(values).some(key => !['path', 'prune', 'keepBackups'].includes(key)))
        || (!values.prune && values.keepBackups !== undefined)
        || [values.check, values.plan, values.applyPlan, values.resolvePlan, values.recoverPlan, values.verifyPlan, values.journalPlan, values.authorizePlan, values.yes].filter(Boolean).length > 1
        || (values.authorizePlan && (Object.keys(values).some(key => !['path','authorizePlan','executionId','confirmPlanSha256','confirmMajorUpgrade'].includes(key)) || values.executionId?.length!==37 || !/^exec_[a-f0-9]{32}$/.test(values.executionId ?? '') || values.confirmPlanSha256?.length!==71 || !/^sha256:[a-f0-9]{64}$/.test(values.confirmPlanSha256 ?? '')))
        || (!values.authorizePlan && values.executionId !== undefined)
        || ((values.applyPlan || values.resolvePlan || values.recoverPlan || values.verifyPlan || values.journalPlan) && (values.ref || values.channel || values.archive || values.manifest || values.baselineModeManifest || values.sourceCheckout))
        || (['expectedArchiveSha256','expectedMetadataSha256','expectedCandidateLockSha256'].some(k=>values[k]!==undefined)
            && (!values.ref||(!values.check&&!values.plan)||values.archive||values.manifest||!['expectedArchiveSha256','expectedMetadataSha256','expectedCandidateLockSha256'].every(k=>/^[a-f0-9]{64}$/.test(values[k]??''))))
        || (values.sourceCheckout && (!values.archive || !values.manifest || values.ref || values.channel))
        || ((values.confirmPlanSha256 || values.preservePaths || values.replacePaths) && !values.applyPlan && !values.resolvePlan && !values.authorizePlan)) {
        throw new Error('PEANUT_UPGRADE_ARGUMENTS_INVALID');
    }
    return values;
}

async function main() {
    if (process.argv[2] === 'help') {
        const topic = process.argv[3];
        if (process.argv.length > 4 || (topic && !helpTopics.includes(topic))) throw new Error('PEANUT_HELP_TOPIC_INVALID');
        usage(topic);
        return 0;
    }
    if (process.argv[2] === 'core') {
        const raw = process.argv.slice(3);
        if (raw.some((item) => ['--help', '-h'].includes(item))) { usage('core'); return 0; }
        const result = await runCoreDev(parseCoreArguments(raw));
        output(result);
        return result.status === 'ok' ? 0 : 1;
    }
    if (process.argv[2] === 'module') {
        const raw = process.argv.slice(3);
        if (raw.length === 0 || (raw.length === 1 && ['--help', '-h'].includes(raw[0]))) {
            usage('module');
            return 0;
        }
        return runModule(parseModuleArguments(raw));
    }
    if (process.argv[2] === 'release') {
        if (process.argv.slice(3).some((item) => ['--help', '-h'].includes(item))) { usage('release'); return 0; }
        const result = await buildProject(process.argv[2], parseBuildArguments(process.argv.slice(3)));
        output(result);
        return ['blocked', 'failed', 'resume_required'].includes(result.status) ? 1 : 0;
    }
    if (process.argv[2] === 'service') {
        if (process.argv[3] !== 'collaboration') throw new Error('PEANUT_SERVICE_UNSUPPORTED');
        const { result, exitCode } = serviceCollaboration(parseCollaborationArguments(process.argv.slice(4)));
        output(result);
        return exitCode;
    }
    const commandTopic = process.argv[2];
    if (Object.hasOwn(commandHelp, commandTopic) && process.argv.length === 4
        && ['--help', '-h'].includes(process.argv[3])) {
        usage(commandTopic);
        return 0;
    }
    if (process.argv[2] === 'create') {
        const createOptions = await chooseCreateEdition(parseCreateArguments(process.argv.slice(3)));
        const result = await createProject(createOptions);
        output(result);
        return result.status === 'blocked' ? 1 : 0;
    }
    if (process.argv[2] === 'upgrade') {
        const result = await upgradeProject(parseUpgradeArguments(process.argv.slice(3)));
        output(result);
        return ['blocked', 'source_identity_mismatch', 'source_identity_unknown', 'source_range_unsupported', 'source_ahead', 'source_diverged', 'explicit_release_ref_required', 'confirmation_required'].includes(result.status) ? 1 : 0;
    }
    if (process.argv[2] === 'config') {
        const raw = process.argv.slice(3);
        let configRoot = process.cwd();
        let pathSeen = false;
        const options = {};
        const allowed = new Map([
            ['--path', null], ['--php', 'php'], ['--node', 'node'], ['--npm', 'npm'], ['--pnpm', 'pnpm'],
            ['--composer', 'composer'], ['--python', 'python3'], ['--core-php', 'corePhp'], ['--core-web', 'coreWeb'],
            ['--core-mode', 'coreMode'],
            ['--release', 'releasePath'], ['--backups', 'backupsPath'], ['--pnpm-cache', 'pnpmCache'],
            ['--npm-cache', 'npmCache'], ['--composer-cache', 'composerCache'], ['--extra-path', 'extraPaths'],
            ['--watch-path', 'watchPaths'], ['--yes', 'yes'],
            ['--release-database-registry', 'releaseDatabaseRegistry'], ['--release-database-resource', 'releaseDatabaseResource'],
            ['--release-database-sql', 'releaseDatabaseSql'], ['--no-release-database-backup', 'noReleaseDatabaseBackup'],
        ]);
        for (let index = 0; index < raw.length; index += 1) {
            const split = raw[index].indexOf('=');
            const flag = split < 0 ? raw[index] : raw[index].slice(0, split);
            if (['--help', '-h'].includes(flag)) { usage('config'); return 0; }
            const key = allowed.get(flag);
            if (key === undefined) throw new Error('PEANUT_CONFIG_ARGUMENTS_INVALID');
            if (key === 'yes' || key === 'noReleaseDatabaseBackup') {
                if (split !== -1 || Object.hasOwn(options, key)) throw new Error('PEANUT_CONFIG_ARGUMENTS_INVALID');
                options[key] = true;
                continue;
            }
            const value = split < 0 ? (raw[++index] ?? '') : raw[index].slice(split + 1);
            if (!value) throw new Error('PEANUT_CONFIG_ARGUMENTS_INVALID');
            if (key === null) {
                if (pathSeen) throw new Error('PEANUT_CONFIG_ARGUMENTS_INVALID');
                pathSeen = true;
                configRoot = value;
            }
            else if (['extraPaths', 'watchPaths'].includes(key)) (options[key] ??= []).push(value);
            else {
                if (Object.hasOwn(options, key)) throw new Error('PEANUT_CONFIG_ARGUMENTS_INVALID');
                options[key] = value;
            }
        }
        output(await configureProject(resolveWorkingRoot(pathSeen ? configRoot : null), options));
        return 0;
    }
    const parsed = parseArguments(process.argv.slice(2));
    if (parsed.special === 'help') { usage(); return 0; }
    if (parsed.special === 'version') {
        process.stdout.write(`Peanut CLI ${CLI_VERSION}\n`);
        return 0;
    }
    const arguments_ = parsed.arguments;
    if (arguments_.length === 0) { usage(); return 0; }

    const root = resolveWorkingRoot(parsed.pathValue);
    const recipes = new RecipeManager(toolRoot);
    const command = arguments_[0];

    if (command === 'recipe') {
        const action = arguments_[1] ?? '';
        const id = arguments_[2] ?? null;
        if (arguments_.length > 3 || (action === 'list' && id !== null)) {
            throw new Error('PEANUT_ARGUMENTS_INVALID');
        }
        if (action === 'list') output({ available: recipes.catalog() });
        else if (action === 'status') {
            const states = [];
            for (const recipe of id === null ? Object.keys(recipes.catalog()) : [id]) {
                states.push(recipes.status(root, recipe));
            }
            output({ recipes: states });
        } else if (action === 'add' && id !== null) output(recipes.add(root, id));
        else throw new Error('PEANUT_RECIPE_COMMAND_UNSUPPORTED');
        return 0;
    }

    if (arguments_.length !== 1 || !['doctor', 'status'].includes(command)) {
        throw new Error('PEANUT_COMMAND_UNSUPPORTED');
    }

    const manifestPath = projectPath(root, '.peanut/application-manifest.json');
    const application = fs.existsSync(manifestPath) ? recipes.application(root) : null;
    if (application === null && !regularFile(projectPath(root, 'scaffold/application-template-inventory.json'))) {
        throw new Error('APPLICATION_MANIFEST_REQUIRED');
    }

    const versionsPath = projectPath(root, 'release-versions.json');
    existingFileWithin(root, versionsPath, 'VERSION_CONTRACT_REQUIRED');
    const versions = validateReleaseVersions(readJsonObject(versionsPath));
    const recipeStates = Object.keys(recipes.catalog()).map((id) => recipes.status(root, id));

    if (command === 'status') {
        output({
            cli_version: CLI_VERSION,
            kind: application === null ? 'source_checkout' : 'application',
            application: application?.application ?? null,
            scaffold: application?.template ?? null,
            generation_source: application?.generation_source ?? null,
            versions,
            recipes: recipeStates,
            upgrade_state_present: fs.existsSync(projectPath(root, '.peanut/upgrades')),
        });
        return 0;
    }

    const hostPath = projectPath(root, '.local/toolchain/host.json');
    const host = regularFile(hostPath) ? readJsonObject(hostPath) : null;
    // A configured APP uses its own selected toolchain, not the shell's PATH.
    const toolAvailable = (name) => {
        if (!host) return commandExists(name);
        const argv = host.commands?.[name];
        if (!Array.isArray(argv) || argv.length === 0
            || argv.some(item => typeof item !== 'string' || item === '')) return false;
        const executable = path.resolve(root, host.path_base ?? '.', argv[0]);
        const result = spawnSync(executable, [...argv.slice(1), '--version'], {
            stdio: 'ignore', timeout: 10000, shell: false,
        });
        return result.status === 0;
    };
    const environment = automaticEnvironment(root) ? inspectEnvironment(root) : null;
    const checks = environment ? { native_environment: environment.status === 'ok' } : {
        ...phpEnvironmentChecks(), tool_node: toolAvailable('node'),
        tool_npm: toolAvailable('npm'), tool_pnpm: toolAvailable('pnpm'),
    };
    for (const file of [
        'server/composer.json', 'server/composer.lock', 'web/package.json', 'web/pnpm-lock.yaml',
        'modules.lock', 'RELEASE_METADATA.json', 'resources/project-resources.json',
        'scripts/project-composer', 'scripts/scaffold-upgrade',
    ]) {
        const target = projectPath(root, file);
        checks[file] = regularFile(target);
        if (checks[file]) {
            existingFileWithin(root, target, 'DOCTOR_INPUT_INVALID');
            if (file.endsWith('.json') || (file.endsWith('.lock') && file !== 'web/pnpm-lock.yaml')) {
                readJsonObject(target);
            }
        }
    }
    checks.recipe_installation_complete = !recipeStates.some((state) => state.status === 'recovery_required');
    const ok = !Object.values(checks).includes(false);
    output({
        status: ok ? 'ok' : 'incomplete',
        scope: 'local tooling and metadata; no dependency install, network or runtime health check',
        checks,
        ...(environment ? { environment } : {}),
    });
    return ok ? 0 : 1;
}

try {
    process.exitCode = await main();
} catch (error) {
    let { message } = error;
    if (message.startsWith('PEANUT_BUILD_RESUME_REQUIRED:')) {
        message = message.replace(/^PEANUT_BUILD_RESUME_REQUIRED: peanut release --path "(?:[^"\\]|\\.)*" --resume;/,
            'PEANUT_BUILD_RESUME_REQUIRED: repeat the original command with --resume and the same project, --output and build options;');
    } else if (message === 'PEANUT_BUILD_RESUME_OPERATION_NOT_FOUND_FOR_CURRENT_INPUTS') {
        message += ': check the original project, --output and build options';
    }
    process.stderr.write(`peanut: ${message}\n`);
    process.exitCode = 2;
}
