# Palm 自动汉化（palm-auto-zh）

为 [Palm](https://github.com/signup098ezxs/Palm)（Palm Mod Manager）提供**自动检测更新 + 自动汉化**的开源方案。

不修改官方 `palm.exe`，官方自动更新照常工作；每次通过本项目的启动器打开官方 Palm 时，脚本会把界面中的模组名称、简介、作者的话、说明文档、更新日志、模组包名称与简介等替换成中文，并在官方更新到新版本后自动适配。

> 声明：本项目与 Palm、Rockstar Games、Take-Two 均无关联；仓库只包含我们自己的脚本、启动器、安装脚本和译文词库，**不包含官方程序或修改版 exe**。

## 功能

- **自动检测更新**：记录官方 `palm.exe` 的 SHA-256 与版本号；官方自动更新完成后，脚本检测到 exe 变化会提示并继续以汉化方式启动新版。
- **自动汉化**：通过 WebView2 本地调试端口拦截 `ipc.localhost` 数据并替换为中文，不改动官方文件。
- **覆盖内容**：
  - 发现 / 搜索 / 已安装列表：模组名称（显示为「中文名（英文原名）」）、简介、作者的话
  - 模组详情页：README 说明文档（保留 Markdown 结构）、更新日志（最新几个版本）
  - 模组包页面：模组包名称、简介、版本历史说明与变更列表
- **预置词库**：随包附带 `zh-seed/` 预置译文（约 9400 条），新用户首次打开大部分内容直接显示中文。
- **在线补译**：预置词库没有覆盖的新模组/新说明会自动联网翻译（必应 → MyMemory → 有道），并缓存到本地，之后秒开。
- **本地缓存**：`%APPDATA%\app.palm.modmanager\zh-cache.json`（与语言设置无关，只在中文界面生效）。

## 下载与安装

### 方式一：发布包（推荐，已内置便携 Node，解压即用）

1. 打开 [Releases](../../releases) 页面，下载最新发布包 `palm-auto-zh-v1.0.0.zip`（约 40MB，内含便携版 Node.js，不需要自己装 Node）。
2. 解压得到 `palm-auto-zh` 文件夹，把它放到官方 Palm 的安装目录里（和 `palm.exe` 同级，例如 `D:\YX\palm\palm-auto-zh`；放在其他位置也可以）。
3. 进入 `palm-auto-zh` 文件夹，双击 **`安装汉化.bat`**：
   - 自动定位官方 `palm.exe` 并写入 `palm-path.txt`（找不到时会提示你粘贴路径）；
   - 创建桌面和开始菜单快捷方式 **Palm 自动汉化**；
   - 如果已有原版 `Palm` 快捷方式，也会改为自动汉化启动，避免误点旧图标看到英文；
   - 按提示回车即可立即启动。
4. 以后从桌面 **Palm 自动汉化**（或原 Palm 快捷方式）打开即可。

> 使用前请先关闭已经打开的 Palm。

### 方式二：从源码仓库安装（需要 Node.js）

1. 下载本仓库 ZIP 并解压（或 `git clone`）。
2. 双击 `安装汉化.bat`。
3. 如果本机没有 Node.js，安装脚本会提示自动下载便携版 `node.exe`（约 100MB）到 `node\` 目录；也可以取消后自行到 <https://nodejs.org/> 安装 Node.js 再运行。

## 工作原理

1. `launch-palm.vbs` 隐藏启动 `palm-auto-zh.js`。
2. 脚本找到官方 `palm.exe`（`palm-path.txt` → 同目录/上级目录 → 注册表卸载项 → 常见安装路径），给 WebView2 加上本地调试端口参数后启动官方 Palm。
3. 脚本通过 CDP 拦截 `ipc.localhost` 的响应，把其中的模组/文档/模组包数据替换为中文后交给界面。
4. 每次启动对比官方 exe 的哈希与版本号（记录在 `%APPDATA%\app.palm.modmanager\palm-auto-zh\state.json`）；发现官方更新时记录日志并弹窗提示，然后继续汉化新版。
5. 官方 Palm 的“启动时检查更新”保持开启。如果更新器在更新后自己拉起了一个没有带调试端口的 Palm，脚本会自动关闭它并带上汉化重新启动。

## 文件说明

| 文件 | 说明 |
| --- | --- |
| `palm-auto-zh.js` | 主脚本：检测更新、CDP 注入、翻译与缓存 |
| `launch-palm.vbs` | 启动器：优先使用 `node\node.exe`，其次系统 Node，隐藏运行主脚本 |
| `安装汉化.bat` / `install.ps1` | 一键安装：定位 Palm、检查 Node、创建快捷方式 |
| `卸载汉化.bat` / `uninstall.ps1` | 卸载快捷方式并恢复原版快捷方式（不删除官方 Palm 和缓存） |
| `zh-seed/part-*.json` | 预置词库（仓库内分卷；加载时自动合并） |
| `zh-seed.json` | 发布包内的合并版预置词库（若存在则优先读取） |
| `palm-path.txt` | 安装时生成的官方 `palm.exe` 路径（不要提交到 Git） |

运行数据（日志、状态、锁）保存在 `%APPDATA%\app.palm.modmanager\palm-auto-zh\`，不写入安装目录，因此 Palm 安装在 `Program Files` 下也能正常运行。

## 常见问题

**首次打开某个模组说明要等一会儿？**
预置词库未覆盖的新说明需要联网翻译，界面会显示“正在加载简介”，通常几秒到几十秒；译好后会缓存，下次秒开。可在 `%APPDATA%\app.palm.modmanager\palm-auto-zh\update.log` 查看运行日志。

**官方更新后汉化会失效吗？**
只要官方没有大改 IPC 接口或页面结构，脚本无需更新即可继续汉化新版。如果官方大改导致部分内容未翻译，欢迎提 Issue 或更新脚本。

**翻译来源与隐私**
预置词库之外的新文本会发送给必应网页翻译（失败时依次尝试 MyMemory、有道）进行机器翻译；不会上传你的模组文件、存档或个人信息。翻译缓存只保存在本机。

**如何卸载？**
运行 `卸载汉化.bat` 即可删除快捷方式并恢复原版快捷方式；然后删除 `palm-auto-zh` 文件夹。官方 Palm 不受影响。翻译缓存位于 `%APPDATA%\app.palm.modmanager\zh-cache.json`，可自行删除。

**安全软件提示？**
脚本使用 VBS + PowerShell 启动隐藏进程并开启 WebView2 调试端口，个别安全软件可能提示；源码全部公开，可自行审阅。

**必须用中文界面吗？**
脚本只在检测到界面语言为中文时生效；把 Palm 设置里的语言改成 English 即可看到原版英文内容。

## 开源协议

本项目代码与词库以 [MIT License](LICENSE) 开源。发布包中附带的 Node.js 运行时遵循其自身许可，详见 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)。
