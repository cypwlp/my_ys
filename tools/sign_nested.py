#!/usr/bin/env python3
"""Code-sign bundled macOS executables before Tauri seals the app bundle."""

from __future__ import annotations

import os
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
BIN_DIR = ROOT / "src-tauri" / "binaries" / "7zip"


def main() -> None:
    if sys.platform != "darwin":
        return
    identity = os.environ.get("APPLE_SIGNING_IDENTITY", "").strip()
    if not identity:
        print("[sign] APPLE_SIGNING_IDENTITY is not set; skipping nested 7-Zip signing")
        return
    binaries = [BIN_DIR / "macos" / "7zz", BIN_DIR / "macos-x64" / "7zz"]
    for binary in binaries:
        if not binary.is_file():
            raise SystemExit(f"missing macOS 7-Zip binary: {binary}")
        subprocess.run(
            [
                "codesign",
                "--force",
                "--options",
                "runtime",
                "--timestamp",
                "--sign",
                identity,
                str(binary),
            ],
            check=True,
        )
        print(f"[sign] signed {binary}")


if __name__ == "__main__":
    main()
