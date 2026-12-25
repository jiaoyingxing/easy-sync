# 易同步（EasySync）

<p>
  <a href="https://github.com/jiaoyingxing/easy-sync/releases"><img alt="Release downloads" src="https://img.shields.io/github/downloads/jiaoyingxing/easy-sync/total.svg?style=flat-square&label=Release%20downloads&logo=github" height="24" /></a>
  <a href="https://github.com/jiaoyingxing/easy-sync/releases"><img alt="Last release" src="https://img.shields.io/github/release-date/jiaoyingxing/easy-sync?style=flat-square&label=Last%20release&logo=github" height="24" /></a>
  <a href="https://community.obsidian.md/plugins/easy-sync"><img alt="Obsidian 社区插件" src="https://img.shields.io/badge/Obsidian-Community%20Plugin-7C3AED?style=flat-square&logo=obsidian&logoColor=white" height="24" /></a>
  <img alt="Obsidian 版本要求" src="https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fraw.githubusercontent.com%2Fjiaoyingxing%2Feasy-sync%2Fmain%2Fmanifest.json&query=%24.minAppVersion&label=Obsidian&suffix=%2B&color=7C3AED&logo=obsidian&logoColor=white&style=flat-square" height="24" />
  <a href="./LICENSE"><img alt="License" src="https://img.shields.io/github/license/jiaoyingxing/easy-sync?style=flat-square" height="24" /></a>
  <a href="#易同步easysync"><img alt="CN 中文版" src="https://img.shields.io/badge/CN-%E4%B8%AD%E6%96%87%E7%89%88-d32f2f?style=flat-square" height="24" /></a>
  <a href="#easysync"><img alt="EN English" src="https://img.shields.io/badge/EN-English-2f6fed?style=flat-square" height="24" /></a>
</p>

EasySync 让你在电脑、手机和平板之间轻松同步 Obsidian 仓库。

不设服务器，无需复杂配置，登录 OneDrive 直接同步。

支持双向与单向同步两种模式。

## 目录 / Table of contents

