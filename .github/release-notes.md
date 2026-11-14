## QuickArc v0.2.0

這一版把 QuickArc 從「可用的壓縮包瀏覽器」推進到可日常編輯與正式發佈的桌面工具。

### 隨附 7-Zip

- Windows、macOS、Linux 建置時會下載並驗證官方 7-Zip 26.06。
- 7z、RAR、加密 ZIP 不再要求使用者另外安裝 7-Zip。
- 建置腳本固定 SHA-256，並隨安裝包附上 7-Zip 授權文件。

### 安全與可靠性

- 解壓前檢查總解壓量、可用磁碟空間與異常壓縮比。
- 單次解壓上限可在設定中調整，預設 64 GB。
- TAR、ZIP 與單檔解碼引擎加入實際寫入位元組硬上限。
- 修復既有 symlink／junction 可將解壓內容導向目標外的問題。
- 壓縮包編輯採「暫存重建 → 驗證 → 替換 → 保留備份」流程，失敗時回滾。

### 壓縮包內編輯

- 可加入檔案或資料夾。
- 可刪除、重新命名壓縮包內項目。
- 支援 7z、ZIP、TAR、tar.gz、tar.bz2、tar.zst。
- 內層壓縮包會要求先解壓，避免只改到暫存副本。

### 桌面整合

- Windows 可直接安裝／移除目前使用者的右鍵選單，不再只能下載 `.reg`。
- 檔案右鍵使用「智慧解壓」，資料夾右鍵使用「壓縮」。
- Linux 建立 XDG desktop entry、Dolphin 服務選單與 Nautilus 指令碼。
- macOS／Linux 使用系統垃圾桶 API 的跨平台實作。

### 更新與體驗

- 內建自動更新檢查、下載進度與重新啟動。
- 顯示工作速度與預估剩餘時間。
- 壓縮格式清單依實際可用引擎動態調整。
- 雙擊一般檔案可在安全前提下暫存解壓並用系統預設程式開啟。
- 表格列可用鍵盤聚焦、選取與 Enter 開啟。

### 注意事項

- 自動更新需要發佈者設定 `TAURI_SIGNING_PRIVATE_KEY`。
- Windows Authenticode 與 macOS signing／notarization 需要對應的 GitHub Secrets；未設定時仍可建置，但作業系統可能顯示警告。
- 可執行與主動內容檔案（EXE、腳本、HTML 等）不會透過雙擊自動開啟。
- macOS Finder 右鍵整合仍需簽章的 Finder Sync 擴充。
