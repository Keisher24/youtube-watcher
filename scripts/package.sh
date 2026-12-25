#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p dist
rm -rf "$PWD/.runtime/mac-package"
mkdir -p .runtime/mac-package
/usr/bin/ditto "build/YT Watcher.app" ".runtime/mac-package/YT Watcher.app"
cp scripts/setup-mac.command .runtime/mac-package/Setup-YT-Watcher.command
cp INSTALL.md .runtime/mac-package/INSTALL.md
/usr/bin/ditto -c -k --sequesterRsrc .runtime/mac-package dist/YTWatcher-macOS.zip
# Sparkle installs only the app; owner helpers and signing material are never update payloads.
/usr/bin/ditto -c -k --sequesterRsrc --keepParent "build/YT Watcher.app" dist/YTWatcher-update-arm64.zip
python3 - <<'PY'
from pathlib import Path
import zipfile
root=Path.cwd()
with zipfile.ZipFile(root/'dist/YTWatcher-source.zip','w',zipfile.ZIP_DEFLATED) as archive:
    for name in ['README.md','INSTALL.md','RELEASING.md','RELEASE_NOTES.md','updates','CONTRIBUTING.md','SECURITY.md','package.json','.gitignore','.github','benchmarks','demo','docs','src','web','native','scripts','tests','vendor']:
        p=root/name
        paths=[p] if p.is_file() else sorted(p.rglob('*'))
        for item in paths:
            if item.is_file() and '__pycache__' not in item.parts:
                archive.write(item,Path('YTWatcher')/item.relative_to(root))
PY
