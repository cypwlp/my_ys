# QuickArc

QuickArc（速壓）是一個以 Rust 編寫核心、Tauri 2 + React 製作介面的跨平台壓縮管理器。拖入、瀏覽、選取、解壓、加入檔案或重新命名，都能在同一個視窗完成。

網站：<https://cypwlp.github.io/my_ys/>

## 目前功能

- 瀏覽 7z、ZIP、RAR、TAR 與常見單檔／複合壓縮格式。
- 不展開整包即可進入資料夾，並可直接打開內層壓縮包。
- 拖放壓縮包立即開啟；拖放一般檔案或資料夾則進入壓縮流程。
- 記住最近開啟的壓縮包，並可從工具列快速重開。
- 在壓縮包內加入檔案／資料夾、刪除或重新命名項目。
- 選取項目後智慧解壓，或指定目標資料夾解壓。
- 工作佇列包含進度、速度、預估剩餘時間、取消與阻擋統計。
- 支援密碼輸入；密碼只保留在目前程序記憶體，不寫入設定或歷史紀錄。
- 中文舊編碼檔名修復（Big5／GB18030 等）。
- 雙擊一般檔案可暫存解壓並用系統預設程式開啟；可執行與主動內容會拒絕自動開啟。
- 內建更新檢查、下載進度與重新啟動。
- Windows 可直接安裝／移除目前使用者的檔案總管右鍵選單。
- Linux 可建立 XDG desktop entry、Dolphin 服務選單與 Nautilus 指令碼。

## 格式支援

| 格式 | 讀取 | 建立／編輯 | 引擎 |
| --- | --- | --- | --- |
| 7z | 是 | 是 | 隨附 7-Zip 26.06 |
| ZIP | 是 | 是 | 內建 pure-Rust；加密 ZIP 交給 7-Zip |
| TAR | 是 | 是 | 內建 |
| tar.gz | 是 | 是 | 內建 |
| tar.bz2 | 是 | 是 | 內建 |
| tar.zst | 是 | 是 | 內建 |
| tar.xz | 是 | 否 | 內建讀取 |
| RAR | 是 | 否 | 隨附 7-Zip |
| gzip／bzip2／xz／zstd 單檔 | 是 | gzip／bzip2／zstd | 內建 |
| 分卷（`.001`） | 視引擎而定 | 否 | 隨附 7-Zip |

建置流程會下載官方 7-Zip 26.06，驗證固定 SHA-256 後放進安裝包；macOS 同時包含 Apple Silicon 與 Intel 版本，執行時依架構選擇。若開發環境沒有隨附檔案，會回退到系統安裝的 7-Zip。

## 安全設計

- 壓縮包內成員路徑一律視為不可信輸入。
- 阻擋 `../`、絕對路徑、Windows drive prefix 與異常 path component。
- 解析最近一層既有祖先路徑，避免既有 symlink／Windows directory junction 將寫入導向目標外。
- 解壓前檢查總量、磁碟空間與異常壓縮比。
- 單次解壓上限預設 64 GB，TAR／ZIP／單檔解碼引擎另有實際寫入硬上限。
- 壓縮包編輯先重建到暫存位置，通過列表驗證後才替換原檔；失敗會回滾。
- 解壓與完整性測試使用串流 I/O，不把整個大型成員載入記憶體。
- 外部 7-Zip 以獨立參數啟動，不透過 shell 拼接命令。

## 開發

需求：

- Rust stable
- Node.js 22+
- Python 3.10+
- Windows：WebView2 與可用的 MSVC／MinGW linker
- Linux：WebKitGTK 4.1、GTK、AppIndicator 等 Tauri 相依套件
- macOS：Xcode Command Line Tools

```bash
npm ci
npm --prefix web ci
npm run tauri -- dev
```

核心測試與前端檢查：

```bash
cargo test --workspace
cargo check --manifest-path src-tauri/Cargo.toml
npm --prefix web run typecheck
npm --prefix web run build
```

產生安裝檔：

```bash
npm run tauri -- build --bundles nsis          # Windows
npm run tauri -- build --bundles deb,appimage  # Linux
npm run tauri -- build --target universal-apple-darwin --bundles dmg
```

`tauri build` 會自動執行 `tools/fetch_7zip.py --platform auto`。也可以手動預先抓取：

```bash
python tools/fetch_7zip.py --platform auto
```

## 自動更新與簽章

更新使用 Tauri updater，檢查端點為 GitHub Release 的 `latest.json`。發佈前必須在 GitHub 儲存庫設定：

- `TAURI_SIGNING_PRIVATE_KEY`：Tauri updater 私鑰內容
- `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`：私鑰密碼；未加密可留空

程式碼簽章可另外設定：

- Windows：`WINDOWS_CERTIFICATE`（PFX 的 Base64）、`WINDOWS_CERTIFICATE_PASSWORD`
- macOS：`APPLE_CERTIFICATE`、`APPLE_CERTIFICATE_PASSWORD`、`APPLE_SIGNING_IDENTITY`、`APPLE_ID`、`APPLE_PASSWORD`、`APPLE_TEAM_ID`

私鑰與產生的 `src-tauri/tauri.signing.json` 已被 `.gitignore` 排除。不要提交 `.tauri/`。

**沒有金鑰時的行為**（v0.2.4 起）：release workflow 不再直接失敗，而是

1. 以 `bundle.createUpdaterArtifacts=false` 建置、跳過 `.sig` 與 `latest.json`；
2. 若簽章流程中途失敗（憑證過期等），會依建置輸出判斷是「簽章問題」才重試無簽章建置，編譯錯誤仍會讓 job 失敗；
3. 已安裝的用戶不會收到自動更新（沒有 `latest.json`），需要手動下載新安裝檔。

要恢復自動更新，補回上面兩個 `TAURI_SIGNING_*` secret 後重新打 tag 即可，已簽章路徑不變。

## 設定位置

- Windows：`%APPDATA%\QuickArc\settings.json`
- Linux／macOS：`$XDG_CONFIG_HOME/quickarc/settings.json` 或 `~/.config/quickarc/settings.json`
- 可用 `QARC_CONFIG_DIR` 指定可攜式設定目錄。

## 第三方元件

QuickArc 在安裝包中重製 7-Zip 26.06。授權文字位於 `src-tauri/binaries/7zip/LICENSE.txt` 與 `readme.txt`，摘要見 `THIRD_PARTY_NOTICES.md`。7-Zip 的 unRAR 限制適用於 RAR 解碼；商業使用前請自行確認授權義務。

## 已知限制

- macOS Finder 右鍵整合仍需簽章的 Finder Sync 擴充。
- 外部 7-Zip 的密碼會短暫出現在程序參數中，這是 7-Zip CLI 的限制；QuickArc 不寫入紀錄。
- 若未設定簽章 Secrets，Windows SmartScreen 與 macOS Gatekeeper 仍可能顯示警告。
- tar.xz 目前僅能讀取，沒有可靠的一步寫入引擎。
- 尚未提供命令列安裝器與完整多語系介面。
- 舊式 TAR 符號連結在「解壓後重新打包」的編輯流程中會轉為一般項目，不保證保留連結語意。

## 發佈

`v*` tag 會觸發 GitHub Actions 的三平台建置，產出 Windows NSIS、macOS Universal DMG、Linux AppImage／DEB、更新用簽章與 `latest.json`。Release 產物由同一份原始碼建置，請核對 `SHA256SUMS`。