| 中文 | English |
| --- | --- |
| [1. 安装与首次配置](#1-安装与首次配置) | [1. Installation and usage](#1-installation-and-usage) |
| [2. 数据与隐私](#2-数据与隐私) | [2. Data and privacy](#2-data-and-privacy) |
| [3. 按需配置与同步范围](#3-按需配置与同步范围) | [3. Configuration and sync scope](#3-configuration-and-sync-scope) |
| [4. 冲突如何处理](#4-冲突如何处理) | [4. How conflicts are handled](#4-how-conflicts-are-handled) |
| [5. 从其他方式迁移](#5-从其他方式迁移) | [5. Migrating from other sync methods](#5-migrating-from-other-sync-methods) |
| [6. 使用须知](#6-使用须知) | [6. Usage notes](#6-usage-notes) |
| [7. 常见问题](#7-常见问题) | [7. FAQ](#7-faq) |
| [8. 许可与支持](#8-许可与支持) | [8. License and support](#8-license-and-support) |

## 1. 安装与首次配置

> [!WARNING]
> **⚠️ 用前必读**
> 1. **不要和其他同步方式混用。** 不要把仓库放进 iCloud、OneDrive 客户端等云盘的同步目录，也不要让 Obsidian Sync、Remotely Save 等其他同步工具管理同一个仓库。两个同步程序同时改同一批文件，会互相冲突，甚至出现文件删了又传、传了又删的“回流”现象。你的仓库放在一个普通本地文件夹里，只交给 EasySync 管理即可。
> 2. **每台设备都要分别设置。** 同步不是在一边设置好就自动生效的：每台设备上都要安装 EasySync、登录同一个 OneDrive 账号，并各自完成设置、执行同步。
> 3. **不需要安装 OneDrive。** 插件直接连接你的 OneDrive 账号，安装插件、登录就够了，不依赖 OneDrive 客户端。
> 4. **各设备的仓库名必须一致。** 名字不同会被当成两个互不相干的仓库，不会互相同步。仓库改名和多个仓库的用法见 [1.5 节](#15-多个仓库仓库改名与加入已有云端仓库)。
> 5. **先在内容最全的设备上做首次同步：确认插件给出的同步计划后点“确认执行”，等这台设备显示“同步完成”或“已同步”，再到其他设备建立同步。** 首次同步会建立基线，比日常同步慢，是正常的。

### 1.1 安装插件

在 Obsidian 中打开：

**设置 → 第三方插件 → 浏览 → 搜索 EasySync → 安装并启用**

需要 Obsidian `1.11.4` 或更高版本。

也可以从 [GitHub Releases](https://github.com/jiaoyingxing/easy-sync/releases) 手动安装：下载 `main.js`、`manifest.json` 和 `styles.css`，放入：

```text
<你的仓库>/.obsidian/plugins/easy-sync/
```

然后在 Obsidian 中启用插件。

### 1.2 准备本地仓库

首次使用前，为重要仓库保留一份独立备份。仓库放在哪里、各设备如何命名，见上面[“用前必读”](#1-安装与首次配置)的第 1、4 条。

### 1.3 登录 OneDrive

打开：

**Obsidian 设置 → EasySync → OneDrive 账号 → 登录**

登录会拉起系统浏览器完成 Microsoft 授权；移动端在授权完成后按页面提示返回 Obsidian 即可。当前设备无法完成跳转时，可以改用“输入代码登录”。

### 1.4 完成第一次同步

在内容最完整的设备上打开要同步的仓库，点“立即同步”。EasySync 会先展示同步计划，确认前不会上传、覆盖、移动或删除任何文件；想先排除某些文件夹或大文件，可以在计划页点“调整范围”。核对后点“确认执行”，等界面显示“同步完成”或“已同步”，再到其他设备同步。

还没有内容的新设备，先创建一个同名空仓库，安装并登录 EasySync，点“立即同步”，等云端文件下载完。如果云端已有同名在用仓库，新设备会直接连接它并显示首次同步计划；云端只有在用但名字不同的仓库（包括只差大小写）时，会出现加入选择页，见 [1.5 节](#15-多个仓库仓库改名与加入已有云端仓库)。

从旧版升级时，请先更新其他设备，再按提示确认改用新版同步方式。如果这个仓库此前用 Remotely Save 同步且未开启远端加密，首次同步可能询问是否自动迁移旧仓库，无需重新上传（条件和限制见 [5.2](#52-从-remotely-save-插件迁移)）。

首次同步要扫描全部文件并建立基线，文件多或网络慢时，会比之后的同步慢很多。

### 1.5 多个仓库、仓库改名与加入已有云端仓库

以下规则适用于 OneDrive；WebDAV 为实验性支持，不会跟随仓库改名。

#### 1.5.1 用多个仓库

一个 OneDrive 账号可以同步多个仓库，每个仓库用不同名字。每台要同步这个仓库的设备，都要分别安装、启用 EasySync，并各自登录、同步。

仓库名在账号内不能重复，只是大小写不同也算重名；同一个仓库在各设备上必须逐字同名，空格、标点、全半角不同都算不同名字。设备名字相同，同步的就是同一个云端仓库；各仓库的笔记、同步记录和设置相互独立，想再建一个独立仓库，换个没用过的名字即可。

#### 1.5.2 给仓库改名

先把所有同步这个仓库的设备升级到最新版 EasySync，等正在进行的同步结束。改名只在一台设备上发起：关闭这台设备上的仓库窗口（或切到其他仓库），在 Obsidian 的“管理仓库…”里改名后重新打开。桌面端也可以退出 Obsidian，改好仓库文件夹名再打开；打开仓库后点“立即同步”。

不要用“新建仓库再复制内容”代替改名。

改名成功后，其他设备下次同步时会看到“仓库需要改名”（没开自动同步时，点一次“立即同步”即可），按提示把本机仓库改成同一个新名字，重新打开后继续同步。

旧名字不会马上空出来：要等所有用新版 EasySync 同步过这个仓库的设备都确认新名字，暂时没打开的旧设备也算在内。不能手动提前空出，也不会超时自动空出；不再用的设备，请先在 EasySync 里退出登录或重置同步状态。不要直接在 OneDrive 网页或客户端修改云端目录名；如果已经改了，EasySync 会停下并让你选择“恢复原名”或“采用新名”。

#### 1.5.3 加入已有的云端仓库

新设备加入时要用云端仓库当前的名字。如果云端已有同名在用仓库，在本机新建一个逐字同名的空仓库，安装并登录 EasySync 后点“立即同步”。EasySync 会直接连接它并显示首次同步计划，确认前不会改动文件。

如果云端只有在用但名字不同的仓库，首次同步会出现选择页：把本机仓库改成其中一个名字，重新同步即可加入；也可以把当前名字作为新仓库开始同步，两者互不相通。

改名前的旧名即使仍被云端保留，也不能用来加入：首次同步会提示“仓库名称不可用”，不会出现选择页。选择页只列出在用的其他仓库，不含保留的旧名和遗留目录。当前名字与已有仓库只差大小写时，不能当作新仓库；请改成云端仓库的实际名字加入，或换一个没用过的名字。

首次同步因断网、超时等临时问题失败或被取消时，保持仓库名不变并按提示重试，不要改名、新建仓库或重置同步状态。“仓库名称不可用”不是临时问题，见 [7.6 节](#76-首次同步提示仓库名称不可用怎么办)。

EasySync 只能接入由它创建并同步的云端仓库。你在 OneDrive 里另建的普通文件夹，EasySync 不会识别或使用；如果事先把笔记复制进 `应用/EasySync/vaults/<仓库名>/files/`，首次同步会提示“仓库名称不可用”。要迁移已有仓库，请保留本机内容和独立备份，按[第 5 节](#5-从其他方式迁移)从本机完成首次同步，不要先手工复制到 EasySync 的云端目录。

## 2. 数据与隐私

### 2.1 云端文件在哪里

EasySync 把每个仓库分别存放在 OneDrive 的应用目录中（OneDrive 界面为英文时显示为 `Apps`）：

```text
应用/EasySync/vaults/<仓库名>/files/<你的文件路径>
```

例如：

```text
应用/EasySync/vaults/我的笔记/files/项目/计划.md
```

`files` 目录就是仓库里参与同步的文件，可在 OneDrive 网页版或客户端查看。云端目录的位置和层级由 EasySync 固定，不支持自定义。同级的 `.easy-sync` 目录保存同步状态，请不要手动修改、移动或删除其中的文件。

### 2.2 数据如何传输

同步文件保存在你自己的 OneDrive 账号中。EasySync 直接连接 Microsoft 登录和 Microsoft Graph，不经过任何第三方中转服务器，同步路径限制在应用目录 `应用/EasySync/` 内。每次上传前会重新计算文件的内容哈希，确认内容没有在中途变化；下载的文件覆盖本机文件前，也会先复核一遍。

同一局域网内，如果有电脑登录同一账号、同步同一仓库且开着 Obsidian，手机下载达到“触发文件大小”（默认 8 MB）的文件时，会直接从电脑取；连不上就自动改从 OneDrive 取。这就是“局域网加速”（实验性，默认开启）：配对信息经你自己的 OneDrive 目录交换，文件内容只在两台设备之间直连传输，不经过第三方服务器。不需要时可以在设置 → 维护 → 实验性里关闭。

插件先经 GitHub 原始文件检查最新版本号，失败再经公共 CDN（jsDelivr），只读取版本号；侧栏出现更新提示后，才会从 GitHub Releases 读取该版本的更新说明。整个过程不上传任何内容；检查失败则一小时后静默重试。

当前 Microsoft 授权包括：

- `Files.ReadWrite.AppFolder`：读写 EasySync 的 OneDrive 应用目录；
- `Files.Read`：完成文件读取和下载；
- `User.Read`、`offline_access`：确认当前账号并维持登录状态。

没有遥测、广告或行为分析；诊断日志保存在本地插件目录，诊断报告只在你主动生成时才写入仓库，内容已脱敏，不含笔记内容和账号凭据。源码公开在 GitHub，供用户审查。

### 2.3 找回文件与备份说明

EasySync 删除云端文件或文件夹后会留下找回线索，可在“同步回收站”（设置 → 维护 → 高级）里找回。记录保留约 30 天，恢复后会在下一次同步回到本机。

在文件右键菜单里打开“找回历史版本”，可以看到 OneDrive 自动保存的版本、本机保留的更早版本（最多 8 个、保留 30 天），以及冲突中被舍弃的本机版本。恢复只会生成副本，不会覆盖现有文件。

不过，找回和回收站都不能替代独立备份——重要内容请定期备份到同步工具管理不到的位置。

## 3. 按需配置与同步范围

- 仓库中的普通文件与文件夹——笔记、图片、音频、PDF、附件等——默认双向同步，无需额外配置；
- 除此之外的 Obsidian 内容默认不同步，可在设置页“同步范围”中按需开启。

其他选项可以按需要开启：

| 设置 | 在哪里 | 说明 |
| --- | --- | --- |
| 同步模式 | 登录 | 默认双向同步；可改为单向同步，见 [3.3](#33-同步模式双向与单向) |
| 社区插件 | 社区插件同步 | 插件文件可逐项同步；各插件的 `data.json` 由“社区插件数据”单独控制 |
| 社区插件数据 | 社区插件同步 | 各插件的 `data.json` 可逐项选择；开启此项的设备共用一份设置，任一处的修改会替换其他设备上的设置，需按设备区分的插件请勿纳入 |
| 不同步的文件夹、不同步的大文件 | 同步范围 | 只影响当前设备；被排除的文件夹和超过大小上限的文件不参与同步，也不会从本机或云端删除，Obsidian 文件列表里会标 ⊘ |
| 同步内容 | 同步范围 | EasySync 自同步（默认开启）、编辑器设置、外观、主题与代码片段、快捷键、书签和核心插件等内容均可独立控制 |
| 自动同步 | 自动同步 | 总开关下，“启动后立即同步”“定时同步”“修改后触发同步”三条通道分别配置；关闭后仍可手动点击“立即同步” |
| 自动处理 | 自动同步 | “合并不重叠的文本修改”默认开启；“将云端删除同步到本机”默认关闭，无法证明安全时仍会转为冲突或待处理 |
| 状态图标 | 显示 | 默认开启；在右下角常驻显示同步状态，点击可立即同步或查看详情；各图标的含义见同一页的“图标含义” |
| 通知横幅 | 显示 | 默认“全部”；可改为“仅重要”或“关闭”；登录过期等关键提醒始终显示 |
| 局域网加速 | 维护 → 实验性 | 默认开启；手机在同一局域网内可以直接从电脑取文件，见 [2.2](#22-数据如何传输) |
| 诊断日志 | 维护 | 默认关闭；排查同步问题时开启并生成诊断报告 |

设置按仓库、按设备保存在插件数据中（如不同步的文件夹、通知横幅等级）；不会自动改变其他设备或其他仓库的配置。

### 3.1 会同步的 Obsidian 配置（白名单）

开启对应选项后，以下 `.obsidian` 中的对象会同步：

- 编辑器设置（`app.json`）
- 外观设置（`appearance.json`）
- 主题（`themes/`）与代码片段（`snippets/`）
- 快捷键（`hotkeys.json`）
- 核心插件启用状态（`core-plugins.json`）
- 书签（`bookmarks.json`）
- 社区插件：本设备已参与同步的插件的三个文件（`main.js`、`manifest.json`、`styles.css`）；插件数据（`data.json`）需在“社区插件数据”中另行选中，开启此项的设备共用一份设置
- EasySync 自身：插件文件会同步到其他设备，由“同步范围”页的“EasySync 自同步”开关控制（默认开启）

社区插件的**启用状态不属于同步范围**，各设备可以分别启用或停用。卸载也只影响当前设备：只要还有设备在同步这个插件，云端副本就会被补回来。要彻底删除，请先在每台设备上卸载，再到设置 → 社区插件同步 → 管理社区插件，用行内的删除图标清理云端副本。

注意：即使开启了“合并不重叠的文本修改”，`.obsidian` 中的文件也不会自动合并——那里的冲突始终由你选择保留本机或云端。

### 3.2 不参与同步的内容

- `.obsidian` 白名单之外的所有文件——插件在其插件目录中生成的配置、缓存、会话记录等，以及配置目录根级的其他文件——默认只留在当前设备；
- 点开头的隐藏文件夹（如 `.git`、`.trash`）默认不参与普通同步；`.trash/`、`.DS_Store`、`Thumbs.db` 默认排除；
- EasySync 自身的状态、缓存、日志与恢复副本永远不参与同步；
- “不同步的文件夹”可以把已参与同步的普通文件夹排除在本设备之外：只影响当前设备，不会删除本机或云端的任何文件。

> 需要跨设备共享的内容，请放在普通可见文件夹中。

### 3.3 同步模式：双向与单向

默认“双向同步”：本机和云端的改动互相同步。设置页的“同步模式”里可以切换为“单向同步”：

- 本机不再主动向云端上传笔记与附件；云端修改或删除的文件，本机也会跟着更新或删除；
- 新建的文件会原样留在本机；已修改的文件会恢复成云端版本，你的修改另存为一份副本。它们都会列在同步面板里，可选择上传到云端或留在本机；
- 只作用于笔记与附件；插件与其他配置不受影响，继续照常同步。

适合“一台设备维护内容、其他设备只取用”的用法。切换需要手动确认；切回双向同步时，本机尚未上传的内容会全部同步到云端。

### 3.4 释放本地空间与仅云端文件（仅 OneDrive）

空间紧张的设备上，可以把暂时不用的附件从本机删掉、只保留云端那一份，需要时再下载回来。

- **释放**：在 Obsidian 文件列表里右键一个普通附件（手机上长按），选“释放本地空间（保留云端）”。本机副本直接删除、不进回收站，云端文件和其他设备不受影响。不设文件大小下限；Markdown（`.md`）、画布（`.canvas`）、数据库（`.base`）和以点号开头的目录不提供。条件不满足时菜单项会置灰并写明原因。
- **取回**：右键这一行选“下载到本机”，或用命令面板里的“下载回本机：全部仅云端文件”一次取回；50 MB 起的文件会先打开详情卡让你确认大小。同步不会自动把已释放的文件下载回来。
- **删除**：在这一行上选“删除”才会删除云端副本（移入 OneDrive 回收站），删除后无法从本机恢复。

释放后，文件列表里会保留一行“仅云端”：蓝云图标表示已释放，蓝色下载箭头表示正在下载，橙色断云表示云端已经没有这个文件。插件会记住“本机没有”是你主动释放的，不会把它当成删除去动云端副本。不过释放期间云端是这份文件唯一的副本，引用它的笔记会显示缺失——重要内容仍请保留独立备份。

## 4. 冲突如何处理

EasySync 记录每个文件上一次成功同步的内容作为基线，用内容哈希分别比较本机和云端各发生了什么变化。

以下情况可以自动处理：

- 只有一端修改；
- 两端内容实际完全一致；
- 两端修改同一份文本，但修改位置互不重叠；
- 文件或文件夹只发生改名、移动，内容未变化且身份能够确认；
- 云端已删除、本机自共同基线后未修改，并且你已授权相应处理方式。

以下情况通常需要人工决定或重新核对：

- 两端修改了同一行或相互重叠的内容；
- 没有可靠的共同版本；
- 图片、PDF、压缩包等二进制文件同时变化；
- Obsidian 管理的配置文件在两端发生冲突；
- 文件改名或移动的同时内容也发生变化、目标位置已被占用，或无法唯一确认原文件身份；
- 文件在计划生成后又被继续编辑，或当前账号、仓库范围、云端版本已经变化。

EasySync 不会因为某个文件“看起来更新”就直接覆盖另一端。

两边内容有冲突时，除了“保留本机”“保留云端”，还可以选“同时保留”：本机版本留在原处，云端版本另存为同目录下的一份冲突副本，两份都留下。如果这个文件在两端路径不同、内容也有分歧，同样提供这三个选项。

冲突中选择“保留云端”时，被舍弃的本机版本会先自动留一份本机备份；舍弃的内容和已删除的文件，都可以用[第 2.3 节](#23-找回文件与备份说明)的找回入口拿回来。

## 5. 从其他方式迁移

如果你原本使用其他同步方式，可以按下面的步骤迁移。迁移期间请记住三件事：保留原仓库和独立备份；不要让两种同步工具同时管理同一个本地仓库；启动首次同步后，如果计划里出现预期之外的大量上传、下载或冲突，先取消，检查仓库名、目录层级、同步范围和加密状态再重来。

### 5.1 从 OneDrive 应用迁移

如果仓库就在 OneDrive 同步目录里：先确认 OneDrive 已同步完成、所有文件都完整下载（不是云端占位符）；关闭 Obsidian、暂停 OneDrive，把整个仓库复制到不受 OneDrive 管理的普通本地目录，再用 Obsidian 打开副本。

安装并启用 EasySync，登录原仓库所在的 OneDrive 账号，点击“立即同步”，确认首次同步计划并等待上传完成。确认云端内容完整、同步正常后，再处理原 OneDrive 目录中的旧仓库。

### 5.2 从 Remotely Save 插件迁移

**自动迁移（推荐）**：登录 OneDrive 后，EasySync 会检测 OneDrive 应用目录里有没有 Remotely Save 建立的同名仓库——检测到时先提示一句，并在从未同步过的仓库**首次同步时**弹出选择：

- **迁移**：把旧仓库整体并入 EasySync 的云端目录，不需要重新上传。与云端一致的文件按现状登记、不再上传；有差异的文件会列在同步计划里，经你逐条确认后执行——确认后不可撤回（OneDrive 回收站除外）。迁移前请先在其他设备上停用 Remotely Save；迁移完成后 EasySync 还会再提醒一次。
- **直接同步**：忽略旧仓库，从当前本机内容开始，此后不再询问。
- 暂时不想决定：关闭询问即可，本轮不同步，下次首次同步时会再问。

如果 EasySync 的云端目录里已经有内容（例如另一台设备已经同步过这个仓库），首次同步不会提供自动迁移：可以改为直接同步。你的内容不会有任何改动。其余自动迁移失败时，也可以稍后再试。

> 提醒：如果 Remotely Save 开启了远端加密，云端内容是密文，自动迁移不适用——EasySync 检测到加密仓库时不会出现迁移询问，请直接采用下面的手动迁移方式。

**手动迁移（备用）**：先完成最后一次同步并确认成功，然后停用所有设备上的 Remotely Save。如果启用了远端加密，先用 Remotely Save 把仓库完整还原到本地。之后在这台内容完整的本机仓库上点击“立即同步”，由 EasySync 完成首次同步上传。

### 5.3 从 iOS 的 iCloud 迁移

不要先关闭 iCloud。在“文件”App 确认 `iCloud 云盘/Obsidian/<你的仓库名>/` 已完整下载，仍在云端的内容可长按选“保留下载”。然后在 Obsidian 创建一个同名、不存储到 iCloud 的本地仓库并关闭 Obsidian，把原仓库根目录下的全部内容复制进这个新仓库（位于 `我的 iPhone/Obsidian/<你的仓库名>/` 或 `我的 iPad/Obsidian/<你的仓库名>/`）。

重新打开 Obsidian，确认笔记、附件和文件夹完整后，再安装 EasySync 并执行首次同步。iCloud 与 EasySync 使用的 OneDrive 是两个独立云端，因此仍需完成一次首次上传；原 iCloud 仓库应保留到 EasySync 上传完成且再次同步结果稳定后，再决定是否删除。

## 6. 使用须知

EasySync 是跨设备文件同步工具，不是多人实时协作系统，也不要在多台设备上同时编辑同一个文件。

## 7. 常见问题

### 7.1 可以同步多个仓库吗？

可以。数量取决于 OneDrive 存储空间。每个仓库用不同名字，就各自独立同步；多台设备用同一个仓库名，就同步同一个仓库。命名、改名和加入已有仓库见 [1.5 节](#15-多个仓库仓库改名与加入已有云端仓库)。

### 7.2 数据安全吗？有端到端加密吗？

EasySync 不提供端到端加密：云端副本是原始文件，保存在你自己的 OneDrive 里，可以随时查看。

文件只保存在你的 OneDrive 账号中，EasySync 直连 Microsoft，不经过第三方服务器。删除等敏感操作有确认和保护，误删的文件可在“同步回收站”找回约 30 天，也可按账号策略从 OneDrive 回收站恢复。OneDrive 账号自身的登录保护和两步验证也能保护这些文件，建议开启两步验证。

### 7.3 为什么不支持 S3、Google Drive 等其他云端？

EasySync 以 OneDrive 为主：增量核对、分片上传、变更检测都基于 OneDrive 官方接口的机制实现，不是换个服务器地址就能支持的。

WebDAV 目前只有试验性支持，仍在测试阶段，稳定性和功能都不如 OneDrive（例如删除后不进回收站，也没有历史版本），不建议作为日常主力。

如果你正在使用其他同步方案，[第 5 节](#5-从其他方式迁移)的迁移指南覆盖了从 OneDrive 目录、Remotely Save 和 iCloud 转入的路径。

### 7.4 EasySync 收费吗？

不收费。EasySync 按 [MIT License](LICENSE) 开源，全部功能免费。

### 7.5 为什么上传很快，下载却很慢？

上传直连微软的存储服务，下载则来自微软的文件分发站，线路质量由网络环境决定，插件无法控制。蜂窝信号弱、晚间高峰或运营商线路差时，下载可能只有几十 KB/s，甚至间歇失败；这不是插件故障，中断后会从断点继续。

身边有一台登录同一账号、同步同一仓库的电脑时，让手机和它连同一个局域网，并保持电脑上的 Obsidian 打开：达到触发大小的文件会直接从电脑取，不走这段线路（见 [2.2](#22-数据如何传输)）。

长期很慢时，按顺序尝试：

1. **换 DNS**：手机在 Wi-Fi 设置里改（iPhone 为“配置 DNS”，安卓为“私有 DNS”），电脑在网络设置或路由器里改。国内推荐 223.5.5.5（阿里）或 119.29.29.29（腾讯），海外推荐 1.1.1.1 或 8.8.8.8——默认 DNS 解析不到分发站时，换公共 DNS 常常就能解决。
2. **检查代理与防火墙**：确认规则没有漏掉或拦下微软下载域名 `my.microsoftpersonalcontent.com`；某些网络下让它走代理反而更稳。
3. **换网络或错峰再同步**：换个 Wi-Fi 或避开高峰，常常自己就恢复了。
4. **（电脑端）修改 hosts**：把 `my.microsoftpersonalcontent.com` 指向可达的 IP。有门槛、可能随微软调整失效，仅作最后手段。

仍无改善，请按[第 8 节](#8-许可与支持)反馈并附上诊断报告，便于分清线路问题与插件问题。

### 7.6 首次同步提示“仓库名称不可用”怎么办？

这表示这个名字已被云端仓库使用或保留（包括改名前的旧名），不是网络临时错误。先保留本机内容和独立备份，不要反复重置同步状态，也不要删除 OneDrive 里的目录。

如果本机内容完整、只是想开始同步：把本机仓库改成一个没用过的名字，再按首次同步流程同步。EasySync 会新建自己的云端仓库，不会接管或自动删除原来的云端目录。

如果本机内容不完整，或你确认云端没有占用这个名字：先不要继续改名或删除，生成诊断报告并反馈，查清云端目录状态后再处理。

## 8. 许可与支持

EasySync 采用 [MIT License](LICENSE) 开源。

- 遇到问题：先在 EasySync 设置中生成“诊断报告”，提交问题时附上完整报告；反馈请提交到 [GitHub Issues](https://github.com/jiaoyingxing/easy-sync/issues)。
- 产品交流：小红书搜索 **焦应行** 🔍

---

# EasySync

EasySync keeps your Obsidian vault in sync across your computer, phone, and tablet.

No server, no complex setup — sign in to OneDrive and sync.

Two-way and one-way sync modes are both supported.

## Table of contents

- [1. Installation and usage](#1-installation-and-usage)
- [2. Data and privacy](#2-data-and-privacy)
- [3. Configuration and sync scope](#3-configuration-and-sync-scope)
- [4. How conflicts are handled](#4-how-conflicts-are-handled)
- [5. Migrating from other sync methods](#5-migrating-from-other-sync-methods)
- [6. Usage notes](#6-usage-notes)
- [7. FAQ](#7-faq)
- [8. License and support](#8-license-and-support)

## 1. Installation and usage

> [!WARNING]
> **Read this first**
> 1. **Don't mix it with other sync methods.** Don't put your vault inside a cloud-synced folder such as iCloud or the OneDrive client, and don't let other sync tools such as Obsidian Sync or Remotely Save manage the same vault. When two sync programs change the same files, they conflict with each other — files can even end up deleted, re-uploaded, and deleted again in a loop. Keep your vault in a plain local folder and let EasySync be the only tool managing it.
> 2. **Set up every device separately.** Setting it up on one device doesn't make sync work everywhere: on each device you need to install EasySync, sign in to the same OneDrive account, configure its own settings, and run the sync.
> 3. **You don't need the OneDrive app.** The plugin connects to your OneDrive account directly — installing EasySync and signing in is all it takes; it doesn't rely on the OneDrive client.
> 4. **Use the same vault name on every device.** Vaults with different names are treated as two unrelated vaults and never sync with each other. For renaming a vault and using multiple vaults, see [section 1.5](#15-multiple-vaults-renaming-and-joining-an-existing-cloud-repository).
> 5. **Run the first sync on the device with the most complete content: review the sync plan the plugin shows and select “Confirm and execute”, then wait for this device to show “Sync complete” or “Synced” before setting up sync on your other devices.** The first sync builds the baseline and is slower than everyday syncs — that's normal.

### 1.1 Install the plugin

In Obsidian, open:

**Settings → Community plugins → Browse → Search for EasySync → Install and enable**

EasySync requires Obsidian `1.11.4` or later.

For manual installation, download `main.js`, `manifest.json`, and `styles.css` from [GitHub Releases](https://github.com/jiaoyingxing/easy-sync/releases) and place them in:

```text
<your-vault>/.obsidian/plugins/easy-sync/
```

Then enable EasySync in Obsidian.

### 1.2 Prepare your vault

Keep an independent backup of important vaults before you start. Where the vault should live and how to name it on each device: see items 1 and 4 of [**Read this first**](#1-installation-and-usage) at the top.

### 1.3 Sign in to OneDrive

Open:

**Obsidian Settings → EasySync → OneDrive account → Log in**

Sign-in opens your system browser for Microsoft authorization; on mobile, return to Obsidian when prompted after authorization. If this device cannot complete the redirect, use **Enter a code** instead.

### 1.4 Run the first sync

Open the vault on the device with the most complete content and select **Sync now**. EasySync shows the sync plan first; nothing is uploaded, overwritten, moved, or deleted until you confirm. To exclude some folders or large files first, select **Adjust scope** on the plan page. When the plan looks right, select **Confirm and execute** and wait until the status shows **Sync complete** or **Synced**, then sync your other devices.

If a new device has no content yet, create an empty vault with the same name, install EasySync and sign in, select **Sync now**, and wait for the cloud files to finish downloading. If the cloud already has an active EasySync repository with the same name, the new device connects to it directly and shows the first-sync plan; if the cloud only has active repositories under different names (including names that differ only in letter case), a join choice screen appears — see [section 1.5](#15-multiple-vaults-renaming-and-joining-an-existing-cloud-repository).

When upgrading from an older version, update EasySync on your other devices first, then confirm the switch to the new sync method when prompted. If this vault previously synced with Remotely Save and remote encryption is off, the first sync may ask whether to adopt the old repository automatically — no re-upload needed (conditions and limits in [5.2](#52-from-remotely-save)).

The first sync scans every file and builds a baseline, so it takes noticeably longer than later syncs on large vaults or slow networks.

### 1.5 Multiple vaults, renaming, and joining an existing cloud repository

These rules apply to OneDrive; WebDAV is experimental and does not follow repository renames.

#### 1.5.1 Using multiple vaults

One OneDrive account can sync multiple vaults, each with a different name. Every device that syncs a vault must have EasySync installed and enabled separately, with its own sign-in and sync setup.

Repository names cannot be repeated within one account; names that differ only in letter case count as duplicates. The same vault must use exactly the same name on every device — differences in spaces, punctuation, or full-width versus half-width characters all count as different names. Devices using the same vault name sync the same cloud repository; each repository keeps its own notes, sync records, and settings. To start another independent repository, choose a name that has never been used.

#### 1.5.2 Renaming a vault

First update EasySync to the latest version on every device that syncs this vault, and wait for any sync in progress to finish. Start a rename on one device only: close this vault's window on that device (or switch to another vault), rename the vault in Obsidian's vault manager, and reopen it. On desktop you can also quit Obsidian, rename the vault folder, and open it again; select **Sync now** once the vault is open.

Don't use "create a new vault and copy the content" as a rename.

Once the rename succeeds, other devices show **Repository needs rename** the next time they sync (if auto sync is off, select **Sync now** once), follow the prompt to give the local vault the same new name, reopen it, and continue syncing.

The old name does not become available right away: every device that has synced this vault with the newer EasySync must confirm the new name first, including devices that have not been opened for a while. There is no way to release it early, and it never expires automatically. For a device you no longer use, sign out of EasySync or reset its sync state there first. Don't rename the cloud folder directly on the OneDrive website or in the OneDrive app; if it has already been changed there, EasySync stops and asks you to **Restore original** or **Adopt new name**.

#### 1.5.3 Joining an existing cloud repository

A new device joins using the cloud repository's current name. If the cloud already has an active repository with the same name, create an empty vault on the new device with exactly that name, install EasySync and sign in, then select **Sync now**. EasySync connects to it directly and shows the first-sync plan; nothing changes until you confirm.

If the cloud only has active repositories under different names, the first sync shows a choice screen: rename this vault to one of those names and sync again to join it, or sync the current name as a new repository. The new and existing repositories never sync with each other.

An old name that the cloud still reserves cannot be used to join either: a first sync under the old name reports **Repository name unavailable** and does not show the join choice screen. The choice screen lists only other active repositories; reserved old names and leftover directories are not listed. If the current name differs from an existing cloud repository only in letter case, it cannot be used as a new repository — rename the vault to the cloud repository's actual name to join it, or choose a name that has never been used.

If the first sync fails or is cancelled partway because of a temporary problem such as a dropped connection or timeout, keep the vault name unchanged and retry as prompted. Don't rename the vault, create another one, or reset sync state. **Repository name unavailable** is not a temporary problem — see [section 7.6](#76-what-if-the-first-sync-reports-repository-name-unavailable).

EasySync can only join cloud repositories that it created and syncs. EasySync cannot see or use a regular folder you created elsewhere in OneDrive; if you copy notes by hand into `Apps/EasySync/vaults/<vault-name>/files/` beforehand, the first sync reports **Repository name unavailable**. To migrate an existing vault, keep your local content and an independent backup, and complete the first sync from this device as described in [section 5](#5-migrating-from-other-sync-methods); don't copy files into EasySync's cloud folder by hand first.

### 1.6 Everyday usage

After the first sync finishes, open the EasySync side panel from the ribbon or the command palette. It shows the current sync status, files waiting for a decision, and recent sync history; select **Sync now** there to run a manual sync at any time. Keep using each vault normally in Obsidian — EasySync detects local changes, and the enabled automatic sync channels can upload and download them without manual steps. If a device is offline, sync again once it is back online.

## 2. Data and privacy

### 2.1 Where your cloud files live

EasySync stores each vault separately inside its OneDrive app folder:

```text
Apps/EasySync/vaults/<vault-name>/files/<your-file-path>
```

For example:

```text
Apps/EasySync/vaults/My Notes/files/Projects/Plan.md
```

The `files` directory contains the vault files included in sync, and you can browse them from OneDrive on the web or in its apps. The location and structure of the cloud folder are fixed by EasySync and cannot be customized. The sibling `.easy-sync` directory stores sync state — do not manually edit, move, or delete anything inside it.

### 2.2 How data is transferred

Synced files stay in your own OneDrive account. EasySync connects directly to Microsoft sign-in and Microsoft Graph with no third-party relay, and its sync paths are limited to the app folder `Apps/EasySync/`. Every upload recomputes each file's content hash to confirm nothing changed in transit, and downloads are verified before overwriting local files.

If a computer on the same local network is signed in to the same account, is syncing the same vault, and has Obsidian open, the phone takes files at or above the **Trigger file size** (8 MB by default) straight from that computer; if it cannot connect, the phone gets them from OneDrive instead. This is **LAN acceleration** (experimental, on by default): pairing information is exchanged through your own OneDrive folder, and file content travels directly between the two devices with no third-party server in between. To turn it off, go to Settings → Maintenance → Experimental.

The plugin checks for the latest version via GitHub raw files first, falling back to a public CDN (jsDelivr); it reads only the version number. When the sidebar shows an update prompt, it then reads that version’s release notes from GitHub Releases. Neither request uploads anything; if the check fails, it silently retries after one hour.

The current Microsoft permissions are:

- `Files.ReadWrite.AppFolder`: read and write EasySync's OneDrive app folder;
- `Files.Read`: read and download files;
- `User.Read` and `offline_access`: identify the active account and maintain sign-in.

No telemetry, ads, or behavioral analytics; diagnostic logs stay in the local plugin directory, and a diagnostic report is written to the vault only when you explicitly generate one — it is redacted and contains no note content or account credentials. The source is published on GitHub for review.

### 2.3 Recovering files and backups

When EasySync deletes a cloud file or folder, it leaves a recovery clue so you can bring it back from the plugin's **Sync recycle bin** (Settings → Maintenance → Advanced). Records are kept for about 30 days, and restored files return to your devices on the next sync.

Open **Recover previous versions** from the file context menu to see the versions OneDrive saves automatically, earlier local versions kept on the device (up to 8, for 30 days), and local versions discarded during conflicts. Restoring only creates a copy and never overwrites existing files.

Recovery and the Recycle Bin still do not replace an independent backup — keep important content backed up regularly, in a place no sync tool manages.

## 3. Configuration and sync scope

- Normal files and folders in the vault — notes, images, audio, PDFs, attachments — sync in both directions by default, with no extra configuration;
- Everything else in Obsidian is not synced unless you enable it under **Sync scope** in settings.

Other options can be enabled as needed:

| Setting | Where | Notes |
| --- | --- | --- |
| Sync mode | Sign in | Two-way by default; can be set to one-way sync — see [3.3](#33-sync-modes-two-way-and-one-way) |
| Community plugins | Community plugin sync | Plugin files can be selected individually; each plugin's `data.json` is controlled separately by **Community plugin data** |
| Community plugin data | Community plugin sync | Each plugin's `data.json` can be selected separately; devices with this on share one copy, so a change on any device replaces the settings on the others — leave out plugins that need per-device settings |
| Folders not synced, Large files not synced | Sync scope | Apply only to the current device; excluded folders and files over the size limit are not synced, are never deleted from the device or the cloud, and are marked ⊘ in Obsidian's file list |
| Content | Sync scope | EasySync self-sync (on by default), editor settings, appearance, themes and snippets, hotkeys, bookmarks, and core plugins can be controlled separately |
| Auto sync | Auto sync | Under the master switch, three channels — **Sync on startup**, **Scheduled sync**, and **Sync after changes** — are configured separately; **Sync now** remains available when auto sync is off |
| Automatic handling | Auto sync | Merging non-overlapping text edits is on by default; applying remote deletions locally is off by default, and uncertain cases become conflicts or pending decisions |
| Status icon | Display | On by default; shows a persistent sync status icon in the bottom corner; click it to sync now or view details. The meaning of each icon is listed under **Icon meanings** on the same page |
| Notification banners | Display | All by default; can be set to "Important only" or "Off"; critical alerts such as sign-in expiration are always shown |
| LAN acceleration | Maintenance → Experimental | On by default; a phone on the same local network can take files straight from the computer — see [2.2](#22-how-data-is-transferred) |
| Diagnostic logging | Maintenance | Off by default; enable it when investigating a problem and generating a diagnostic report |

Settings are stored in the plugin data for each repository and device (for example, folders not synced and notification banner levels); they do not automatically change other devices or other repositories.

### 3.1 Obsidian configuration included (whitelist)

When the corresponding option is enabled, these objects under `.obsidian` are synced:

- Editor settings (`app.json`)
- Appearance settings (`appearance.json`)
- Themes (`themes/`) and snippets (`snippets/`)
- Hotkeys (`hotkeys.json`)
- Core plugin enable states (`core-plugins.json`)
- Bookmarks (`bookmarks.json`)
- Community plugins: the three plugin files (`main.js`, `manifest.json`, `styles.css`) of plugins participating in sync on this device; plugin data (`data.json`) requires a separate opt-in under **Community plugin data**, and devices with it on share one copy of those settings
- EasySync itself: the plugin files propagate to other devices, controlled by the **EasySync self-sync** switch on the **Sync scope** page (on by default)

Community plugin **enable state is not part of the sync scope**: each device can enable or disable plugins independently. Uninstalling a plugin only affects the current device too: if any device still syncs it, the cloud copy is restored. To delete one everywhere, uninstall it on every device first, then use the delete icon on its row in Settings → Community plugin sync → Manage community plugins to clear the cloud copy.

Note: even with automatic merging of non-overlapping text edits enabled, files under `.obsidian` are never merged automatically — conflicts there always require you to choose the local or the remote side.

### 3.2 What is not synced

- Everything under `.obsidian` outside the whitelist — configs, caches, and session files that plugins generate inside their own plugin folders, plus other files at the root of the config directory — stays on the device where it was created;
- Hidden dot-folders (such as `.git` and `.trash`) do not participate in normal sync; `.trash/`, `.DS_Store`, and `Thumbs.db` are excluded by default;
- EasySync's own state, caches, logs, and recovery copies never sync;
- **Folders not synced** remove an already-synced folder from this device only: nothing is deleted locally or in the cloud, and other devices are unaffected.

> Keep content you want to share across devices in a normal visible folder.

### 3.3 Sync modes: two-way and one-way

Two-way sync is the default: changes on this device and in the cloud sync to each other. Under **Sync mode** in settings you can switch to one-way sync:

- This device no longer uploads notes or attachments to the cloud automatically; files changed or deleted in the cloud are updated or deleted here too;
- New files stay on this device as they are; an edited file reverts to the cloud version and your changes are saved as a separate copy. Both are listed in the sync panel, where you can upload them to the cloud or keep them on this device;
- This mode only applies to notes and attachments; plugins and other configuration keep syncing as usual.

It suits setups where one device maintains the content and the others only read from it. Switching requires manual confirmation; when you switch back to two-way sync, everything not yet uploaded from this device is synced to the cloud.

### 3.4 Freeing up local space and cloud-only files (OneDrive only)

On a device short on space, you can remove an attachment you are not using right now from the device while keeping the cloud copy, and download it back when needed.

- **Free up**: right-click an ordinary attachment in Obsidian's file list (on mobile, press and hold) and choose **Free up local space (keep in cloud)**. The local copy is deleted outright — it does not go to the recycle bin — while the cloud file and your other devices are unaffected. There is no minimum file size; Markdown (`.md`), Canvas (`.canvas`), Bases (`.base`), and dot-prefixed directories are not offered. When a file is not eligible the menu item is greyed out with the reason.
- **Download back**: right-click the row and choose **Download to this device**, or use **Download back to this device: all cloud-only files** from the command palette to fetch everything at once; files of 50 MB and above open the detail card first so you can check the size. Sync never downloads a released file on its own.
- **Delete**: choosing **Delete** on the row is what deletes the cloud copy (it goes to the OneDrive recycle bin); it cannot be restored from this device afterwards.

After a file is released, a **cloud-only** row stays in the file list: a blue cloud means released, a blue download arrow means downloading, and an orange crossed-out cloud means the file is no longer in the cloud. EasySync remembers that the file is missing locally because you released it, so it never treats that as a deletion or touches the cloud copy. Until you download it again, though, the cloud holds the only copy and notes that reference the file show it as missing — keep an independent backup of anything important.

## 4. How conflicts are handled

EasySync records the last successfully synced content of every file as a baseline and uses content hashes to compare what changed locally and remotely.

It can handle these automatically:

- Only one side changed;
- Both sides have identical content;
- Both sides edited the same text file in non-overlapping locations;
- A file or folder was only renamed or moved, its content is unchanged, and its identity can be confirmed;
- The remote file was deleted, the local file has not changed since the baseline, and you authorized the corresponding action.

These normally require your decision or another review:

- Both sides changed the same line or overlapping content;
- No trustworthy shared version is available;
- A binary file such as an image, PDF, or archive changed on both sides;
- An Obsidian-managed configuration file conflicts;
- A file was renamed or moved while its content also changed, the target is occupied, or the original identity cannot be determined uniquely;
- A file changed again after the sync plan was created, or the account, vault scope, or remote version has changed.

EasySync does not overwrite one side merely because a file "looks newer".

When both sides have conflicting content, **Keep both** is available alongside **Keep local** and **Keep cloud**: the local version stays where it is, and the cloud version is saved next to it as a conflict copy, so both survive. If the file ends up at different paths on the two devices and its content differs too, the same three options apply.

When you choose the cloud version in a conflict, the local version being discarded is safely archived first; discarded content and deleted files can be recovered through the entrances in [section 2.3](#23-recovering-files-and-backups).

## 5. Migrating from other sync methods

If you already sync another way, follow the steps below. Remember three things while migrating: keep the original vault and an independent backup; do not let two sync tools manage the same local vault; and if the first sync plan shows an unexpected number of uploads, downloads, or conflicts, cancel it and re-check the vault name, directory structure, sync scope, and encryption settings before starting over.

### 5.1 From the OneDrive app

If the vault is in a OneDrive-synced folder: make sure OneDrive has finished syncing and every file is fully downloaded rather than a cloud-only placeholder; close Obsidian and pause OneDrive, copy the entire vault to a normal local folder outside OneDrive, and open that copy in Obsidian.

Install and enable EasySync, sign in to the OneDrive account that holds the old vault, and select **Sync now** to upload from this device. Confirm the first-sync plan and wait for the upload to finish; once the cloud content is complete and syncing works, deal with the old vault in the OneDrive folder.

### 5.2 From Remotely Save

**Automatic migration (recommended)**: after you sign in to OneDrive, EasySync checks the OneDrive app folder for a Remotely Save repository with the same vault name — if one is found, you get a brief notice, and in a vault that has never synced, the **first sync** opens a choice:

- **Migrate**: the old repository is adopted wholesale into EasySync's cloud folder — no re-upload needed. Files identical to the cloud are registered as-is without uploading; differing files are listed in the sync plan and only processed after your confirmation — once confirmed, those decisions cannot be undone (except via the OneDrive recycle bin). Disable Remotely Save on your other devices before migrating; EasySync will remind you again afterwards.
- **Direct sync**: ignore the old repository and start from the local content; you will not be asked again.
- Not ready to decide: just close the dialog — nothing syncs this round, and you will be asked again at the next first-sync attempt.

If OneDrive rejects the automatic migration (for example, EasySync's cloud folder already has content), your content is not changed at all: you can switch to a direct sync. If the migration failed for another reason, you can also retry later.

> Note: if remote encryption is enabled in Remotely Save, the cloud content is ciphertext and automatic migration does not apply — EasySync will not show the migration prompt for an encrypted repository. Use the manual steps below.

**Manual migration (fallback)**: finish one last sync, confirm that it succeeded, and disable Remotely Save on every device. If remote encryption is on, first restore the complete unencrypted vault locally with Remotely Save. Then select **Sync now** from this complete local vault and let EasySync perform the initial upload.

### 5.3 From iCloud on iOS

Do not turn off iCloud first. In the Files app, make sure `iCloud Drive/Obsidian/<your-vault-name>/` is fully downloaded, and use **Keep Downloaded** for items that remain cloud-only. Then create a local Obsidian vault with the same name and iCloud storage disabled, close Obsidian, and copy everything inside the old vault root into that new vault (located at `On My iPhone/Obsidian/<your-vault-name>/` or `On My iPad/Obsidian/<your-vault-name>/`).

Reopen Obsidian and verify that notes, attachments, and folders are complete before installing EasySync and running the first sync. iCloud and the OneDrive storage used by EasySync are separate clouds, so one initial upload is still required; keep the original iCloud vault until that upload and a second stable sync have completed before deciding whether to remove it.

## 6. Usage notes

EasySync is a cross-device file sync tool, not a real-time collaboration service; do not edit the same file on several devices at the same time either.

## 7. FAQ

### 7.1 Can I sync multiple vaults?

Yes. How many you can use depends on your OneDrive storage. Vaults with different names sync separately; devices using the same vault name sync the same repository. For naming, renaming, and joining, see [section 1.5](#15-multiple-vaults-renaming-and-joining-an-existing-cloud-repository).

### 7.2 Is my data safe? Is there end-to-end encryption?

EasySync does not provide end-to-end encryption: the cloud copies are plain files stored in your own OneDrive, where you can view them at any time.

Files stay in your OneDrive account and EasySync connects directly to Microsoft, with no third-party server. Sensitive actions such as deletion have confirmation and protection, and deleted files can be recovered from the **Sync recycle bin** for about 30 days, or from the OneDrive Recycle Bin according to your account policy. Sign-in protection and optional two-step verification on your OneDrive account protect these files too; enabling two-step verification is recommended.

### 7.3 Why no S3, Google Drive, or other backends?

EasySync is built primarily around OneDrive: incremental checking, chunked uploads, and change detection rely on mechanisms that OneDrive's official API provides — they cannot be added by swapping in a different server address.

WebDAV has experimental support only and is still in testing; it is less stable and less capable than OneDrive (for example, deletions do not go to a recycle bin and there is no version history), so it is not recommended as your everyday option.

If you are coming from another sync setup, [section 5](#5-migrating-from-other-sync-methods) covers migration paths from a OneDrive folder, Remotely Save, and iCloud.

### 7.4 Is EasySync free?

Yes. EasySync is open source under the [MIT License](LICENSE), and all features are free to use.

### 7.5 Why are uploads fast but downloads slow?

Uploads go straight to Microsoft's storage service, while downloads come from Microsoft's file-delivery endpoint; the quality of that leg depends on your network, which the plugin cannot control. On weak cellular, during evening peaks, or on poor carrier routes, downloads may drop to tens of KB/s or fail intermittently; this is not a plugin fault, and interrupted downloads resume from the breakpoint.

If a computer signed in to the same account and syncing the same vault is nearby, keep the phone and the computer on the same local network with Obsidian open on the computer: files at or above the trigger size are taken straight from the computer instead of over this route (see [2.2](#22-how-data-is-transferred)).

If downloads stay slow, try in order:

1. **Switch DNS**: on phones, in the Wi-Fi settings (iOS: "Configure DNS"; Android: "Private DNS"); on computers, in network settings or on the router. Suggested values: 223.5.5.5 (AliDNS) or 119.29.29.29 (DNSPod) in mainland China; 1.1.1.1 or 8.8.8.8 elsewhere — when the default resolver cannot reach the delivery endpoint, a public one often resolves.
2. **Check proxies and firewalls**: make sure their rules do not miss or block the Microsoft download domain `my.microsoftpersonalcontent.com`; on some networks, routing it through a proxy is actually faster.
3. **Switch networks or sync off-peak**: a different Wi-Fi or an off-peak hour often fixes it by itself.
4. **(Desktop) edit the hosts file**: point `my.microsoftpersonalcontent.com` to a reachable IP. Technical, may stop working when Microsoft changes its infrastructure, and a last resort.

If it stays slow, report as described in [section 8](#8-license-and-support) and include a diagnostic report — it helps tell a network issue from a plugin issue.

### 7.6 What if the first sync reports “Repository name unavailable”?

This means the name is already in use or reserved by a cloud repository (including an old name from before a rename); it is not a temporary network error. Keep your local content and an independent backup first, do not repeatedly reset sync state, and do not delete folders in OneDrive.

If your local content is complete and you just want to start syncing: rename this vault to a name that has never been used, then follow the first-sync flow. EasySync creates its own cloud repository and neither takes over nor automatically deletes the old cloud folder.

If your local content is incomplete, or you are sure no cloud repository is using the name: stop renaming or deleting anything, generate a diagnostic report and share it when you report the problem, so the cloud folder state can be checked before proceeding.

## 8. License and support

EasySync is open source under the [MIT License](LICENSE).

- Having trouble? Generate a **Diagnostic report** from EasySync settings and include the complete report when you file an issue at [GitHub Issues](https://github.com/jiaoyingxing/easy-sync/issues).
- Product discussion: search for **焦应行** on RedNote 🔍
