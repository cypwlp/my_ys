//! Archive editing by safe rewrite.
//!
//! In-place archive mutation differs sharply between ZIP, 7z and tar and is easy
//! to get subtly wrong.  This implementation extracts into a private scratch tree,
//! applies the requested change, builds a complete replacement archive, validates
//! it, and only then swaps it into place while retaining a backup for rollback.

use crate::cancel::Cancel;
use crate::engine::{EngineError, EngineResult};
use crate::formats::Format;
use crate::models::{
    CompressOptions, EditAction, EditRequest, ExtractRequest, Outcome, Overwrite, Progress,
};
use crate::ops::Ops;
use crate::pathguard;
use std::path::{Path, PathBuf};

struct Cleanup(PathBuf);

impl Drop for Cleanup {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn stamp() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or(0)
}

fn editable(format: Format) -> bool {
    matches!(
        format,
        Format::SevenZip | Format::Zip | Format::Tar | Format::TarGz | Format::TarBz2 | Format::TarZst
    )
}

fn copy_tree(source: &Path, target: &Path) -> EngineResult<u64> {
    let metadata = std::fs::symlink_metadata(source).map_err(|e| EngineError::Io(e.to_string()))?;
    if metadata.file_type().is_symlink() {
        return Err(EngineError::Io(format!(
            "不支援加入符號連結：{}",
            source.display()
        )));
    }
    if metadata.is_dir() {
        std::fs::create_dir_all(target).map_err(|e| EngineError::Io(e.to_string()))?;
        let mut entries: Vec<PathBuf> = std::fs::read_dir(source)
            .map_err(|e| EngineError::Io(e.to_string()))?
            .filter_map(|item| item.ok().map(|entry| entry.path()))
            .collect();
        entries.sort();
        let mut bytes = 0u64;
        for child in entries {
            let name = child
                .file_name()
                .ok_or_else(|| EngineError::Io("來源項目沒有檔名".into()))?;
            bytes = bytes.saturating_add(copy_tree(&child, &target.join(name))?);
        }
        Ok(bytes)
    } else if metadata.is_file() {
        if target.exists() {
            return Err(EngineError::Io(format!("目標已存在：{}", target.display())));
        }
        std::fs::copy(source, target)
            .map_err(|e| EngineError::Io(e.to_string()))
    } else {
        Err(EngineError::Io(format!(
            "不支援這個來源類型：{}",
            source.display()
        )))
    }
}

fn valid_member_name(name: &str) -> bool {
    !name.is_empty()
        && name != "."
        && name != ".."
        && !name.contains('/')
        && !name.contains('\\')
        && std::path::Path::new(name).components().count() == 1
}

fn remove_path(path: &Path) -> EngineResult<()> {
    let metadata = match std::fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(EngineError::Io(error.to_string())),
    };
    if metadata.is_dir() {
        std::fs::remove_dir_all(path).map_err(|e| EngineError::Io(e.to_string()))
    } else {
        std::fs::remove_file(path).map_err(|e| EngineError::Io(e.to_string()))
    }
}

fn top_level_sources(root: &Path) -> EngineResult<Vec<String>> {
    let mut entries: Vec<PathBuf> = std::fs::read_dir(root)
        .map_err(|e| EngineError::Io(e.to_string()))?
        .filter_map(|item| item.ok().map(|entry| entry.path()))
        .collect();
    entries.sort();
    if entries.is_empty() {
        return Err(EngineError::Io(
            "不能把壓縮包刪到完全沒有項目；至少保留一個檔案或資料夾".into(),
        ));
    }
    Ok(entries
        .into_iter()
        .map(|path| path.to_string_lossy().into_owned())
        .collect())
}

