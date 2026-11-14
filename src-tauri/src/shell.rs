//! Windows shell integration and the recycle bin.
//!
//! Two rules carried over from the .NET build, both learned the hard way:
//!   * HKCU only, with a `QuickArc.` verb prefix, so removal is one registry tree
//!     and no other application's keys are ever touched.
//!   * Never build a PowerShell string to move a file to the bin.  Archive- and
//!     filename-controlled text in a shell command is an injection surface; this
//!     calls SHFileOperationW directly.

#[cfg(windows)]
mod imp {
    use windows::core::{w, BOOL, PCWSTR};
    use windows::Win32::Foundation::{ERROR_SUCCESS, HWND};
    use windows::Win32::System::Registry::{
        RegOpenKeyExW, HKEY, HKEY_CURRENT_USER, KEY_READ,
    };
    use windows::Win32::UI::Shell::{
        SHFileOperationW, FO_DELETE, FOF_ALLOWUNDO, FOF_NOCONFIRMATION, FOF_SILENT,
        SHFILEOPSTRUCTW,
    };
    use std::process::Command;

    /// Double-null terminated, the shape SHFileOperationW expects for pFrom.
    fn multi(paths: &[String]) -> Vec<u16> {
        let mut buf: Vec<u16> = Vec::new();
        for p in paths {
            buf.extend(p.encode_utf16());
            buf.push(0);
        }
        buf.push(0);
        buf
    }

    /// Move to the recycle bin.  Returns Err when the shell refuses, which the
    /// caller must surface instead of silently deleting.
    pub fn recycle(paths: &[String]) -> Result<(), String> {
        if paths.is_empty() {
            return Ok(());
        }
        let buffer = multi(paths);
        let mut op = SHFILEOPSTRUCTW {
            hwnd: HWND::default(),
            wFunc: FO_DELETE,
            pFrom: PCWSTR(buffer.as_ptr()),
            pTo: PCWSTR::null(),
            fFlags: (FOF_ALLOWUNDO | FOF_NOCONFIRMATION | FOF_SILENT).0 as u16,
            fAnyOperationsAborted: BOOL::default(),
            hNameMappings: std::ptr::null_mut(),
            lpszProgressTitle: PCWSTR::null(),
        };
        let code = unsafe { SHFileOperationW(&mut op) };
        if code != 0 {
            return Err(format!("SHFileOperationW 回傳 {code}"));
        }
        if op.fAnyOperationsAborted.0 != 0 {
            return Err("使用者取消了回收桶操作".into());
        }
        Ok(())
    }

    /// HKCU classes tree for "open with QuickArc".  Written as a preview string
    /// first: the installer never touches the registry until the user opts in.
    fn verbs() -> [(&'static str, &'static str, &'static str, &'static str); 2] {
        [
            ("*", "速壓 QuickArc：智慧解壓", "smart", "extract"),
            ("Directory", "速壓 QuickArc：壓縮", "compress", "compress"),
        ]
    }

    fn reg(args: &[&str]) -> Result<(), String> {
        let output = Command::new("reg.exe")
            .args(args)
            .output()
            .map_err(|e| format!("無法執行 reg.exe：{e}"))?;
        if output.status.success() {
            Ok(())
        } else {
            Err(String::from_utf8_lossy(&output.stderr).trim().to_string())
        }
    }

    pub fn install(exe: &str) -> Result<(), String> {
        for (key, name, verb, action) in verbs() {
            let base = format!("HKCU\\Software\\Classes\\{key}\\shell\\QuickArc.{verb}");
            reg(&["add", &base, "/ve", "/d", name, "/f"])?;
            reg(&["add", &base, "/v", "Icon", "/d", exe, "/f"])?;
            let command = format!("\"{exe}\" --{action} \"%1\"");
            reg(&[
                "add",
                &format!("{base}\\command"),
                "/ve",
                "/d",
                &command,
                "/f",
            ])?;
        }
        Ok(())
    }

    pub fn uninstall() -> Result<(), String> {
        for (key, _, verb, _) in verbs() {
            let base = format!("HKCU\\Software\\Classes\\{key}\\shell\\QuickArc.{verb}");
            let _ = reg(&["delete", &base, "/f"]);
        }
        Ok(())
    }

    pub fn reg_preview(exe: &str) -> String {
        let exe = exe.replace('\\', "\\\\");
        let mut out = String::from("Windows Registry Editor Version 5.00\r\n\r\n");
        for (key, name, verb, action) in verbs() {
            out.push_str(&format!(
                "[HKEY_CURRENT_USER\\Software\\Classes\\{key}\\shell\\QuickArc.{verb}]\r\n\"MUIVerb\"=\"{name}\"\r\n\"Icon\"=\"{exe}\"\r\n\r\n\
                 [HKEY_CURRENT_USER\\Software\\Classes\\{key}\\shell\\QuickArc.{verb}\\command]\r\n@=\"\\\"{exe}\\\" --{action} \\\"%1\\\"\"\r\n\r\n",
                verb = verb,
                action = action,
                name = name,
                key = key,
                exe = exe
            ));
        }
        out
    }

