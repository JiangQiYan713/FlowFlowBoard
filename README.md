# FlowFlowBoard

家庭宽带流量监控面板。自动列出路由器下的所有在线设备，实时绘制总流量和每台设备的上下行曲线，并保存 7 天历史。

- 数据来自路由器后台，目前支持**小米路由器**原厂固件（按 BE3600 的使用场景编写）
- 只提供 HTTPS，首次启动自动生成自签名证书；用 `http://` 访问会自动跳转到 `https://`
- Windows x64 部署包自带 Node.js，不需要安装任何东西

## 用 MCSM 部署

1. 从 [Releases](https://github.com/JiangQiYan713/FlowFlowBoard/releases) 下载 `FlowFlowBoard-v*-win-x64.zip`，解压到实例的工作目录，让 `start.bat` 位于目录最外层。
2. 实例设置：

   | 设置项 | 值 |
   |---|---|
   | 启动命令 | `cmd /c start.bat` |
   | 停止命令 | `stop` |
   | 输入/输出编码 | `UTF-8` |

3. 启动实例。控制台出现“启动成功”和访问地址后，用浏览器打开，例如 `https://127.0.0.1:40073`。
4. 浏览器会提示证书不受信任，这是自签名证书的正常现象，选择继续访问。
5. 用**路由器的管理密码**登录，也就是登录 `192.168.31.1` 时用的密码。

程序在前台运行，进程存在就是“运行中”，启动失败或崩溃会以退出码 1 结束。停止命令请不要用 `^C`，否则 Windows 会停在“终止批处理操作吗(Y/N)?”。

也可以不用 MCSM，直接双击 `start.bat`。

### 其他设备打不开页面

多半是 Windows 防火墙拦截。用管理员身份打开命令提示符执行（改过端口请替换数字）：

```bat
netsh advfirewall firewall add rule name="FlowFlowBoard" dir=in action=allow protocol=TCP localport=40073
```

## 配置

编辑 `config.json`，重启后生效。

| 字段 | 默认值 | 说明 |
|---|---|---|
| `port` | `40073` | 访问端口 |
| `listen` | `0.0.0.0` | 监听地址，改为 `127.0.0.1` 则只允许本机访问 |
| `https.certFile` / `https.keyFile` | 空 | 使用自己的 PEM 证书和私钥，留空则用自签名证书 |
| `router.driver` | `xiaomi` | 路由器类型，见下文 |
| `router.host` | `192.168.31.1` | 路由器地址 |
| `sampleSeconds` | `3` | 采样间隔，2-60 秒 |
| `keepDays` | `7` | 历史保留天数，1-60；界面最多显示 7 天 |

`data/` 目录保存证书、路由器凭据和历史记录，**不要分享给别人**。凭据是密码的哈希，但拿到它同样能登录路由器。升级时保留 `data/` 和 `config.json`，覆盖其他文件即可。

## 说明

- 速率单位可在 MB/s 和 Mbps 之间切换。小米路由器更新速率有延迟，曲线与瞬时值会有几秒差别。
- “今日下载/上传”由面板记录的速率累加得出，面板没有运行的时段不包含在内。
- 设备显示“无数据”，表示路由器没有提供这台设备的流量。
- 如果设备能列出但流量一直是 0 或“无数据”，点右上角“导出诊断”，把文件发给开发者。文件里的设备名、MAC 和 IP 网段已脱敏。
- 修改路由器管理密码后，需要用新密码重新登录一次面板。

## 更换路由器

采集部分是独立的驱动，约定见 [`app/drivers/index.js`](app/drivers/index.js)。**贝锐蒲公英 R300A** 已预留为 `oray` 驱动（[`app/drivers/oray.js`](app/drivers/oray.js)），目前只有接口，尚未实现；补全后把 `router.driver` 改为 `oray`、`router.host` 改为新路由器的地址即可。

## 开发

```sh
npm start                      # 需要 Node 18+
npm test
node scripts/mock-router.js    # 模拟小米路由器，监听 127.0.0.1:8931，密码 router-pass
npm run build                  # 生成部署包
```
