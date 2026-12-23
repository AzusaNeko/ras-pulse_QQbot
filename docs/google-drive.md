# Mercari Pulse 的 Google 登录与换机备份

不需要自建服务器。启动、查看本机数据和使用原有监控功能都不要求登录 Google。商品轮询仍须能连接 Mercari。登录、导入、导出和云端同步需要访问 Google。

## 安装后登录

使用自动同步或加密导入导出时，请在 Google 授权页面勾选访问云端硬盘应用专用数据的权限。如果只完成了账号登录，可在右上角点击「授权 Google Drive」并选择原账号。无需授权浏览其他网盘文件。返回浏览器的本机回调页后，以软件内显示的结果为准，不要分享地址栏中的临时授权链接。

从 5.0.3 起，安装版已经带有应用的桌面客户端配置。点右上角「Google 登录」→「使用 Google 账号登录」，在系统浏览器选择自己的账号，完成授权后返回应用。无需自行申请 Google Cloud 项目、配置 JSON 或使用发布者的账号。

同一个安装包可供不同的人使用。每个人的 Google Drive 备份和加密文件绑定自己的账号。要在另一台电脑上恢复，安装同一发布者的版本并登录备份时使用的账号。不要复制登录会话文件。若多人共用同一个 Windows 用户，切换 Google 账号不会隔离已有的本地任务。

如果 Google 提示应用仅限测试用户，请联系发布者把你的 Google 邮箱加入测试名单。Google Cloud 的测试状态与 GitHub 的正式版标记相互独立。

## 发布者首次配置 Google Cloud

