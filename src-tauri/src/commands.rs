//! The command surface the React layer invokes.  Everything here is thin on
//! purpose: policy lives in qarc-core so it stays testable without a window.
//!
//! Long operations are jobs, not blocking calls.  A synchronous `extract` command
//! holds the IPC thread, so the UI could neither show progress nor cancel.

use qarc_core::{
    ArchiveInfo, CancelToken, CompressOptions, EditAction, EditRequest, EngineReport, ExtractRequest,
    ExtractionPlan, Job, JobState, Jobs, Ops, Outcome, Settings,
};
use std::path::Path;
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Manager, State};

pub struct Shared {
    pub ops: Arc<Ops>,
    pub jobs: Arc<Jobs>,
    pub settings: Mutex<Settings>,
    /// Set from the command line: this is what the Explorer verbs and
    /// "open with" hand us, and the page does not exist yet when main runs.
    pub startup: Mutex<Option<StartupRequest>>,
}

#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StartupRequest {
    pub path: String,
    /// "open", "extract" or "compress".
    pub action: String,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub jobs: Vec<Job>,
    /// Drained since the previous poll, so the UI cannot react to one job twice.
    pub events: Vec<Job>,
    pub busy: bool,
}

fn base_name(path: &str) -> String {
    Path::new(path)
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| path.to_string())
}

/// Run the work on a worker thread, streaming progress into the registry.
fn spawn_job(
    app: &AppHandle,
    kind: &'static str,
    label: String,
    detail: String,
    work: impl FnOnce(Arc<Ops>, u64, CancelToken) -> Outcome + Send + 'static,
) -> Result<u64, String> {
    let shared = app.state::<Shared>();
    let (id, token) = shared
        .jobs
        .begin(kind, label, detail)
        .ok_or_else(|| "工作佇列已滿，請等目前的作業結束".to_string())?;
    let (ops, jobs) = (shared.ops.clone(), shared.jobs.clone());
    std::thread::spawn(move || {
        let outcome = work(ops, id, token);
        let state = if outcome.cancelled {
            JobState::Cancelled
        } else if outcome.ok {
            JobState::Done
        } else {
            JobState::Failed
        };
        let error = if outcome.cancelled {
            Some("已取消".to_string())
        } else if outcome.ok {
            None
        } else {
            Some(outcome.errors.join("；"))
        };
        jobs.finish(id, state, outcome.items, outcome.bytes_out, outcome.blocked.len(), error);
    });
    Ok(id)
}

/// An engine error becomes an Outcome, so cancellation reads as partial work
/// rather than as a crash the user cannot interpret.
fn settle(result: qarc_core::EngineResult<Outcome>) -> Outcome {
    result.unwrap_or_else(|e| Outcome {
        ok: false,
        cancelled: matches!(e, qarc_core::EngineError::Cancelled),
        errors: vec![e.to_string()],
        ..Default::default()
    })
}

/// One-shot: the UI asks once at mount and gets the requested action, if any.
#[tauri::command]
pub fn take_startup_request(shared: State<'_, Shared>) -> Option<StartupRequest> {
    shared.startup.lock().ok().and_then(|mut request| request.take())
}

#[tauri::command]
pub fn open_archive(
    archive: String,
    password: Option<String>,
    shared: State<'_, Shared>,
) -> Result<ArchiveInfo, String> {
    let info = shared
        .ops
        .list(Path::new(&archive), password.as_deref())
        .map_err(|e| e.to_string())?;
    if let Ok(mut s) = shared.settings.lock() {
        s.record(&archive);
        let _ = s.save();
    }
    Ok(info)
}

/// Open an archive stored inside another one.  The inner file is materialised in a
/// scratch folder so every engine can re-read it as a normal path.
#[tauri::command]
pub fn open_member(
    archive: String,
    member: String,
    password: Option<String>,
    shared: State<'_, Shared>,
) -> Result<ArchiveInfo, String> {
    let (path, info) =
        qarc_core::open_nested(&shared.ops, Path::new(&archive), &member, password.as_deref())
            .map_err(|e| e.to_string())?;
    Ok(ArchiveInfo {
        path: path.to_string_lossy().into_owned(),
        ..info
    })
}

