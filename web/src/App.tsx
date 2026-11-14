import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AppBar,
  Box,
  Breadcrumbs,
  Button,
  Chip,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Divider,
  IconButton,
  LinearProgress,
  Link,
  Menu,
  MenuItem,
  Snackbar,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableRow,
  TextField,
  Toolbar,
  Tooltip,
  Typography,
} from "@mui/material";
import {
  FolderOutlined,
  DownloadOutlined,
  UploadOutlined,
  CheckCircleOutline,
  ArrowUpwardOutlined,
  Refresh,
  SettingsOutlined,
  Search,
  ArchiveOutlined,
  InsertDriveFileOutlined,
  FolderZipOutlined,
  LockOutlined,
  WarningAmber,
  History,
  SystemUpdateAltOutlined,
  Add,
  Edit,
  DeleteOutline,
} from "@mui/icons-material";
import { api, defaultSettings, inTauri, mockArchive } from "./api";
import { childrenOf } from "./browse";
import { humanRatio, humanSize, humanTime } from "./format";
import CompressDialog from "./CompressDialog";
import JobsPanel from "./JobsPanel";
import SettingsDialog from "./SettingsDialog";
import { checkForUpdate, installAvailableUpdate, type UpdateInfo } from "./update";
import type { ArchiveInfo, EditAction, Entry, ExtractionPlan, Job, Settings } from "./types";

type SortKey = "name" | "size" | "packed" | "ratio" | "mtime" | "attrs";

const COLUMNS: { key: SortKey; label: string; width: number; align: "left" | "right" | "center" }[] = [
  { key: "name", label: "名稱", width: 0, align: "left" },
  { key: "size", label: "體積", width: 124, align: "right" },
  { key: "packed", label: "壓縮後", width: 124, align: "right" },
  { key: "ratio", label: "比率", width: 84, align: "right" },
  { key: "mtime", label: "修改日期", width: 152, align: "left" },
  { key: "attrs", label: "屬性", width: 72, align: "center" },
];

const INNER_ARCHIVE = /\.(zip|7z|tar|gz|bz2|xz|zst|tgz|rar|jar|apk|cab|iso)$/i;
const EDITABLE_FORMATS = new Set(["SevenZip", "Zip", "Tar", "TarGz", "TarBz2", "TarZst"]);
const PREVIEW_BLOCKED = /\.(exe|com|bat|cmd|ps1|msi|scr|lnk|vbs|js|jse|wsf|hta|sh|app|dmg|pkg|jar|html?|svg|xml)$/i;

/** One level of navigation.  Folders are pure state; an inner archive carries its
 *  own source because the Rust side materialises it into a scratch file. */
interface Level {
  label: string;
  source: string;
  prefix: string;
}

const baseName = (p: string) => p.split(/[/\\]/).filter(Boolean).slice(-1)[0] ?? p;

/** The full ids belong in the settings dialog; on the chip they wrap the toolbar. */
const SHORT_ID: Record<string, string> = {
  "tar-managed": "tar",
  "zip-managed": "zip",
  "codec-managed": "gz/bz2/xz/zst",
  "7zip": "7z",
};

function childIcon(e: Entry) {
  if (e.unsafePath) return <WarningAmber fontSize="small" color="warning" />;
  if (e.isDir) return <FolderOutlined fontSize="small" />;
  if (e.encrypted) return <LockOutlined fontSize="small" />;
  if (INNER_ARCHIVE.test(e.name)) return <FolderZipOutlined fontSize="small" />;
  return <InsertDriveFileOutlined fontSize="small" />;
}