1. 在 [Google Cloud](https://console.cloud.google.com/) 新建或选择专用项目。在 [API 库](https://console.cloud.google.com/apis/library/drive.googleapis.com) 启用 Google Drive API。
2. 进入 [Google Auth Platform](https://console.cloud.google.com/auth/overview)。在 Branding 填写应用名、支持邮箱和开发者联系邮箱。个人 Gmail 选 External，先保留 Testing。在 Audience → Test users 添加准备登录的邮箱。只有限定本组织的 Workspace 应用才考虑 Internal。
3. 在 Data Access 中添加并保存下表的权限。控制台可能用完整地址展示 email、profile。不要申请整个网盘的读写权限。
4. 在 Clients → Create client 选择 **Desktop app（桌面应用）**，例如命名为 Mercari Pulse Desktop。创建后立即下载 JSON，保管原件。桌面客户端使用系统浏览器和临时的 `http://127.0.0.1:<端口>/` 回调，无需公网回调域名、Web 客户端、API Key 或服务账号。
5. 仅在打包电脑上，将下载的文件保存为 `%USERPROFILE%\.config\mercari-pulse\google-desktop.json`，顶层应包含 `installed`。也可通过打包进程的 `MERCARI_GOOGLE_CLIENT_FILE` 指定文件路径。请勿将文件、授权码或令牌发到聊天、日志或版本库。
6. 执行 `npm run google:check` 检查格式，再运行 `npm run dist`。打包时只提取桌面客户端的 `client_id` 和 `client_secret`，写入主进程的安装归档。打包完成后校验归档并移除中间文件。新版本沿用打包电脑的同一份配置。格式检查不代表 Google 已开通相关 API 或已将用户加入测试名单。

桌面应用属于公开客户端，安装包中的应用凭据可以被提取。只使用为本软件单独创建的桌面客户端，绝不能使用网站服务端密钥、服务账号或个人登录令牌。安装包不携带发布者的 Google 会话或备份密钥。参阅 [Google 桌面授权说明](https://developers.google.com/identity/protocols/oauth2/native-app)和 [OAuth 政策](https://developers.google.com/identity/protocols/oauth2/policies)。

| 应用申请的权限 | 用途 |
| --- | --- |
| `openid` | 验证账号的稳定标识 sub |
| `email` | 展示邮箱，供上传前核对 |
| `profile` | Google 基础身份资料 |
| `https://www.googleapis.com/auth/drive.appdata` | 读取和写入此应用在当前账号下的隐藏数据 |

Google 的[同意屏幕配置](https://developers.google.com/workspace/guides/configure-oauth-consent)、[桌面客户端](https://developers.google.com/workspace/guides/create-credentials#desktop-app)、[桌面授权流程](https://developers.google.com/identity/protocols/oauth2/native-app)和[应用数据空间](https://developers.google.com/workspace/drive/api/guides/appdata)说明了这些设置。外部应用处于 Testing 且包含 Drive 权限时，[刷新令牌通常在 7 天后失效](https://developers.google.com/identity/protocols/oauth2#expiration)。可从「切换账号」重新选原账号授权。准备公开分发时请另行检查发布状态、品牌和 Google 要求的审核事项。

## 两种换机方式

- **文件迁移**。在「导入 / 导出」或「统一管理」中选择「导出加密文件」。两处都只导出关键词及其监控选项。第一次会在线创建并回读随机密钥，配置文件仅写入选定的本地路径。将文件复制到新电脑，选择「导入并预览」。
- **双向同步**。在两台电脑上登录同一账号，分别在右上角核对邮箱和同步范围，点击「确认合并并开启同步」。首次合并两端已有的关键词。之后新增、修改、删除和排序都会传播，包括清空任务。不同关键词分别合并，同一关键词两边同时修改时采用云端结果。另一台电脑的高速名额不足时，超额任务只会在那台电脑上暂停。两台电脑都启用的监控会各自执行并按本机设置提醒。
- **同步频率**。停止编辑约 1.5 秒后尝试上传，启动后和运行期间约每 30 秒检查云端，也可点「立即同步」。只在配置变化时写入，断网后自动重试。商品轮询、收藏价格或检查状态刷新不会单独触发上传。开启「同步收藏」会合并收藏清单，此后的新增和取消收藏也会同步。关闭此选项不会删除云端收藏。
- **存储**。同步只更新当前账号的一份加密配置，使用 [Drive 原位更新](https://developers.google.com/workspace/drive/api/reference/rest/v2/files/update) 的 `newRevision=false`。本机记录上次同步的指纹，供离线重连时识别变更。旧版上传的手动备份保留在原处，可从「查看旧版手动备份」按需导入，旧版软件不会自动参与同步。

普通监控任务保留关键词顺序、搜索模式、分类、排除词、价格范围、检查间隔、初始数量和任务开关。收藏默认不选。勾选后备份商品 ID、名称、价格、状态、店铺类型、拍卖标记、收藏时间及受支持的缩略图路径。商品链接按 ID 重建。不会上传本机存档、网络与代理配置、Bark 设备或密钥、日志、历史、去重数据或 Google 会话。请勿把密码等信息写在关键词或排除词中。

**5.0.7 本地开发版的 QQ 同步范围**

QQ 总开关、机器人账号和密钥、群聊与私聊绑定、会话订阅及其屏蔽词只保存在本机。换机后需要在新电脑单独配置。因 QQ 订阅新建并标为「仅本机」的任务不参与文件导出或 Google 同步。订阅已有普通任务不影响该任务的同步。若云端已有同名普通任务，或你在手动合并时采用了同名导入配置，该任务将转为普通任务，QQ 会话配置仍不随之迁移。

当另一台电脑删除普通监控任务时，本机收到同步后也会清除该任务关联的 QQ 订阅，包括已停用账号的订阅。同步删除不会向 QQ 发送移除通知。重新添加同名任务后，需要在各会话重新订阅。

**手动导入文件和旧版备份。** 预览不修改本机。冲突默认保留本机，可逐项或批量采用导入。相同、无效的任务跳过。保留已有任务的 ID、历史和关联，高速配额不足时超额任务暂停。收藏只按商品 ID 补缺，从不覆盖本机已有商品或删除本机条目。新增的收藏按原有规则参与后续检查。确认时再次联网验证身份、原密钥和预览内容，检查任务、配额、顺序及相关收藏是否变化。先在用户数据目录的 `keyword-backups` 保存加密备份，再写入本机。包含收藏的合并会一并备份原有收藏。重新导入备份也采用合并规则，不会删除后来新增的条目。

关键词最多 5000 项，原始关键词配置最多 4 MiB。收藏最多 10000 件，压缩前合计最多 12 MiB，加密文件上限约 5 MB。超限时停止操作并保留本机数据。

## 账号与异常处理

- **从 5.0.2 升级**。若已登录的会话属于另一个客户端，软件只会用与会话匹配的旧本机配置刷新它。新登录使用安装包自带的客户端。旧客户端属于不同 Google Cloud 项目时，请先在原环境恢复并核对数据，再切换到新版客户端，重新备份。相同邮箱不保证可访问其他项目的应用数据。
- **旧版本**。保留已有本机数据和旧文件。旧版明文、旧自动备份和完整存档不能证明归属，本版拒绝导入。可在仍保留本机数据的原电脑登录后重新导出。仅剩旧明文时没有直接导入通道。
- **退出或换号**。退出清除本机保存的 Google 会话，保留浏览器登录状态、Google 授权、云端版本和本机任务。切换失败保留之前的会话。退出或成功切换账号会关闭本机同步。请核对账号和数据后重新开启。不同账号共用本机数据，确认上传前应检查目标邮箱和本机内容。
- **无法连接或授权失效**。从 5.0.4 起，软件内的 Google 授权交换、令牌刷新、证书校验、账号信息和 Drive 请求跟随 Windows 系统代理，与煤炉的代理设置相互独立。浏览器能登录而软件连接失败时，检查 Windows 系统网络能否访问 Google 服务。重新登录后再预览；若提示客户端或权限问题，请联系发布者检查测试用户、Drive API 和应用数据授权。同步失败时可查看账号面板的错误提示。
- **密钥缺失**。先检查账号及客户端项目。不要清理 Google Drive 中的应用隐藏数据。删除密钥后，原加密文件和对应云端版本无法恢复。重新创建密钥只适用于新导出。本机数据仍在时可重新导出。
- **保护范围**。主进程使用 PKCE、state、nonce 和经过签名验证的 Google 身份，按 [Google 的稳定标识 sub](https://developers.google.com/identity/gsi/web/guides/verify-google-id-token) 绑定。刷新凭据通过 Electron [safeStorage](https://www.electronjs.org/docs/latest/api/safe-storage) 加密保存。手动导入导出重新获取访问令牌并核对账号。后台同步每轮核对本机账号，已验证的访问令牌仅在内存中复用，最长五分钟。随机 256 位密钥单独保存在该账号的 appDataFolder 中，加密文件采用 AES-256-GCM，认证数据包含版本、密钥编号与 sub。文件不包含解密密钥。此机制限制应用内的跨账号导入，无法阻止能访问本机数据或已授权账号的人主动复制、分享或重新导出内容。
