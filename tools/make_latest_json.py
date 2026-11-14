#!/usr/bin/env python3
"""Build the Tauri v2 latest.json manifest from signed release artifacts."""

from __future__ import annotations

import argparse
import json
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import quote


def classify(path: Path) -> tuple[list[str], int]:
    name = path.name.lower()
    if name.endswith(".exe"):
        return ["windows-x86_64"], 0
    if name.endswith(".app.tar.gz"):
        return ["darwin-x86_64", "darwin-aarch64"], 1
    if name.endswith(".appimage"):
        return ["linux-x86_64"], 0
    return [], 99


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--assets", required=True)
    parser.add_argument("--tag", required=True)
    parser.add_argument("--repo", required=True)
    parser.add_argument("--notes", required=True)
    parser.add_argument("--version", default="")
    parser.add_argument("--out", default="")
    args = parser.parse_args()

    assets = Path(args.assets).resolve()
    if not assets.is_dir():
        raise SystemExit(f"assets directory not found: {assets}")

    candidates: list[tuple[int, Path, Path, list[str]]] = []
    for signature in assets.rglob("*.sig"):
        artifact = Path(str(signature)[:-4])
        if not artifact.is_file():
            continue
        platforms, priority = classify(artifact)
        if not platforms:
            continue
        if "windows" in platforms[0] and "setup" in artifact.name.lower():
            priority -= 1
        if "darwin" in platforms[0] and "universal" in artifact.name.lower():
            priority -= 1
        candidates.append((priority, artifact, signature, platforms))

    if not candidates:
        raise SystemExit("no signed updater artifacts found")

    chosen: dict[str, tuple[Path, Path]] = {}
    for _, artifact, signature, platforms in sorted(candidates, key=lambda item: (item[0], item[1].name)):
        for platform in platforms:
            chosen.setdefault(platform, (artifact, signature))

    required = {"windows-x86_64", "darwin-x86_64", "darwin-aarch64", "linux-x86_64"}
    missing = required.difference(chosen)
    if missing:
        raise SystemExit(f"missing updater platforms: {', '.join(sorted(missing))}")

    version = args.version or args.tag.removeprefix("v")
    notes = Path(args.notes).read_text(encoding="utf-8").strip()
    tag = quote(args.tag, safe="")
    manifest: dict[str, object] = {
        "version": version,
        "notes": notes,
        "pub_date": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
        "platforms": {},
    }
    platforms = {}
    for platform, (artifact, signature) in chosen.items():
        url = (
            f"https://github.com/{args.repo}/releases/download/"
            f"{tag}/{quote(artifact.name)}"
        )
        platforms[platform] = {
            "signature": signature.read_text(encoding="utf-8").strip(),
            "url": url,
        }
    manifest["platforms"] = platforms

    out = Path(args.out) if args.out else assets / "latest.json"
    out.write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(out)


if __name__ == "__main__":
    main()
