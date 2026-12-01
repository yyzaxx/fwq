# 文件上传站

打开管理员提供的 HTTPS `/upload/` 入口，使用网关账号登录。可同时上传多份文件，单文件最大 100 MB。上传成功后点「复制路径」，把服务器路径发给 ClawChat 群里的 AI。网页也支持搜索、下载和删除。

## 安装

需要 Node.js 22 或更新版本，无第三方 npm 依赖。在仓库根目录执行以下命令前，先按实际的 Node.js 路径校正服务模板。

```sh
id file-upload >/dev/null 2>&1 || useradd --system --user-group --shell /sbin/nologin file-upload
install -d -m 0755 /opt/file-upload
cp -a file-upload/. /opt/file-upload/
install -m 0644 file-upload/ops/file-upload.service.example /etc/systemd/system/file-upload.service
systemctl daemon-reload
systemctl enable --now file-upload.service
```

服务监听本机 `127.0.0.1:7390`，默认部署文件目录为 `/var/lib/file-upload/files/`。如果指定 `UPLOAD_DIR` 共享已有群上传目录，须让服务账号和该群运行环境都具备所需的目录权限，并同步调整 systemd 的路径限制。上传站只管理「24 位十六进制编号-文件名」格式的文件。

复制 [Nginx 路由示例](ops/upload-location.inc.example)到已配置 HTTPS 和访问认证的 server 段，执行 `nginx -t` 后重新加载。与 Buddy2api 共用 HTTPS 地址时可沿用其入口认证。备份时将上传目录与代码分开保存。

在 `file-upload/` 下执行 `npm test` 和 `npm run check`，测试使用独立临时目录。
