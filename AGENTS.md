# Development baseline

主 checkout 默认保持在 `dev`，仅以快进方式同步到已核实的 `origin/dev`。开发前阅读 [开发与发布流程](docs/DEVELOPMENT.md)，fetch 并核对 `origin/dev`、`origin/main` 和已部署版本。从最新已核实的 `origin/dev` 创建新的 `codex/` 分支和独立工作树。

功能通过 PR 进入 `dev`，以轻量门禁和变更相关检查验证后合入。PR 按可独立验证、回退的目标拆分，独立目标各自从最新已核实 `origin/dev` 开始并逐一合入；只有无法拆开的依赖才合并交付，不按改动数量设阈值。“从 GitHub 部署”或“更新机器”默认属于普通部署，不能推定为准备正式发布。

运行行为或安装包内容的更新通过适用门禁并合入 `dev` 后，默认自动尝试将确切 dev 包部署到 `aws-vps`、`MBP`，无须再问是否部署。`PC_AU` 仅跟随已正式提升的 `main`，普通 dev 部署不包含它。文档、开发规范与 CI 流程修改不触发设备预检或部署。用户明确“本次不部署”时，本次也不做生产预检。按 [普通部署流程](docs/DEVELOPMENT.md#deploy-to-devices) 复用已验证的确切 GitHub 包，先检查各节点真实活动，空闲节点独立推进，忙碌节点跳过或延后并报告。不得中断、取消或强制重启真实工作，不无限等待或自行创建定时重试。

只有用户明确要求正式发布时，才执行版本准备 PR、完整 Linux/macOS 发布验证、真机发布验收与确认，以及 `main` 和版本 tag 的提升。使用 npm 原生命令更新相关包版本及锁文件。固定候选和同一 tarball 完成验收后，取得用户对该候选及 tag 的明确确认，再由受信 `main` 发布工作流校验记录并原子快进和创建 tag。不得用 PR 合并、重打包或伪造验收替代。完整要求见 [正式发布流程](docs/DEVELOPMENT.md#prepare-versions-once-per-release)。

交付时核对本次适用的检查和最终 refs，仅快进主 checkout 到已核实的 `origin/dev`，报告分支、HEAD及实际部署结果。普通部署和纯开发交付均不得声称已正式发布。