impl Ops {
    pub fn edit(
        &self,
        request: &EditRequest,
        report: &mut dyn FnMut(Progress),
        cancel: Cancel<'_>,
    ) -> EngineResult<Outcome> {
        let archive = PathBuf::from(&request.archive);
        if !archive.is_file() {
            return Err(EngineError::Io(format!("檔案不存在：{}", archive.display())));
        }
        let format = crate::formats::sniff(&archive);
        if !editable(format) {
            return Err(EngineError::UnsupportedFormat(format!(
                "{} 不支援直接編輯，請先解壓再重新建立壓縮包",
                format
            )));
        }
        if request.password.is_some() && !matches!(format, Format::SevenZip | Format::Zip) {
            return Err(EngineError::UnsupportedFormat(
                "加密 TAR 沒有可保留密碼的寫入引擎".into(),
            ));
        }

        let unique = stamp();
        let scratch = std::env::temp_dir().join(format!(
            "quickarc-edit-{}-{unique}",
            crate::human::simple_hash(&request.archive)
        ));
        let _ = std::fs::remove_dir_all(&scratch);
        std::fs::create_dir_all(&scratch).map_err(|e| EngineError::Io(e.to_string()))?;
        let _scratch_cleanup = Cleanup(scratch.clone());

        let extract = self.extract(
            &ExtractRequest {
                archive: request.archive.clone(),
                dest: scratch.to_string_lossy().into_owned(),
                password: request.password.clone(),
                overwrite: Overwrite::Always,
                repair_names: true,
                test_only: false,
                max_bytes: 0,
                ..Default::default()
            },
            report,
            cancel,
        )?;
        if extract.cancelled {
            return Ok(Outcome {
                cancelled: true,
                engine: "edit".into(),
                ..Default::default()
            });
        }
        if !extract.ok {
            return Err(EngineError::Corrupt(extract.errors.join("；")));
        }
        if !extract.blocked.is_empty() {
            return Err(EngineError::PathTraversal(format!(
                "壓縮包含有 {} 個無法安全解出的路徑，為避免資料遺失已停止編輯",
                extract.blocked.len()
            )));
        }

        let changed = match &request.action {
            EditAction::Add { sources, prefix } => {
                if sources.is_empty() {
                    return Err(EngineError::Io("沒有選擇要加入的檔案".into()));
                }
                let target_dir = if prefix.trim_matches(['/', '\\']).is_empty() {
                    scratch.clone()
                } else {
                    pathguard::safe_join(&scratch, prefix)
                        .map_err(|e| EngineError::PathTraversal(e.to_string()))?
                };
                std::fs::create_dir_all(&target_dir).map_err(|e| EngineError::Io(e.to_string()))?;
                let mut changed = 0usize;
                for source in sources {
                    let source = Path::new(source);
                    let name = source
                        .file_name()
                        .ok_or_else(|| EngineError::Io("來源項目沒有檔名".into()))?;
                    copy_tree(source, &target_dir.join(name))?;
                    changed += 1;
                }
                changed
            }
            EditAction::Delete { members } => {
                if members.is_empty() {
                    return Err(EngineError::Io("沒有選擇要刪除的項目".into()));
                }
                for member in members {
                    let target = pathguard::safe_join(&scratch, member)
                        .map_err(|e| EngineError::PathTraversal(e.to_string()))?;
                    remove_path(&target)?;
                }
                members.len()
            }
            EditAction::Rename { member, new_name } => {
                if !valid_member_name(new_name) {
                    return Err(EngineError::Io(
                        "新名稱不可包含路徑分隔符，也不能是 . 或 ..".into(),
                    ));
                }
                let old = pathguard::safe_join(&scratch, member)
                    .map_err(|e| EngineError::PathTraversal(e.to_string()))?;
                if !old.exists() {
                    return Err(EngineError::Io(format!("找不到項目：{member}")));
                }
                let parent = old
                    .parent()
                    .ok_or_else(|| EngineError::Io("無法解析項目上層".into()))?;
                let new = parent.join(new_name);
                if new.exists() {
                    return Err(EngineError::Io(format!("名稱已存在：{new_name}")));
                }
                std::fs::rename(&old, &new).map_err(|e| EngineError::Io(e.to_string()))?;
                1
            }
        };

        let output_dir = std::env::temp_dir().join(format!("quickarc-edit-out-{unique}"));
        std::fs::create_dir_all(&output_dir).map_err(|e| EngineError::Io(e.to_string()))?;
        let _output_cleanup = Cleanup(output_dir.clone());
        let file_name = archive
            .file_name()
            .ok_or_else(|| EngineError::Io("壓縮包沒有檔名".into()))?;
        let replacement = output_dir.join(file_name);
        let created = self.create(
            &CompressOptions {
                archive: replacement.to_string_lossy().into_owned(),
                sources: top_level_sources(&scratch)?,
                format,
                password: request.password.clone(),
                header_encryption: matches!(format, Format::SevenZip) && request.password.is_some(),
                level: 5,
                threads: 0,
            },
            report,
            cancel,
        )?;
        if created.cancelled {
            return Ok(Outcome {
                cancelled: true,
                engine: "edit".into(),
                ..Default::default()
            });
        }
        if !created.ok {
            return Err(EngineError::Corrupt(created.errors.join("；")));
        }
        self.list(&replacement, request.password.as_deref())?;

        let backup = archive.with_file_name(format!(
            ".{}.quickarc-backup-{unique}",
            file_name.to_string_lossy()
        ));
        std::fs::rename(&archive, &backup).map_err(|e| EngineError::Io(e.to_string()))?;
        if let Err(error) = std::fs::rename(&replacement, &archive) {
            let _ = std::fs::rename(&backup, &archive);
            return Err(EngineError::Io(format!("無法替換原壓縮包：{error}")));
        }
        let _ = std::fs::remove_file(&backup);

        Ok(Outcome {
            ok: true,
            cancelled: false,
            items: changed,
            bytes_out: std::fs::metadata(&archive).map(|m| m.len()).unwrap_or(0),
            errors: Vec::new(),
            blocked: Vec::new(),
            engine: "edit".into(),
        })
    }
}
