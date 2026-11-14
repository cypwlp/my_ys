import { check, type Update } from "@tauri-apps/plugin-updater";
import { relaunch } from "@tauri-apps/plugin-process";

export interface UpdateInfo {
  currentVersion: string;
  version: string;
  date?: string;
  body?: string;
}

let pendingUpdate: Update | null = null;

export async function checkForUpdate(): Promise<UpdateInfo | null> {
  if (pendingUpdate) {
    await pendingUpdate.close().catch(() => {});
    pendingUpdate = null;
  }
  const update = await check({ timeout: 15000 });
  if (!update) return null;
  pendingUpdate = update;
  return {
    currentVersion: update.currentVersion,
    version: update.version,
    date: update.date,
    body: update.body,
  };
}

export async function installAvailableUpdate(
  onProgress: (percent: number | null, phase: string) => void,
): Promise<void> {
  const update = pendingUpdate;
  if (!update) throw new Error("更新資訊已失效，請重新檢查");

  let downloaded = 0;
  let total = 0;
  await update.downloadAndInstall((event) => {
    if (event.event === "Started") {
      total = event.data.contentLength ?? 0;
      onProgress(total > 0 ? 0 : null, "下載中");
    } else if (event.event === "Progress") {
      downloaded += event.data.chunkLength;
      onProgress(total > 0 ? Math.min(100, (downloaded / total) * 100) : null, "下載中");
    } else {
      onProgress(100, "安裝中");
    }
  });
  pendingUpdate = null;
  await relaunch();
}
