# 模块维护

- 本目录对应 `https://github.com/Triner/hg_module`，发布物仅为红果模块 ZIP、SHA-256 和 `latest.json`，不要添加或发布应用程序、APK、DLL/SO、设备状态、令牌或视频文件。
- `main.js` 和 `manifest.json` 是发布源码；不要把上级目录的诊断包、临时运行目录或安装备份提交进本仓库。
- 功能变更发布前递增 `manifest.json` 的数字版本，保留 `-DQ` 后缀；已存在的版本 Release 不覆盖。
- 沿用现有模块测试；发布流程及更新助手有具体回归风险时补充对应测试。Windows 更新助手不得在播放器运行时替换模块，必须保留校验、备份及恢复行为。
- 修改模块后运行 `node --test diagnostics/*.test.cjs`；修改打包脚本后运行 Python 打包测试；修改 Windows 更新助手后在 Windows PowerShell 5.1 下运行 `tests/test_updater.ps1`。
- 仓库没有程序发布流程。Windows 自动更新助手只用于本机，不增加应用构建步骤。