/// Extract one ordinary member into a scratch folder and return the real path so
/// the UI can hand it to the system's default application.  Executable/script
/// extensions are rejected by the frontend before this command is called.
#[tauri::command]
pub fn preview_member(
    archive: String,
    member: String,
    password: Option<String>,
    shared: State<'_, Shared>,
) -> Result<String, String> {
    let source = Path::new(&archive);
    let base = qarc_core::scratch_dir(source);
    let dest = base.join(format!(
        "preview-{:016x}",
        qarc_core::human::simple_hash(&member)
    ));
    let _ = std::fs::remove_dir_all(&dest);
    std::fs::create_dir_all(&dest).map_err(|e| e.to_string())?;
    let req = ExtractRequest {
        archive,
        dest: dest.to_string_lossy().into_owned(),
        members: vec![member.clone()],
        password,
        overwrite: qarc_core::Overwrite::Always,
        repair_names: true,
        test_only: false,
        max_bytes: 0,
    };
    let outcome = shared
        .ops
        .extract(&req, &mut |_| {}, None)
        .map_err(|e| e.to_string())?;
    if outcome.cancelled {
        return Err("預覽已取消".into());
    }
    if !outcome.ok {
        return Err(outcome.errors.join("；"));
    }
    if !outcome.blocked.is_empty() {
        return Err(outcome.blocked.join("；"));
    }
    let target = qarc_core::pathguard::safe_join(&dest, &member).map_err(|e| e.to_string())?;
    if !target.is_file() {
        return Err(format!("找不到預覽檔案：{member}"));
    }
    Ok(target.to_string_lossy().into_owned())
}