export default function App() {
  const [settings, setSettings] = useState<Settings>(defaultSettings);
  const [info, setInfo] = useState<ArchiveInfo | null>(inTauri ? null : mockArchive);
  const [levels, setLevels] = useState<Level[]>(
    inTauri ? [] : [{ label: "demo.zip", source: mockArchive.path, prefix: "" }],
  );
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState<{ key: SortKey; desc: boolean }>({ key: "name", desc: false });
  const [jobs, setJobs] = useState<Job[]>([]);
  const [notice, setNotice] = useState<string | null>(null);
  const [engineChip, setEngineChip] = useState("偵測中…");
  const [menu, setMenu] = useState<{ anchor: HTMLElement; paths: string[] } | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const [askPw, setAskPw] = useState<{ resolve: (pw: string | null) => void } | null>(null);
  const [pwInput, setPwInput] = useState("");
  const [showCompress, setShowCompress] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [extractTo, setExtractTo] = useState<{ resolve: (dir: string | null) => void } | null>(null);
  const [dirInput, setDirInput] = useState("");
  const [recentMenu, setRecentMenu] = useState<HTMLElement | null>(null);
  const [dropSources, setDropSources] = useState<string[]>([]);
  const [extractWarning, setExtractWarning] = useState<{ plan: ExtractionPlan; resolve: (ok: boolean) => void } | null>(null);
  const [renameTarget, setRenameTarget] = useState<Entry | null>(null);
  const [renameInput, setRenameInput] = useState("");
  const [deletePaths, setDeletePaths] = useState<string[] | null>(null);
  const [availableUpdate, setAvailableUpdate] = useState<UpdateInfo | null>(null);
  const [showUpdate, setShowUpdate] = useState(false);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [updateBusy, setUpdateBusy] = useState(false);
  const [updatePercent, setUpdatePercent] = useState<number | null>(null);
  const [updatePhase, setUpdatePhase] = useState("");
  const [updateError, setUpdateError] = useState<string | null>(null);
  const lastIndex = useRef(-1);
  const pollTimer = useRef<number | null>(null);
  /** In-memory only: never persisted to settings or the recent-file list. */
  const passwords = useRef(new Map<string, string>());
  /** Extraction destinations waiting for their job's terminal event. */
  const revealTargets = useRef(new Map<number, string>());
  const editRefreshTargets = useRef(new Map<number, string>());
  const openPathRef = useRef<(path: string, password?: string) => Promise<boolean>>(async () => false);

  const current = levels[levels.length - 1];

  const requestPassword = useCallback(
    () => new Promise<string | null>((resolve) => {
      setPwInput("");
      setAskPw({ resolve });
    }),
    [],
  );

  useEffect(() => {
    window.dispatchEvent(new CustomEvent("quickarc-settings", { detail: settings }));
  }, [settings.theme, settings.skin]);

  useEffect(() => {
    void api.settings().then(setSettings);
    if (!inTauri) {
      setEngineChip("瀏覽器預覽（未接 Rust）");
      return;
    }
    api
      .engines()
      .then((rows) => setEngineChip(rows.map((r) => SHORT_ID[r.id] ?? r.id).join(" · ") || "無引擎"))
      .catch((e) => setEngineChip(`引擎錯誤：${e}`));
  }, []);

  useEffect(() => {
    if (!inTauri) return;
    void checkForUpdate()
      .then((update) => {
        if (update) setAvailableUpdate(update);
      })
      .catch(() => {
        // Startup checks stay quiet; the manual action reports failures.
      });
  }, []);

  const checkNow = async () => {
    if (!inTauri) {
      setNotice("瀏覽器預覽不支援更新檢查");
      return;
    }
    setCheckingUpdate(true);
    setUpdateError(null);
    try {
      const update = await checkForUpdate();
      if (update) {
        setAvailableUpdate(update);
        setShowUpdate(true);
      } else {
        setAvailableUpdate(null);
        setShowUpdate(false);
        setNotice("目前已是最新版本");
      }
    } catch (e) {
      setNotice(`更新檢查失敗：${e}`);
    } finally {
      setCheckingUpdate(false);
    }
  };

  const installUpdate = async () => {
    setUpdateBusy(true);
    setUpdateError(null);
    setUpdatePercent(null);
    setUpdatePhase("準備中");
    try {
      await installAvailableUpdate((percent, phase) => {
        setUpdatePercent(percent);
        setUpdatePhase(phase);
      });
    } catch (e) {
      setUpdateBusy(false);
      setUpdateError(String(e));
    }
  };

  /** Jobs are polled, not pushed: a blocking command cannot report progress and a
   *  flood of per-file events would stall the webview on a 100k-entry archive. */
  const poll = useCallback(async () => {
    const snap = await api.snapshot();
    setJobs(snap.jobs);
    for (const event of snap.events) {
      const reveal = revealTargets.current.get(event.id);
      const refresh = editRefreshTargets.current.get(event.id);
      if (event.state === "Done") {
        setNotice(`${event.label} 完成 · ${event.items} 項 · ${humanSize(event.bytes)}${event.blocked ? ` · 阻擋 ${event.blocked}` : ""}`);
        revealTargets.current.delete(event.id);
        editRefreshTargets.current.delete(event.id);
        if (refresh) {
          void openPathRef.current(refresh, passwords.current.get(refresh)).then((ok) => {
            if (ok) setNotice("壓縮包已更新");
          });
        } else if (reveal && settings.openAfterExtract) {
          void api.revealPath(reveal).catch((e) => setNotice(`完成，但無法開啟目標資料夾：${e}`));
        }
      } else if (event.state === "Failed") {
        revealTargets.current.delete(event.id);
        editRefreshTargets.current.delete(event.id);
        setNotice(`${event.label} 失敗：${event.error ?? "未知錯誤"}`);
      } else if (event.state === "Cancelled") {
        revealTargets.current.delete(event.id);
        editRefreshTargets.current.delete(event.id);
      }
    }
    return snap.busy;
  }, [settings.openAfterExtract]);

  useEffect(() => {
    if (pollTimer.current !== null) {
      window.clearInterval(pollTimer.current);
      pollTimer.current = null;
    }
    if (!jobs.some((j) => j.state === "Running")) return;
    pollTimer.current = window.setInterval(() => {
      void poll().then((busy) => {
        if (!busy && pollTimer.current !== null) {
          window.clearInterval(pollTimer.current);
          pollTimer.current = null;
        }
      });
    }, 200);
    return () => {
      if (pollTimer.current !== null) {
        window.clearInterval(pollTimer.current);
        pollTimer.current = null;
      }
    };
  }, [jobs, poll]);

  const openPath = useCallback(async (path: string, password?: string): Promise<boolean> => {
    try {
      const loaded = await api.open(path, password);
      if (password) passwords.current.set(loaded.path, password);
      else passwords.current.delete(loaded.path);
      setInfo(loaded);
      setLevels([{ label: baseName(loaded.path), source: path, prefix: "" }]);
      setSearch("");
      setSelected([]);
      setNotice(null);
      setSettings((current) => ({
        ...current,
        history: [path, ...current.history.filter((p) => p.toLowerCase() !== path.toLowerCase())].slice(0, 12),
      }));
      return true;
    } catch (e) {
      const text = String(e);
      if (/密碼/.test(text) && password === undefined) {
        const given = await requestPassword();
        return given ? openPath(path, given) : false;
      }
      setNotice(`開啟失敗：${text}`);
      return false;
    }
  }, [requestPassword]);
  openPathRef.current = openPath;

  /** The Explorer verb or "open with" handed us a request before the page existed. */
  useEffect(() => {
    void api.startupRequest().then((request) => {
      if (!request) return;
      if (request.action === "compress") {
        setDropSources([request.path]);
        setShowCompress(true);
      } else {
        void openPath(request.path);
      }
    });
  }, [openPath]);

  useEffect(() => {
    if (!inTauri) return;
    let stop: (() => void) | undefined;
    (async () => {
      const { getCurrentWindow } = await import("@tauri-apps/api/window");
      stop = await getCurrentWindow().onDragDropEvent((event) => {
        if (event.payload.type !== "drop" || event.payload.paths.length === 0) return;
        const paths = event.payload.paths;
        if (paths.length === 1 && INNER_ARCHIVE.test(paths[0])) {
          void openPath(paths[0]);
          return;
        }
        // Dropping arbitrary files/folders is a compression gesture, not an attempt
        // to parse the first one as an archive.
        setDropSources(paths);
        setShowCompress(true);
      });
    })();
    return () => stop?.();
  }, [openPath]);

  const pickFile = useCallback(async () => {
    if (!inTauri) {
      setInfo(mockArchive);
      setLevels([{ label: "demo.zip", source: mockArchive.path, prefix: "" }]);
      return;
    }
    const { open } = await import("@tauri-apps/plugin-dialog");
    const choice = await open({
      multiple: false,
      filters: [{ name: "壓縮包", extensions: ["7z", "zip", "tar", "gz", "bz2", "xz", "zst", "tgz", "rar"] }],
    });
    if (typeof choice === "string") void openPath(choice);
  }, [openPath]);

  const view = useMemo(() => {
    if (!info || !current) return [];
    const needle = search.trim().toLowerCase();
    const all = childrenOf(info.entries, current.prefix);
    return needle
      ? all.filter((e) => e.name.toLowerCase().includes(needle) || e.path.toLowerCase().includes(needle))
      : all;
  }, [info, current, search]);

  const sorted = useMemo(() => {
    const dir = sort.desc ? -1 : 1;
    const ratio = (e: Entry) => (e.packed === null || e.size <= 0 ? 0 : (e.size - e.packed) / e.size);
    return [...view].sort((a, b) => {
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
      switch (sort.key) {
        case "size":
          return dir * (a.size - b.size);
        case "packed":
          return dir * ((a.packed ?? a.size) - (b.packed ?? b.size));
        case "ratio":
          return dir * (ratio(a) - ratio(b));
        case "mtime":
          return dir * ((a.mtime ?? 0) - (b.mtime ?? 0));
        case "attrs":
          return dir * a.attrs.localeCompare(b.attrs);
        default:
          return dir * a.name.localeCompare(b.name, "zh-Hant");
      }
    });
  }, [view, sort]);

  const enter = useCallback(
    async (e: Entry) => {
      if (!info || !current) return;
      if (e.isDir) {
        setLevels((ls) => [...ls, { label: e.name, source: current.source, prefix: e.path }]);
        setSelected([]);
        return;
      }
      if (!INNER_ARCHIVE.test(e.name)) {
        if (PREVIEW_BLOCKED.test(e.name)) {
          setNotice(`為了安全，不自動開啟可執行或主動內容檔案：${e.name}`);
          return;
        }
        try {
          setNotice(`正在準備預覽：${e.name}`);
          const path = await api.previewMember(info.path, e.path, passwords.current.get(info.path));
          await api.openFile(path);
          setNotice(`已用系統預設程式開啟：${e.name}`);
        } catch (err) {
          setNotice(`預覽失敗：${err}`);
        }
        return;
      }
      try {
        let loaded: ArchiveInfo;
        try {
          loaded = await api.openMember(current.source, e.path, passwords.current.get(current.source));
        } catch (err) {
          if (!/密碼/.test(String(err))) throw err;
          const given = await requestPassword();
          if (!given) return;
          loaded = await api.openMember(current.source, e.path, given);
          passwords.current.set(loaded.path, given);
        }
        setInfo(loaded);
        setLevels((ls) => [...ls, { label: e.name, source: loaded.path, prefix: "" }]);
        setSelected([]);
      } catch (err) {
        setNotice(`內層開啟失敗：${err}`);
      }
    },
    [current, info, requestPassword],
  );

  const jumpTo = (index: number) => {
    if (index < 0 || index === levels.length - 1) return;
    const target = levels[index];
    const crossedArchive = levels.slice(index + 1).some((l) => l.source !== target.source);
    setLevels((ls) => ls.slice(0, index + 1));
    setSelected([]);
    if (crossedArchive) {
      void api
        .open(target.source, passwords.current.get(target.source))
        .then((loaded) => setInfo(loaded))
        .catch((e) => setNotice(`回到上層失敗：${e}`));
    }
  };

  const runExtract = useCallback(
    async (dest: string, members: string[], testOnly = false) => {
      if (!info) return;
      try {
        const request = {
          archive: info.path,
          dest,
          members,
          password: passwords.current.get(info.path),
          overwrite: settings.overwrite,
          repairNames: settings.repairNames,
          testOnly,
          maxBytes: settings.maxExtractGb * 1024 ** 3,
        };
        if (!testOnly) {
          const plan = await api.planExtract(request);
          if (plan.limitExceeded) {
            setNotice(`已阻止解壓：內容 ${humanSize(plan.totalSize)}，超過 ${settings.maxExtractGb} GB 上限`);
            return;
          }
          if (plan.diskShortfall > 0) {
            setNotice(`已阻止解壓：磁碟可用空間仍不足 ${humanSize(plan.diskShortfall)}`);
            return;
          }
          if (plan.warnings.length > 0) {
            const proceed = await new Promise<boolean>((resolve) => setExtractWarning({ plan, resolve }));
            if (!proceed) return;
          }
        }
        const id = await api.startExtract(request);
        if (!testOnly) revealTargets.current.set(id, dest);
        // One poll right away.  The interval only starts once a Running job is in
        // state, and a fast job can finish before anything asks for it.
        await poll();
        setNotice(testOnly ? "已送進工作佇列：測試完整性" : "已送進工作佇列");
      } catch (e) {
        setNotice(`無法開始工作：${e}`);
      }
    },
    [info, poll, settings],
  );

  const runEdit = useCallback(
    async (action: EditAction, label: string) => {
      if (!info) return;
      if (levels.length > 1) {
        setNotice("內層壓縮包不能直接編輯；請先解壓後再開啟，避免改到暫存副本而沒有更新外層檔案");
        return;
      }
      if (!EDITABLE_FORMATS.has(info.format)) {
        setNotice(`${info.format} 不支援直接編輯；請先解壓後重新建立壓縮包`);
        return;
      }
      try {
        const id = await api.startEdit({
          archive: info.path,
          password: passwords.current.get(info.path),
          action,
        });
        editRefreshTargets.current.set(id, current?.source ?? info.path);
        await poll();
        setNotice(`已送進工作佇列：${label}`);
      } catch (e) {
        setNotice(`無法開始編輯：${e}`);
      }
    },
    [current?.source, info, levels.length, poll],
  );

  const addToArchive = useCallback(
    async (directory: boolean) => {
      if (!info) return;
      if (!inTauri) {
        setNotice("瀏覽器預覽不支援修改壓縮包");
        return;
      }
      const { open } = await import("@tauri-apps/plugin-dialog");
      const picked = await open({
        directory,
        multiple: true,
        title: directory ? "加入資料夾" : "加入檔案",
      });
      if (!picked) return;
      const sources = Array.isArray(picked) ? picked : [picked];
      await runEdit({ kind: "add", sources, prefix: current?.prefix ?? "" }, directory ? "加入資料夾" : "加入檔案");
    },
    [current?.prefix, info, runEdit],
  );

  const confirmDelete = async () => {
    const paths = deletePaths;
    setDeletePaths(null);
    if (paths && paths.length > 0) {
      await runEdit({ kind: "delete", members: paths }, `刪除 ${paths.length} 項`);
    }
  };

  const confirmRename = async () => {
    const target = renameTarget;
    const next = renameInput.trim();
    setRenameTarget(null);
    if (target && next && next !== target.name) {
      await runEdit({ kind: "rename", member: target.path, newName: next }, "重新命名");
    }
  };

  const smartExtract = useCallback(async () => {
    if (!info) return;
    const members = selected.length > 0 ? selected : [];
    if (members.length === 0 && info.entries.length > 400) {
      // Many top-level entries usually means the archive lacks a single root folder;
      // asking is cheaper than dumping hundreds of files next to the archive.
      const dir = await new Promise<string | null>((resolve) => {
        setDirInput(info.path.replace(/[^/\\]+$/, "") + baseName(info.path).replace(/\.[^.]+$/, "") + "/");
        setExtractTo({ resolve });
      });
      if (dir) await runExtract(dir, members);
      return;
    }
    await runExtract(info.path.replace(/[^/\\]+$/, ""), members);
  }, [info, runExtract, selected]);

  const pickDir = useCallback(async () => {
    if (!info) return;
    let dir: string | null = null;
    if (inTauri) {
      const { open } = await import("@tauri-apps/plugin-dialog");
      dir = await open({ directory: true, title: "解壓到哪個資料夾" });
    } else {
      dir = await new Promise<string | null>((resolve) => {
        setDirInput("D:/解壓到這裡/");
        setExtractTo({ resolve });
      });
    }
    if (dir) await runExtract(dir, selected);
  }, [info, runExtract, selected]);

  const copyPaths = async () => {
    if (!menu) return;
    try {
      await navigator.clipboard.writeText(menu.paths.join("\n"));
      setNotice(`已複製 ${menu.paths.length} 條內部路徑`);
    } catch {
      setNotice("複製失敗：瀏覽器不允許存取剪貼簿");
    }
    setMenu(null);
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const typing = (e.target as HTMLElement | null)?.tagName === "INPUT" || (e.target as HTMLElement | null)?.tagName === "TEXTAREA";
      if (e.key === "F5") {
        e.preventDefault();
        if (current) void openPath(current.source);
      } else if (e.altKey && e.key === "ArrowUp") {
        e.preventDefault();
        jumpTo(levels.length - 2);
      } else if (!typing && e.key === "Delete") {
        if (selected.length > 0) setDeletePaths(selected);
        else setSelected([]);
      } else if (!typing && e.key === "F2" && selected.length === 1) {
        e.preventDefault();
        const row = view.find((entry) => entry.path === selected[0]);
        if (row) {
          setRenameTarget(row);
          setRenameInput(row.name);
        }
      } else if (!typing && (e.ctrlKey || e.metaKey)) {
        const k = e.key.toLowerCase();
        if (k === "o") {
          e.preventDefault();
          void pickFile();
        } else if (k === "e" && !e.shiftKey) {
          e.preventDefault();
          void smartExtract();
        } else if (k === "e" && e.shiftKey) {
          e.preventDefault();
          void pickDir();
        } else if (k === "n") {
          e.preventDefault();
          setShowCompress(true);
        } else if (k === "a") {
          e.preventDefault();
          setSelected(sorted.map((s) => s.path));
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [levels, sorted, current, info, selected, view]);

  const clickRow = (e: React.MouseEvent, path: string, index: number) => {
    if (e.shiftKey && lastIndex.current >= 0) {
      const [a, b] = [Math.min(lastIndex.current, index), Math.max(lastIndex.current, index)];
      setSelected(sorted.slice(a, b + 1).map((r) => r.path));
    } else if (e.ctrlKey || e.metaKey) {
      setSelected((s) => (s.includes(path) ? s.filter((x) => x !== path) : [...s, path]));
      lastIndex.current = index;
    } else {
      setSelected([path]);
      lastIndex.current = index;
    }
  };

  const compressInitialSources = useMemo(
    () => dropSources.length > 0
      ? dropSources
      : selected.length > 0
        ? selected
        : current?.prefix
          ? [current.prefix]
          : [],
    [current?.prefix, dropSources, selected],
  );

  const suggestedArchive = useMemo(() => {
    if (!info) {
      const first = dropSources[0];
      if (!first) return "";
      return `${first.replace(/[^/\\]+$/, "")}${baseName(first).replace(/\.[^.]+$/, "")}.7z`;
    }
    const folder = current?.prefix.replace(/\/$/, "") ?? "";
    const stem = folder ? folder.split("/").slice(-1)[0] : baseName(info.path).replace(/\.[^.]+$/, "");
    return `${info.path.replace(/[^/\\]+$/, "")}${stem}.7z`;
  }, [current, dropSources, info]);

  return (
    <Box sx={{ height: "100vh", display: "flex", flexDirection: "column" }}>
      <AppBar position="static" color="default" elevation={0} sx={{ borderBottom: 1, borderColor: "divider" }}>
        <Toolbar variant="dense" sx={{ gap: 1, flexWrap: "wrap" }}>
          <Tooltip title="開啟壓縮包 (Ctrl+O)">
            <Button size="small" startIcon={<FolderOutlined />} onClick={() => void pickFile()}>
              開啟
            </Button>
          </Tooltip>
          <Tooltip title="最近開啟">
            <span>
              <IconButton
                size="small"
                aria-label="最近開啟"
                disabled={settings.history.length === 0}
                onClick={(e) => setRecentMenu(e.currentTarget)}
              >
                <History fontSize="small" />
              </IconButton>
            </span>
          </Tooltip>
          <Menu
            anchorEl={recentMenu}
            open={!!recentMenu}
            onClose={() => setRecentMenu(null)}
            slotProps={{ paper: { sx: { minWidth: 420, maxWidth: 620 } } }}
          >
            {settings.history.map((path) => (
              <MenuItem
                key={path}
                onClick={() => {
                  setRecentMenu(null);
                  void openPath(path);
                }}
              >
                <Box sx={{ minWidth: 0 }}>
                  <Typography variant="body2" noWrap>{baseName(path)}</Typography>
                  <Typography variant="caption" color="text.secondary" noWrap sx={{ display: "block" }}>
                    {path}
                  </Typography>
                </Box>
              </MenuItem>
            ))}
          </Menu>
          <Tooltip title="智慧解壓 (Ctrl+E)">
            <span>
              <Button size="small" variant="contained" startIcon={<DownloadOutlined />} disabled={!info} onClick={() => void smartExtract()}>
                智慧解壓{selected.length > 0 ? `（${selected.length} 項）` : ""}
              </Button>
            </span>
          </Tooltip>
          <Tooltip title="壓縮選取項目 (Ctrl+N)">
            <span>
              <Button size="small" startIcon={<UploadOutlined />} disabled={!info} onClick={() => setShowCompress(true)}>
                壓縮
              </Button>
            </span>
          </Tooltip>
          <Tooltip title={levels.length > 1 ? "內層壓縮包請先解壓再編輯" : "加入檔案到目前資料夾"}>
            <span>
              <Button
                size="small"
                startIcon={<Add />}
                disabled={!info || levels.length > 1 || !EDITABLE_FORMATS.has(info.format)}
                onClick={() => void addToArchive(false)}
              >
                加入
              </Button>
            </span>
          </Tooltip>
          <Tooltip title="測試完整性，不寫檔">
            <span>
              <Button
                size="small"
                startIcon={<CheckCircleOutline />}
                disabled={!info}
                onClick={() => void runExtract(info?.path.replace(/[^/\\]+$/, "") ?? ".", selected, true)}
              >
                測試
              </Button>
            </span>
          </Tooltip>
          <Divider orientation="vertical" flexItem />
          <Tooltip title="上層 (Alt+↑)">
            <span>
              <IconButton size="small" aria-label="上層" disabled={levels.length <= 1} onClick={() => jumpTo(levels.length - 2)}>
                <ArrowUpwardOutlined fontSize="small" />
              </IconButton>
            </span>
          </Tooltip>
          <Box sx={{ flex: 1 }} />
          <TextField
            size="small"
            placeholder="搜尋目前資料夾"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            sx={{ width: 240 }}
            InputProps={{ startAdornment: <Box sx={{ mr: 1, display: "flex" }}><Search fontSize="small" sx={{ color: "text.secondary" }} /></Box> }}
          />
          {availableUpdate && (
            <Chip
              size="small"
              color="warning"
              variant="filled"
              icon={<SystemUpdateAltOutlined />}
              label={`更新 v${availableUpdate.version}`}
              onClick={() => setShowUpdate(true)}
            />
          )}
          <Chip size="small" label={engineChip} color="primary" variant="outlined" />
          <Tooltip title={checkingUpdate ? "檢查更新中…" : "檢查更新"}>
            <span>
              <IconButton size="small" aria-label="檢查更新" disabled={checkingUpdate} onClick={() => void checkNow()}>
                <SystemUpdateAltOutlined fontSize="small" />
              </IconButton>
            </span>
          </Tooltip>
          <Tooltip title="解壓到指定目錄 (Ctrl+Shift+E)">
            <span>
              <Chip size="small" label={info ? `${info.format} · ${info.engine}` : "未開啟"} variant="outlined" onClick={() => void pickDir()} />
            </span>
          </Tooltip>
          <Tooltip title="重新讀取 (F5)">
            <IconButton size="small" aria-label="重新讀取" onClick={() => current && void openPath(current.source)}>
              <Refresh fontSize="small" />
            </IconButton>
          </Tooltip>
          <Tooltip title="設定">
            <IconButton size="small" aria-label="設定" onClick={() => setShowSettings(true)}>
              <SettingsOutlined fontSize="small" />
            </IconButton>
          </Tooltip>
        </Toolbar>
      </AppBar>

      <Box sx={{ px: 1.5, py: 0.75, display: "flex", alignItems: "center", gap: 1 }}>
        <ArchiveOutlined sx={{ fontSize: 18, color: "text.secondary" }} />
        {levels.length > 0 ? (
          <Breadcrumbs sx={{ "& .MuiLink-root": { cursor: "pointer" } }}>
            {levels.map((l, i) => (
              <Link
                key={`${l.source}-${l.prefix}-${i}`}
                underline={i === levels.length - 1 ? "none" : "hover"}
                color={i === levels.length - 1 ? "text.primary" : "primary.main"}
                onClick={() => jumpTo(i)}
              >
                {l.label}
              </Link>
            ))}
          </Breadcrumbs>
        ) : (
          <Typography variant="body2" color="text.secondary">
            把壓縮包或資料夾拖進來
          </Typography>
        )}
      </Box>

      <Box sx={{ flex: 1, mx: 1.5, mb: 1, overflow: "auto", border: 1, borderColor: "divider", borderRadius: 2, bgcolor: "background.paper" }}>
        {sorted.length === 0 ? (
          <Box sx={{ height: "100%", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 1.5 }}>
            <ArchiveOutlined sx={{ fontSize: 48, color: "text.secondary" }} />
            <Typography variant="h6">{info ? (search ? "沒有符合的檔案" : "這個資料夾是空的") : "把壓縮包或資料夾拖進來"}</Typography>
            <Typography variant="body2" color="text.secondary">
              支援 7z / zip / tar / gz / bz2 / zst　中文舊編碼檔名自動修復　越界路徑預設阻擋
            </Typography>
          </Box>
        ) : (
          <Table size="small" stickyHeader sx={{ tableLayout: "fixed" }}>
            <TableHead>
              <TableRow>
                {COLUMNS.map((c) => (
                  <TableCell key={c.label} align={c.align} sx={{ width: c.width || undefined }} onClick={() => setSort((s) => (s.key === c.key ? { key: c.key, desc: !s.desc } : { key: c.key, desc: false }))}>
                    {c.label}
                    {sort.key === c.key ? (sort.desc ? " ▼" : " ▲") : ""}
                  </TableCell>
                ))}
                <TableCell align="center">檔名編碼</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {sorted.map((e, i) => (
                <TableRow
                  key={e.path}
                  className={e.unsafePath ? "unsafe" : undefined}
                  selected={selected.includes(e.path)}
                  aria-selected={selected.includes(e.path)}
                  aria-label={`${e.isDir ? "資料夾" : "檔案"} ${e.name}${e.unsafePath ? "，越界路徑已阻擋" : ""}`}
                  tabIndex={0}
                  hover
                  onClick={(ev) => clickRow(ev, e.path, i)}
                  onDoubleClick={() => void enter(e)}
                  onKeyDown={(ev) => {
                    if (ev.key === "Enter") {
                      ev.preventDefault();
                      void enter(e);
                    } else if (ev.key === " ") {
                      ev.preventDefault();
                      clickRow(ev as unknown as React.MouseEvent, e.path, i);
                    }
                  }}
                  onContextMenu={(ev) => {
                    ev.preventDefault();
                    if (!selected.includes(e.path)) setSelected([e.path]);
                    setMenu({ anchor: ev.currentTarget, paths: selected.includes(e.path) ? selected : [e.path] });
                  }}
                >
                  <TableCell>
                    <Box sx={{ display: "flex", alignItems: "center", gap: 1, minWidth: 0 }}>
                      {childIcon(e)}
                      <Box component="span" sx={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                        {e.name}
                      </Box>
                    </Box>
                  </TableCell>
                  <TableCell align="right">{humanSize(e.size)}</TableCell>
                  <TableCell align="right">{e.packed === null ? "—" : humanSize(e.packed)}</TableCell>
                  <TableCell align="right">{humanRatio(e.size, e.packed)}</TableCell>
                  <TableCell>{humanTime(e.mtime)}</TableCell>
                  <TableCell align="center">{e.attrs}</TableCell>
                  <TableCell align="center">{e.codec ? <Chip size="small" label={e.codec} /> : ""}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </Box>

      <JobsPanel
        jobs={jobs}
        onCancel={(id) => void api.cancel(id)}
        onClear={() => {
          void api.clearJobs().then(() => void poll());
        }}
      />

      <Box sx={{ px: 2, py: 0.75, borderTop: 1, borderColor: "divider", display: "flex", gap: 2, alignItems: "center" }}>
        <Typography variant="caption" color="text.secondary">
          {info
            ? `${current?.prefix ?? ""}${sorted.length} 項 · 包內共 ${info.entries.length} 條 · ${humanSize(info.totalSize)} · ${info.engine}`
            : "待機"}
        </Typography>
        <Box sx={{ flex: 1 }} />
        {selected.length > 0 && (
          <Typography variant="caption" color="text.secondary">
            已選 {selected.length} 項
          </Typography>
        )}
        <Typography variant="caption" color="text.secondary">
          {inTauri ? "Tauri" : "瀏覽器預覽"}
        </Typography>
      </Box>

      <Menu open={!!menu} anchorEl={menu?.anchor ?? null} onClose={() => setMenu(null)}>
        <MenuItem
          onClick={() => {
            const path = menu?.paths[0];
            const row = view.find((e) => e.path === path);
            setMenu(null);
            if (row) void enter(row);
          }}
        >
          開啟 / 進入
        </MenuItem>
        <MenuItem
          onClick={() => {
            const paths = menu?.paths ?? [];
            setMenu(null);
            void runExtract(info?.path.replace(/[^/\\]+$/, "") ?? ".", paths);
          }}
        >
          解壓選取項目到壓縮包所在資料夾
        </MenuItem>
        <MenuItem disabled={levels.length > 1} onClick={() => { setMenu(null); void addToArchive(false); }}>
          加入檔案…
        </MenuItem>
        <MenuItem disabled={levels.length > 1} onClick={() => { setMenu(null); void addToArchive(true); }}>
          加入資料夾…
        </MenuItem>
        <MenuItem
          disabled={levels.length > 1 || (menu?.paths.length ?? 0) !== 1}
          onClick={() => {
            const row = view.find((entry) => entry.path === menu?.paths[0]);
            setMenu(null);
            if (row) {
              setRenameTarget(row);
              setRenameInput(row.name);
            }
          }}
        >
          重新命名（F2）
        </MenuItem>
        <MenuItem
          disabled={levels.length > 1 || (menu?.paths.length ?? 0) === 0}
          onClick={() => {
            const paths = menu?.paths ?? [];
            setMenu(null);
            if (paths.length > 0) setDeletePaths(paths);
          }}
        >
          刪除選取項目（Del）
        </MenuItem>
        <Divider />
        <MenuItem onClick={() => void copyPaths()}>複製完整路徑（{menu?.paths.length ?? 0} 條）</MenuItem>
        <MenuItem
          onClick={() => {
            const paths = menu?.paths ?? [];
            setMenu(null);
            void api
              .hash(paths[0] ?? "", "sha256")
              .then((h) => setNotice(`SHA-256：${h}`))
              .catch((e) => setNotice(`雜湊失敗：${e}`));
          }}
        >
          計算 SHA-256
        </MenuItem>
      </Menu>

      <CompressDialog
        open={showCompress}
        onClose={() => {
          setShowCompress(false);
          setDropSources([]);
        }}
        settings={settings}
        suggestedArchive={suggestedArchive}
        initialSources={compressInitialSources}
        onStart={(opts) => {
          setShowCompress(false);
          setDropSources([]);
          void api
            .startCompress(opts)
            .then(() => poll())
            .then(() => setNotice("已送進工作佇列：壓縮"))
            .catch((e) => setNotice(`無法開始工作：${e}`));
        }}
      />

      <SettingsDialog
        open={showSettings}
        onClose={() => setShowSettings(false)}
        settings={settings}
        onSaved={(next) => {
          setSettings(next);
          setNotice("設定已儲存");
        }}
      />

      <Dialog open={!!askPw} onClose={() => { askPw?.resolve(null); setAskPw(null); }}>
        <DialogTitle>這個壓縮包需要密碼</DialogTitle>
        <DialogContent>
          <TextField
            autoFocus
            fullWidth
            type="password"
            label="密碼"
            value={pwInput}
            onChange={(e) => setPwInput(e.target.value)}
            helperText="密碼只傳給引擎，不會寫進記錄或畫面輸出"
          />
        </DialogContent>
        <DialogActions>
          <Button onClick={() => { askPw?.resolve(null); setAskPw(null); setPwInput(""); }}>取消</Button>
          <Button variant="contained" onClick={() => { askPw?.resolve(pwInput); setAskPw(null); setPwInput(""); }}>確定</Button>
        </DialogActions>
      </Dialog>

      <Dialog
        open={!!extractWarning}
        onClose={() => {
          extractWarning?.resolve(false);
          setExtractWarning(null);
        }}
        maxWidth="sm"
        fullWidth
      >
        <DialogTitle>解壓前確認</DialogTitle>
        <DialogContent>
          <Typography variant="body2">
            選取 {extractWarning?.plan.selectedItems ?? 0} 項，預計寫入 {humanSize(extractWarning?.plan.totalSize ?? 0)}。
          </Typography>
          <Box component="ul" sx={{ mt: 1.5, mb: 0, pl: 2.5 }}>
            {extractWarning?.plan.warnings.map((warning) => (
              <Typography key={warning} component="li" variant="body2" color="warning.main" sx={{ mb: 0.75 }}>
                {warning}
              </Typography>
            ))}
          </Box>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => { extractWarning?.resolve(false); setExtractWarning(null); }}>取消</Button>
          <Button
            color="warning"
            variant="contained"
            onClick={() => { extractWarning?.resolve(true); setExtractWarning(null); }}
          >
            仍然解壓
          </Button>
        </DialogActions>
      </Dialog>

      <Dialog open={!!extractTo} onClose={() => { extractTo?.resolve(null); setExtractTo(null); }}>
        <DialogTitle>解壓到指定目錄</DialogTitle>
        <DialogContent>
          <TextField
            autoFocus
            fullWidth
            label="目標資料夾"
            value={dirInput}
            onChange={(e) => setDirInput(e.target.value)}
            helperText={inTauri ? "建議直接用工具列的資料夾選取器" : "瀏覽器預覽只能手打路徑"}
          />
        </DialogContent>
        <DialogActions>
          <Button onClick={() => { extractTo?.resolve(null); setExtractTo(null); }}>取消</Button>
          <Button variant="contained" disabled={!dirInput.trim()} onClick={() => { extractTo?.resolve(dirInput.trim()); setExtractTo(null); }}>
            解壓
          </Button>
        </DialogActions>
      </Dialog>

      <Dialog open={!!renameTarget} onClose={() => setRenameTarget(null)} maxWidth="xs" fullWidth>
        <DialogTitle>重新命名</DialogTitle>
        <DialogContent>
          <TextField
            autoFocus
            fullWidth
            label="新名稱"
            value={renameInput}
            onChange={(e) => setRenameInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void confirmRename();
            }}
            helperText="只能修改目前層級的名稱，不能包含 / 或 \"
          />
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setRenameTarget(null)}>取消</Button>
          <Button
            variant="contained"
            startIcon={<Edit />}
            disabled={!renameInput.trim() || renameInput.trim() === renameTarget?.name}
            onClick={() => void confirmRename()}
          >
            重新命名
          </Button>
        </DialogActions>
      </Dialog>

      <Dialog open={!!deletePaths} onClose={() => setDeletePaths(null)} maxWidth="sm" fullWidth>
        <DialogTitle>刪除壓縮包內項目？</DialogTitle>
        <DialogContent>
          <Typography variant="body2" color="text.secondary">
            會先建立完整替代壓縮包，驗證成功後才替換原檔。以下 {deletePaths?.length ?? 0} 項將被移除：
          </Typography>
          <Box sx={{ mt: 1.5, maxHeight: 220, overflow: "auto", border: 1, borderColor: "divider", borderRadius: 1, p: 1 }}>
            {deletePaths?.map((path) => (
              <Typography key={path} variant="body2" noWrap>{path}</Typography>
            ))}
          </Box>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setDeletePaths(null)}>取消</Button>
          <Button color="error" variant="contained" startIcon={<DeleteOutline />} onClick={() => void confirmDelete()}>
            刪除
          </Button>
        </DialogActions>
      </Dialog>

      <Dialog open={showUpdate} onClose={() => !updateBusy && setShowUpdate(false)} maxWidth="sm" fullWidth>
        <DialogTitle>發現新版本</DialogTitle>
        <DialogContent>
          <Typography variant="body2" color="text.secondary">
            {availableUpdate?.currentVersion ?? "目前版本"} → {availableUpdate?.version ?? "新版本"}
          </Typography>
          {availableUpdate?.date && (
            <Typography variant="caption" color="text.secondary" sx={{ display: "block", mt: 0.5 }}>
              {humanTime(Math.floor(new Date(availableUpdate.date).getTime() / 1000))}
            </Typography>
          )}
          <Box
            component="pre"
            sx={{
              mt: 1.5,
              p: 1.25,
              maxHeight: 240,
              overflow: "auto",
              whiteSpace: "pre-wrap",
              fontFamily: "inherit",
              fontSize: 13,
              border: 1,
              borderColor: "divider",
              borderRadius: 1,
              bgcolor: "background.default",
            }}
          >
            {availableUpdate?.body?.trim() || "此版本包含功能與穩定性更新。"}
          </Box>
          {updateBusy && (
            <Box sx={{ mt: 2 }}>
              <LinearProgress
                variant={updatePercent === null ? "indeterminate" : "determinate"}
                value={updatePercent ?? 0}
              />
              <Typography variant="caption" color="text.secondary" sx={{ display: "block", mt: 0.75 }}>
                {updatePhase}{updatePercent !== null ? ` · ${Math.round(updatePercent)}%` : ""}
              </Typography>
            </Box>
          )}
          {updateError && (
            <Typography color="error" variant="body2" sx={{ mt: 1.5 }}>
              更新失敗：{updateError}
            </Typography>
          )}
        </DialogContent>
        <DialogActions>
          <Button disabled={updateBusy} onClick={() => setShowUpdate(false)}>稍後</Button>
          <Button variant="contained" disabled={updateBusy || !availableUpdate} onClick={() => void installUpdate()}>
            {updateBusy ? "更新中…" : "下載並安裝"}
          </Button>
        </DialogActions>
      </Dialog>

      <Snackbar open={!!notice} autoHideDuration={6000} onClose={() => setNotice(null)} message={notice ?? ""} />
    </Box>
  );
}
