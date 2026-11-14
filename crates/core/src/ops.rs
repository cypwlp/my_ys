//! The façade the UI talks to: pick engines, run, and apply the policies that
//! must hold no matter which engine won.

use crate::cancel::Cancel;
use crate::codec_engine::CodecEngine;
use crate::engine::{with_fallback, Engine, EngineError, EngineResult, Op, Registry};
use crate::formats::Format;
use crate::models::{ArchiveInfo, CompressOptions, ExtractRequest, ExtractionPlan, Outcome, Progress};
use crate::sevenzip::{self, SevenZip};
use crate::tar::TarEngine;
use crate::zip_engine::ZipEngine;
use std::path::Path;

pub struct Ops {
    registry: Registry,
}

/// One row of the settings pane's engine table.
#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineReport {
    pub id: String,
    pub kind: String,
    pub formats: Vec<(String, bool)>,
    pub path: Option<String>,
}

fn member_selected(path: &str, wanted: &[String]) -> bool {
    if wanted.is_empty() {
        return true;
    }
    wanted.iter().any(|w| {
        let w = w.trim_end_matches('/');
        path == w
            || path
                .strip_prefix(w)
                .map(|rest| rest.starts_with('/'))
                .unwrap_or(false)
    })
}

impl Ops {
    /// Build the fleet from what is actually installed.  A missing 7-Zip is not an
    /// error: the managed engines still cover tar/zip, and the UI shows the gap.
    pub fn discover() -> Self {
        Self::discover_from(None)
    }

    /// Prefer an app-bundled 7-Zip when one was unpacked with the installer, then
    /// fall back to the system installation.  This is what makes 7z/RAR available
    /// without asking users to install another application first.
    pub fn discover_from(bundled: Option<std::path::PathBuf>) -> Self {
        let mut engines: Vec<Box<dyn Engine>> = vec![Box::new(TarEngine), Box::new(ZipEngine), Box::new(CodecEngine)];
        for exe in bundled.into_iter().chain(sevenzip::find_exe()) {
            if let Ok(engine) = SevenZip::probe(exe) {
                engines.push(Box::new(engine));
                break;
            }
        }
        Self { registry: Registry::new(engines) }
    }

    pub fn with_registry(registry: Registry) -> Self {
        Self { registry }
    }

