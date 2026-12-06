# 红果模块

用于小果影视的红果 JS 模块。本仓库只发布模块及维护工具，不包含 APK、DLL/SO、用户账号、设备会话或视频文件。

## 下载与更新

- [最新模块 ZIP](https://github.com/Triner/hg_module/releases/latest/download/hongguo-module.zip)
- [全部版本与更新记录](https://github.com/Triner/hg_module/releases)
- [自动更新版本信息](https://github.com/Triner/hg_module/releases/latest/download/latest.json)
- [发布任务状态](https://github.com/Triner/hg_module/actions)

在小果影视的模块管理中导入 ZIP，覆盖更新后重启应用。Android、电视等设备仍通过模块管理导入；Android 实机尚未验证。模块功能与修复说明见 [使用说明](使用说明.md)。

## Windows 自动更新

安装助手后，每次 Windows 登录及每 30 分钟检查一次 GitHub Releases。应用正在运行时只下载并校验更新，完全退出后由下一次定时检查安装；从已接入的桌面快捷方式启动时，也会在打开播放器前安装已经下载好的更新。启动时不等待网络请求。

助手校验 ZIP 的 SHA-256、大小、各文件摘要、模块 ID、版本和 API，再安装到实际的 `modules/hongguo`。不降级、不替换运行中的模块、不更新应用核心。安装时备份整个旧模块目录，异常时恢复旧目录；网络失败保留原版。摘要用于传输完整性校验，信任来源仍是本 GitHub 仓库和 HTTPS。

下载或克隆本仓库后，在 PowerShell 中运行：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\install-windows-updater.ps1 -ApplicationPath 'D:\soft\com.yingshib.xg\guoapp.exe'
```

默认模块目录为 `%APPDATA%\com.yingshib.xg\modules\hongguo`，默认助手目录为 `%LOCALAPPDATA%\HongguoModuleUpdater`。便携版需通过 `-ModuleDirectory` 指定实际模块目录。安装脚本备份配置及原桌面快捷方式，再注册当前用户的计划任务。

手动检查、查看日志、停用：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File "$env:LOCALAPPDATA\HongguoModuleUpdater\update-module.ps1" -Config "$env:LOCALAPPDATA\HongguoModuleUpdater\config.json"
Get-Content -LiteralPath "$env:LOCALAPPDATA\HongguoModuleUpdater\updater.log" -Tail 20
powershell -NoProfile -ExecutionPolicy Bypass -File "$env:LOCALAPPDATA\HongguoModuleUpdater\uninstall-windows-updater.ps1"
```

助手安装记录在 `installation.json`，最近一次模块备份路径在 `last-update.json`；模块备份目录名称以 `.hongguo-backup-` 开头，位于原模块目录的同级目录。恢复旧模块前先停用助手并退出播放器，再按记录恢复，防止又被自动升级。

已发布的模块包不包含更新助手。助手脚本如有改动，需要重新运行安装脚本；模块本身的后续版本会自动下载。

## 发布新版

修改 `main.js`，并递增 `manifest.json` 的版本号，例如 `1.0.16-DQ`。提交并推送到 `main` 后，GitHub Actions 自动执行：

1. 运行模块回归及打包检查。
2. 生成可重复构建的版本 ZIP、固定名称 ZIP、SHA-256 文件和 `latest.json`。
3. 创建对应版本的 GitHub Release，并将它标记为最新版。

同一版本的 Release 不会被覆盖。只改代码不升版本时会运行测试，但不会重发已有版本。修复后需要递增版本号；错误版本应以更高版本发布修正。

无需配置服务器、SSH 密钥或额外的仓库 Token。Actions 使用 GitHub 为该任务提供的 `GITHUB_TOKEN`；发布任务只申请 `contents: write`。Windows 下载公开 Release 不需要登录 GitHub。

```powershell
node --test diagnostics/*.test.cjs
python -m unittest discover -s tests -p 'test_*.py'
python scripts/build_release.py
git add main.js manifest.json
git commit -m 'Fix playback and bump module version'
git push origin main
```

如只是更新说明或测试，版本可以不变。真实网络和播放器解码验证仍由维护者在发布前执行，CI 的离线回归不能代替上游接口实测。

## 许可

保留模块现有的 GPL-3.0 许可与源码中的第三方许可声明，见 [LICENSE](LICENSE)。
