#!/usr/bin/env python3
"""Fetch and stage the official 7-Zip runtime used by QuickArc.

The release app must work without a system-wide 7-Zip install.  We download the
official binaries at build time, verify a pinned SHA-256, and stage only the files
the app redistributes.  Keeping the binaries out of git makes the repository
smaller while the pinned hashes keep the build reproducible.
"""

from __future__ import annotations

import argparse
import hashlib
import os
import shutil
import subprocess
import sys
import tarfile
import tempfile
import urllib.request
from pathlib import Path

VERSION = "26.06"
ROOT = Path(__file__).resolve().parents[1]
DEST = ROOT / "src-tauri" / "binaries" / "7zip"

ASSETS = {
    "windows": {
        "url": "https://github.com/ip7z/7zip/releases/download/26.06/7z2606-x64.exe",
        "sha256": "9b697f65ecc2d9b0152f5ee96d72dde522a7827690349d9307935dacf40f42ec",
        "archive": "7z2606-x64.exe",
    },
    "macos": {
        "url": "https://github.com/ip7z/7zip/releases/download/26.06/7z2606-mac.tar.xz",
        "sha256": "b6f17920b4240940461dac8ef4009891881ac44d2a5ead625ede2ec8472185dd",
        "archive": "7z2606-mac.tar.xz",
    },
    "macos-x64": {
        "url": "https://github.com/ip7z/7zip/releases/download/26.06/7z2606-mac-x64.tar.xz",
        "sha256": "3af68b124052da7fc2a246c96b0bea6a68bfee389baa788f4cead1a133445586",
        "archive": "7z2606-mac-x64.tar.xz",
    },
    "linux": {
        "url": "https://github.com/ip7z/7zip/releases/download/26.06/7z2606-linux-x64.tar.xz",
        "sha256": "2b539cf067b2ad48e1baa5093dbaa8818b73542d1222a0ffde9dc5f2922ea62e",
        "archive": "7z2606-linux-x64.tar.xz",
    },
}


def log(message: str) -> None:
    print(f"[7zip] {message}", flush=True)


def platform_key(value: str) -> list[str]:
    if value == "auto":
        if sys.platform.startswith("win"):
            return ["windows"]
        if sys.platform == "darwin":
            return ["macos", "macos-x64"]
        return ["linux"]
    if value == "all":
        return ["windows", "macos", "macos-x64", "linux"]
    return [value]


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def fetch(spec: dict[str, str], target_dir: Path) -> Path:
    target_dir.mkdir(parents=True, exist_ok=True)
    archive = target_dir / spec["archive"]
    if not archive.exists() or sha256(archive) != spec["sha256"]:
        log(f"downloading {spec['url']}")
        request = urllib.request.Request(spec["url"], headers={"User-Agent": "QuickArc-build"})
        with urllib.request.urlopen(request, timeout=120) as response, archive.open("wb") as out:
            shutil.copyfileobj(response, out)
    actual = sha256(archive)
    if actual != spec["sha256"]:
        raise SystemExit(f"SHA-256 mismatch for {archive.name}: {actual}")
    return archive


def write_member(tar: tarfile.TarFile, member_name: str, destination: Path) -> None:
    member = tar.getmember(member_name)
    if not member.isfile():
        raise SystemExit(f"{member_name} is not a regular file")
    source = tar.extractfile(member)
    if source is None:
        raise SystemExit(f"cannot read {member_name}")
    destination.parent.mkdir(parents=True, exist_ok=True)
    with source, destination.open("wb") as out:
        shutil.copyfileobj(source, out)


def find_seven_zip() -> str | None:
    candidates = ["7z.exe", "7zr.exe"] if os.name == "nt" else ["7z", "7zz", "7zr"]
    for name in candidates:
        found = shutil.which(name)
        if found:
            return found
    if os.name == "nt":
        home = Path.home()
        for path in [
            Path(os.environ.get("ProgramFiles", r"C:\Program Files")) / "7-Zip" / "7z.exe",
            Path(os.environ.get("ProgramFiles(x86)", r"C:\Program Files (x86)")) / "7-Zip" / "7z.exe",
            home / ".qoder" / "bin" / "7z.exe",
            home / ".qoder" / "bin" / "7zr.exe",
        ]:
            if path.is_file():
                return str(path)
    return None


def install_windows(archive: Path) -> None:
    out = DEST / "windows"
    out.mkdir(parents=True, exist_ok=True)
    seven_zip = find_seven_zip()
    if seven_zip:
        command = [
            seven_zip,
            "x",
            str(archive),
            f"-o{out}",
            "-y",
            "7z.exe",
            "7z.dll",
            "License.txt",
            "readme.txt",
        ]
        subprocess.run(command, check=True)
        return

    # Fall back to the official self-extracting installer.  /D must be the final
    # argument, and the installer extracts a complete distribution into that folder.
    temp = Path(tempfile.mkdtemp(prefix="quickarc-7zip-"))
    try:
        subprocess.run([str(archive), "/S", f"/D={temp}"], check=True)
        for name in ("7z.exe", "7z.dll", "License.txt", "readme.txt"):
            shutil.copy2(temp / name, out / name)
    finally:
        shutil.rmtree(temp, ignore_errors=True)


def install_unix(platform: str, archive: Path) -> None:
    binary = "7zz" if platform.startswith("macos") else "7zzs"
    out = DEST / platform
    out.mkdir(parents=True, exist_ok=True)
    with tarfile.open(archive, mode="r:xz") as tar:
        write_member(tar, binary, out / binary)
        write_member(tar, "License.txt", out / "License.txt")
        write_member(tar, "readme.txt", out / "readme.txt")
    (out / binary).chmod(0o755)


def install(platform: str, force: bool) -> None:
    spec = ASSETS[platform]
    out = DEST / platform
    expected = [out / "7z.exe", out / "7z.dll"] if platform == "windows" else [out / ("7zz" if platform.startswith("macos") else "7zzs")]
    marker = DEST / "VERSION"
    if (
        not force
        and marker.is_file()
        and marker.read_text(encoding="utf-8").strip() == VERSION
        and all(path.is_file() for path in expected)
    ):
        shutil.copy2(out / "License.txt", DEST / "LICENSE.txt")
        shutil.copy2(out / "readme.txt", DEST / "readme.txt")
        log(f"{platform} {VERSION} already staged")
        return

    with tempfile.TemporaryDirectory(prefix=f"quickarc-7zip-{platform}-") as temp:
        archive = fetch(spec, Path(temp))
        if platform == "windows":
            install_windows(archive)
        else:
            install_unix(platform, archive)
    shutil.copy2(out / "License.txt", DEST / "LICENSE.txt")
    shutil.copy2(out / "readme.txt", DEST / "readme.txt")
    marker.write_text(VERSION + "\n", encoding="utf-8")
    log(f"staged {platform} {VERSION} at {out}")


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--platform", choices=["auto", "all", "windows", "macos", "macos-x64", "linux"], default="auto")
    parser.add_argument("--force", action="store_true")
    args = parser.parse_args()
    DEST.mkdir(parents=True, exist_ok=True)
    for platform in platform_key(args.platform):
        install(platform, args.force)


if __name__ == "__main__":
    main()