    pub fn engine_ids(&self) -> Vec<&'static str> {
        self.registry.ids()
    }

    pub fn fleet_report(&self) -> Vec<EngineReport> {
        self.registry
            .engines()
            .iter()
            .map(|e| EngineReport {
                id: e.id().to_string(),
                kind: format!("{:?}", e.kind()),
                formats: e.matrix().into_iter().map(|(f, w)| (f.to_string(), w)).collect(),
                path: e.location(),
            })
            .collect()
    }

    pub fn candidates(&self, format: Format, op: Op) -> Vec<&dyn Engine> {
        self.registry.candidates(format, op)
    }

    pub fn list(&self, archive: &Path, password: Option<&str>) -> EngineResult<ArchiveInfo> {
        let format = crate::formats::sniff(archive);
        let candidates = self.candidates(format, Op::Read);
        with_fallback(&candidates, |engine| engine.list(archive, password)).map(|mut info| {
            info.format = format;
            info
        })
    }

    /// Inspect the archive before a job starts.  The hard limits are enforced again
    /// here, not only in the UI, so a stale or crafted frontend request cannot skip
    /// the quota or fill the destination volume.
    pub fn plan_extract(&self, req: &ExtractRequest) -> EngineResult<ExtractionPlan> {
        let info = self.list(Path::new(&req.archive), req.password.as_deref())?;
        let mut selected_items = 0usize;
        let mut total_size = 0u64;
        let mut total_packed = 0u64;
        for entry in info.entries.iter().filter(|entry| member_selected(&entry.path, &req.members)) {
            if entry.is_dir {
                continue;
            }
            selected_items += 1;
            total_size = total_size.saturating_add(entry.size);
            total_packed = total_packed.saturating_add(entry.packed.unwrap_or(0));
        }
        let ratio = (total_size > 0 && total_packed > 0).then_some(total_size as f64 / total_packed as f64);
        let dest = Path::new(&req.dest);
        let mut probe = dest;
        while !probe.exists() {
            let Some(parent) = probe.parent() else { break };
            probe = parent;
        }
        let available_bytes = fs2::available_space(probe).unwrap_or(0);
        let reserve = 64 * 1024 * 1024;
        let required = total_size.saturating_add(reserve);
        let disk_shortfall = if available_bytes > 0 {
            required.saturating_sub(available_bytes)
        } else {
            0
        };
        let limit_exceeded = req.max_bytes > 0 && total_size > req.max_bytes;
        let mut warnings = Vec::new();
        if limit_exceeded {
            warnings.push(format!(
                "選取內容解壓後為 {}，超過本次上限 {}",
                crate::human::size(total_size),
                crate::human::size(req.max_bytes)
            ));
        }
        if disk_shortfall > 0 {
            warnings.push(format!(
                "可用空間不足，仍需要約 {}",
                crate::human::size(disk_shortfall)
            ));
        }
        if let Some(ratio) = ratio {
            if ratio >= 100.0 && total_size >= 1024 * 1024 {
                warnings.push(format!("壓縮比異常（約 {:.0}:1），請確認來源可信", ratio));
            }
        }
        if total_size >= 4 * 1024 * 1024 * 1024 {
            warnings.push(format!("本次預計寫入 {}", crate::human::size(total_size)));
        }
        Ok(ExtractionPlan {
            selected_items,
            total_size,
            total_packed,
            ratio,
            available_bytes,
            max_bytes: req.max_bytes,
            limit_exceeded,
            disk_shortfall,
            warnings,
        })
    }

    pub fn extract(
        &self,
        req: &ExtractRequest,
        report: &mut dyn FnMut(Progress),
        cancel: Cancel,
    ) -> EngineResult<Outcome> {
        if !req.test_only {
            let plan = self.plan_extract(req)?;
            if plan.limit_exceeded {
                return Err(EngineError::Quota(format!(
                    "選取內容將寫入 {}，上限為 {}",
                    crate::human::size(plan.total_size),
                    crate::human::size(req.max_bytes)
                )));
            }
            if plan.disk_shortfall > 0 {
                return Err(EngineError::DiskFull);
            }
        }
        let format = crate::formats::sniff(Path::new(&req.archive));
        let candidates = self.candidates(format, Op::Read);
        let mut outcome = with_fallback(&candidates, |engine| engine.extract_cancellable(req, report, cancel))?;
        // "0 items extracted" with an explicit member list is a misspelled filter,
        // not a success.  Silence here once cost a whole debugging session.
        if outcome.ok && !req.members.is_empty() && outcome.items == 0 {
            outcome.fail(format!(
                "壓縮包內找不到這些條目（指定 {} 項）",
                req.members.len()
            ));
        }
        Ok(outcome)
    }

    pub fn create(
        &self,
        opts: &CompressOptions,
        report: &mut dyn FnMut(Progress),
        cancel: Cancel,
    ) -> EngineResult<Outcome> {
        let candidates = self.candidates(opts.format, Op::Write);
        if candidates.is_empty() {
            // Measured, not assumed: 7zr 26.00 rejects `-ttxz` outright, and given a
            // `*.tar.xz` target without `-t` it writes a *plain xz* of the files --
            // no tar header at all.  Silently handing the user a mis-named archive is
            // worse than refusing, so say what to use instead.
            if opts.format == Format::TarXz {
                return Err(EngineError::UnsupportedFormat(
                    "tar.xz 沒有一步完成的寫入引擎（7z 的 -ttxz 被拒，改檔名它只會寫成純 xz）；請用 tar.zst、tar.gz 或 7z".into(),
                ));
            }
            return Err(EngineError::UnsupportedFormat(opts.format.to_string()));
        }
        with_fallback(&candidates, |engine| engine.create_cancellable(opts, report, cancel))
    }
}