    pub fn installed() -> bool {
        let mut h = HKEY::default();
        let smart = unsafe {
            RegOpenKeyExW(
                HKEY_CURRENT_USER,
                w!("Software\\Classes\\*\\shell\\QuickArc.smart"),
                None,
                KEY_READ,
                &mut h,
            )
        } == ERROR_SUCCESS;
        let mut h2 = HKEY::default();
        let compress = unsafe {
            RegOpenKeyExW(
                HKEY_CURRENT_USER,
                w!("Software\\Classes\\Directory\\shell\\QuickArc.compress"),
                None,
                KEY_READ,
                &mut h2,
            )
        } == ERROR_SUCCESS;
        smart && compress
    }
}

#[cfg(not(windows))]
mod imp {
    #[cfg(target_os = "linux")]
    use std::path::PathBuf;

    pub fn recycle(paths: &[String]) -> Result<(), String> {
        for path in paths {
            trash::delete(path).map_err(|e| format!("{path}：{e}"))?;
        }
        Ok(())
    }

    #[cfg(target_os = "linux")]
    fn integration_paths() -> Result<(PathBuf, PathBuf, PathBuf), String> {
        let home = std::env::var_os("HOME")
            .map(PathBuf::from)
            .ok_or_else(|| "找不到 HOME 環境變數".to_string())?;
        let share = home.join(".local/share");
        Ok((
            share.join("applications/quickarc.desktop"),
            share.join("kio/servicemenus/quickarc-compress.desktop"),
            share.join("nautilus/scripts/QuickArc 壓縮"),
        ))
    }

    #[cfg(target_os = "linux")]
    fn desktop_quote(value: &str) -> String {
        format!("\"{}\"", value.replace('\\', "\\\\").replace('\"', "\\\""))
    }

    pub fn install(exe: &str) -> Result<(), String> {
        #[cfg(target_os = "linux")]
        {
            let (desktop, service, nautilus) = integration_paths()?;
            for path in [&desktop, &service, &nautilus] {
                if let Some(parent) = path.parent() {
                    std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
                }
            }
            let quoted = desktop_quote(exe);
            let app = format!(
                "[Desktop Entry]\nType=Application\nName=QuickArc\nExec={quoted} %F\nMimeType=application/zip;application/x-7z-compressed;application/x-rar-compressed;application/x-tar;application/gzip;application/x-compressed-tar;\nTerminal=false\nNoDisplay=true\n"
            );
            let menu = format!(
                "[Desktop Entry]\nType=Service\nServiceTypes=KonqPopupMenu/Plugin\nMimeType=all/allfiles;inode/directory;\nActions=QuickArcCompress;\n\n[Desktop Action QuickArcCompress]\nName=QuickArc 壓縮\nExec={quoted} --compress %F\n"
            );
            let script = format!(
                "#!/bin/sh\nexec '{}' --compress \"$@\"\n",
                exe.replace('\'', "'\\''")
            );
            std::fs::write(&desktop, app).map_err(|e| e.to_string())?;
            std::fs::write(&service, menu).map_err(|e| e.to_string())?;
            std::fs::write(&nautilus, script).map_err(|e| e.to_string())?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let mode = std::fs::Permissions::from_mode(0o755);
                std::fs::set_permissions(&nautilus, mode).map_err(|e| e.to_string())?;
            }
            return Ok(());
        }
        #[cfg(target_os = "macos")]
        {
            let _ = exe;
            Err("macOS Finder 右鍵整合需要簽章的 Finder Sync 擴充，尚未隨安裝包提供".into())
        }
    }

    pub fn uninstall() -> Result<(), String> {
        #[cfg(target_os = "linux")]
        {
            let (desktop, service, nautilus) = integration_paths()?;
            for path in [desktop, service, nautilus] {
                let _ = std::fs::remove_file(path);
            }
        }
        Ok(())
    }

    pub fn reg_preview(exe: &str) -> String {
        #[cfg(target_os = "linux")]
        {
            let Ok((desktop, service, nautilus)) = integration_paths() else {
                return "找不到 HOME，無法建立桌面整合。".into();
            };
            return format!(
                "Linux 桌面整合會建立：\n{}\n{}\n{}\n\nExec：{} --compress %F",
                desktop.display(),
                service.display(),
                nautilus.display(),
                exe
            );
        }
        #[cfg(target_os = "macos")]
        {
            let _ = exe;
            "macOS Finder 右鍵整合需要 Finder Sync 擴充，目前不支援直接安裝。".into()
        }
    }

    pub fn installed() -> bool {
        #[cfg(target_os = "linux")]
        {
            integration_paths().map(|(desktop, _, _)| desktop.is_file()).unwrap_or(false)
        }
        #[cfg(target_os = "macos")]
        {
            false
        }
    }
}

pub use imp::{install, installed, recycle, reg_preview, uninstall};

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shell_preview_uses_action_flags() {
        let preview = reg_preview(r"C:\\Program Files\\QuickArc\\quickarc.exe");
        assert!(preview.contains("--extract"));
        assert!(preview.contains("--compress"));
        assert!(preview.contains("QuickArc.smart"));
        assert!(preview.contains("QuickArc.compress"));
    }
}