#[tauri::command]
pub fn plan_extract(req: ExtractRequest, shared: State<'_, Shared>) -> Result<ExtractionPlan, String> {
    shared.ops.plan_extract(&req).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn start_extract(app: AppHandle, req: ExtractRequest) -> Result<u64, String> {
    let detail = if req.test_only {
        "測試完整性"
    } else if req.members.is_empty() {
        "解壓全部"
    } else {
        "解壓選取項目"
    };
    let kind = if req.test_only { "test" } else { "extract" };
    let jobs = app.state::<Shared>().jobs.clone();
    spawn_job(
        &app,
        kind,
        base_name(&req.archive),
        detail.into(),
        move |ops, id, token| {
            let report = &mut |p| jobs.report(id, &p);
            settle(ops.extract(&req, report, Some(&token)))
        },
    )
}

#[tauri::command]
pub fn start_edit(app: AppHandle, req: EditRequest) -> Result<u64, String> {
    let detail = match &req.action {
        EditAction::Add { .. } => "加入項目",
        EditAction::Delete { .. } => "刪除項目",
        EditAction::Rename { .. } => "重新命名",
    };
    let jobs = app.state::<Shared>().jobs.clone();
    spawn_job(
        &app,
        "edit",
        base_name(&req.archive),
        detail.into(),
        move |ops, id, token| {
            let report = &mut |p| jobs.report(id, &p);
            settle(ops.edit(&req, report, Some(&token)))
        },
    )
}

#[tauri::command]
pub fn start_compress(app: AppHandle, opts: CompressOptions) -> Result<u64, String> {
    let jobs = app.state::<Shared>().jobs.clone();
    spawn_job(
        &app,
        "compress",
        base_name(&opts.archive),
        "壓縮中".into(),
        move |ops, id, token| {
            let report = &mut |p| jobs.report(id, &p);
            settle(ops.create(&opts, report, Some(&token)))
        },
    )
}

#[tauri::command]
pub fn job_snapshot(shared: State<'_, Shared>) -> Snapshot {
    let jobs = shared.jobs.snapshot();
    let events = shared
        .jobs
        .take_events()
        .into_iter()
        .map(|(_, job)| job)
        .collect();
    let busy = jobs.iter().any(|j| j.state == JobState::Running);
    Snapshot { jobs, events, busy }
}

#[tauri::command]
pub fn cancel_job(shared: State<'_, Shared>, id: u64) -> bool {
    shared.jobs.cancel(id)
}

#[tauri::command]
pub fn clear_jobs(shared: State<'_, Shared>) -> usize {
    shared.jobs.clear_finished()
}

#[tauri::command]
pub fn hash_file(path: String, algo: String) -> Result<String, String> {
    let algo = match algo.to_lowercase().as_str() {
        "md5" => qarc_core::Algo::Md5,
        _ => qarc_core::Algo::Sha256,
    };
    qarc_core::digest_file(Path::new(&path), algo).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn list_engines(shared: State<'_, Shared>) -> Vec<EngineReport> {
    shared.ops.fleet_report()
}

#[tauri::command]
pub fn get_settings(shared: State<'_, Shared>) -> Settings {
    shared.settings.lock().map(|s| s.clone()).unwrap_or_default()
}

#[tauri::command]
pub fn set_settings(settings: Settings, shared: State<'_, Shared>) -> Result<(), String> {
    // Save first: if the disk rejects it the in-memory copy stays untouched, so the
    // UI never claims a setting that will vanish on restart.
    settings.save().map_err(|e| e.to_string())?;
    let mut current = shared.settings.lock().map_err(|e| e.to_string())?;
    *current = settings;
    Ok(())
}

#[tauri::command]
pub fn clear_history(shared: State<'_, Shared>) -> Result<(), String> {
    let mut current = shared.settings.lock().map_err(|e| e.to_string())?;
    current.history.clear();
    current.save().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn shell_preview_text() -> String {
    crate::shell::reg_preview(
        &std::env::current_exe().map(|p| p.display().to_string()).unwrap_or_default(),
    )
}

#[tauri::command]
pub fn shell_is_installed() -> bool {
    crate::shell::installed()
}

#[tauri::command]
pub fn shell_install() -> Result<(), String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    crate::shell::install(&exe.to_string_lossy())
}

#[tauri::command]
pub fn shell_uninstall() -> Result<(), String> {
    crate::shell::uninstall()
}


#[tauri::command]
pub fn recycle_paths(paths: Vec<String>) -> Result<(), String> {
    crate::shell::recycle(&paths)
}

/// Used by the compression dialog before it truncates an existing target.
#[tauri::command]
pub fn path_exists(path: String) -> bool {
    Path::new(&path).exists()
}

/// Reveal an extraction destination in the platform file manager.  This takes a
/// path argument directly rather than composing a shell command, so names with
/// quotes or metacharacters cannot become executable text.
#[tauri::command]
pub fn open_file(path: String) -> Result<(), String> {
    let target = Path::new(&path);
    if !target.is_file() {
        return Err(format!("檔案不存在：{path}"));
    }

    #[cfg(target_os = "windows")]
    let mut command = std::process::Command::new("explorer.exe");
    #[cfg(target_os = "macos")]
    let mut command = std::process::Command::new("open");
    #[cfg(all(unix, not(target_os = "macos")))]
    let mut command = std::process::Command::new("xdg-open");
    #[cfg(not(any(target_os = "windows", target_os = "macos", unix)))]
    return Err("此平台尚未支援開啟檔案".into());

    #[cfg(any(target_os = "windows", target_os = "macos", unix))]
    {
        command
            .arg(target)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .map(|_| ())
            .map_err(|e| format!("無法開啟檔案：{e}"))
    }
}

#[tauri::command]
pub fn reveal_path(path: String) -> Result<(), String> {
    let target = Path::new(&path);
    if !target.is_dir() {
        return Err(format!("目標資料夾不存在：{path}"));
    }

    #[cfg(target_os = "windows")]
    let mut command = std::process::Command::new("explorer.exe");
    #[cfg(target_os = "macos")]
    let mut command = std::process::Command::new("open");
    #[cfg(all(unix, not(target_os = "macos")))]
    let mut command = std::process::Command::new("xdg-open");
    #[cfg(not(any(target_os = "windows", target_os = "macos", unix)))]
    return Err("此平台尚未支援開啟資料夾".into());

    #[cfg(any(target_os = "windows", target_os = "macos", unix))]
    {
        command
            .arg(target)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .map(|_| ())
            .map_err(|e| format!("無法開啟資料夾：{e}"))
    }
}
