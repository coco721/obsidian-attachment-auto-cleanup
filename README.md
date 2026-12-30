# Obsidian 附件自动清理

在 Obsidian 中移除附件的最后一条引用后，插件会先等待，再复查全库引用。只清理 `attachments` 目录中的非 Markdown 附件，按当前库的删除设置处理。

**版本 v1.1.0**　·　[安装包](backups/attachment-auto-cleanup-v1.1.0.zip)　·　[使用与安装说明](安装说明.md)

## 移动链接时

| 操作 | 处理方式 |
| --- | --- |
| 本机剪切 | 跳过本次清理，可以稍后再粘贴 |
| 本机普通删除 | 约 30 秒后复查 |
| 手机同步或外部修改 | 电脑发现引用消失后等 10 分钟再复查，重启后继续 |

手机无需安装插件。电脑无法区分手机上的剪切与删除，移动时建议先让新位置的链接同步到电脑。按 `Ctrl+P` 搜索「查看待清理附件」，点「保留」可以取消本次清理。

## 安装与恢复

登录 GitHub 后打开上面的安装包，点击 **Download raw file** 下载。关闭目标库，解压后把 `attachment-auto-cleanup` 文件夹放入库内的 `.obsidian/plugins/`，再打开库并启用插件。已有安装只需更新 `main.js` 和 `manifest.json`。建议将删除方式设为系统回收站或 Obsidian 回收站。

v1.1.0 安装包的 SHA-256 为 `E7B88A86C096229F99D577AB290924356AB3C82A9AD6EFD4540D80058DC93572`。

## 后续修改

以 [GitHub 的 main 分支](https://github.com/coco721/obsidian-attachment-auto-cleanup/tree/main) 为准。每次修改前先下载最新源码，已有工作副本先检查本地改动，再用 `git pull --ff-only` 更新。

1. 使用 Node.js 20 或更高版本，运行 `npm ci` 安装锁定的依赖。
2. 修改 [src/main.ts](src/main.ts)，在 [test/cleanup.test.cjs](test/cleanup.test.cjs) 中补充测试。
3. 执行 `npm test` 进行类型检查、重新生成 `main.js` 并运行隔离测试。测试使用模拟笔记和虚拟时钟。
4. 发布新版本时，同步更新版本号、安装说明和构建产物。在 `backups/` 中按版本另存安装包，保留旧版供回退。

只提交插件文件。个人笔记、库配置和待清理记录留在本机。
