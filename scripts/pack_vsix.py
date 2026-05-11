#!/usr/bin/env python3
"""
Build a .vsix without @vscode/vsce (needs Node >= 14).
Run from repo root after `npm run compile`:  python3 scripts/pack_vsix.py
"""
from __future__ import annotations

import json
import mimetypes
import os
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def xml_escape(s: str) -> str:
    return (
        str(s)
        .replace("&", "&amp;")
        .replace("<", "&lt;")
        .replace(">", "&gt;")
        .replace('"', "&quot;")
        .replace("'", "&apos;")
    )


def extension_kind(manifest: dict) -> str:
    if manifest.get("extensionKind"):
        ek = manifest["extensionKind"]
        if isinstance(ek, list):
            return ",".join(ek)
        if ek == "ui":
            return "ui,workspace"
        return str(ek)
    if manifest.get("main"):
        return "workspace,web" if manifest.get("browser") else "workspace"
    if manifest.get("browser"):
        return "web"
    return "ui,workspace,web"


def collect_extension_files() -> list[tuple[str, Path]]:
    """Paths inside the vsix under extension/ …"""
    out: list[tuple[str, Path]] = []
    pkg = ROOT / "package.json"
    out.append(("extension/package.json", pkg))
    out_dir = ROOT / "out"
    if not out_dir.is_dir():
        raise SystemExit("missing out/ — run: npm run compile")
    for p in sorted(out_dir.rglob("*")):
        if p.is_file():
            rel = p.relative_to(ROOT).as_posix()
            out.append((f"extension/{rel}", p))
    return out


def to_vsix_manifest(pkg: dict) -> str:
    cats = ",".join(pkg.get("categories") or [])
    tags = ",".join(pkg.get("keywords") or [])
    ext_deps = ",".join(dict.fromkeys(pkg.get("extensionDependencies") or []))
    ext_pack = ",".join(dict.fromkeys(pkg.get("extensionPack") or []))
    ek = extension_kind(pkg)
    md_nonstandard = pkg.get("markdown", "standard") != "standard"
    repo = ""
    if isinstance(pkg.get("repository"), dict):
        repo = str(pkg["repository"].get("url") or "")
    elif isinstance(pkg.get("repository"), str):
        repo = pkg["repository"]

    props = f"""
\t\t\t\t<Property Id="Microsoft.VisualStudio.Code.Engine" Value="{xml_escape(pkg['engines']['vscode'])}" />
\t\t\t\t<Property Id="Microsoft.VisualStudio.Code.ExtensionDependencies" Value="{xml_escape(ext_deps)}" />
\t\t\t\t<Property Id="Microsoft.VisualStudio.Code.ExtensionPack" Value="{xml_escape(ext_pack)}" />
\t\t\t\t<Property Id="Microsoft.VisualStudio.Code.ExtensionKind" Value="{xml_escape(ek)}" />
\t\t\t\t<Property Id="Microsoft.VisualStudio.Code.LocalizedLanguages" Value="" />
\t\t\t\t<Property Id="Microsoft.VisualStudio.Services.GitHubFlavoredMarkdown" Value="{xml_escape(str(md_nonstandard))}" />
\t\t\t\t<Property Id="Microsoft.VisualStudio.Services.Content.Pricing" Value="{xml_escape(pkg.get('pricing') or 'Free')}" />
"""
    if repo:
        props += f"""
\t\t\t\t<Property Id="Microsoft.VisualStudio.Services.Links.Source" Value="{xml_escape(repo)}" />
\t\t\t\t<Property Id="Microsoft.VisualStudio.Services.Links.Getstarted" Value="{xml_escape(repo)}" />
\t\t\t\t<Property Id="Microsoft.VisualStudio.Services.Links.Repository" Value="{xml_escape(repo)}" />
"""

    return f"""<?xml version="1.0" encoding="utf-8"?>
\t<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011" xmlns:d="http://schemas.microsoft.com/developer/vsx-schema-design/2011">
\t\t<Metadata>
\t\t\t<Identity Language="en-US" Id="{xml_escape(pkg['name'])}" Version="{xml_escape(pkg['version'])}" Publisher="{xml_escape(pkg['publisher'])}" />
\t\t\t<DisplayName>{xml_escape(pkg.get('displayName') or pkg['name'])}</DisplayName>
\t\t\t<Description xml:space="preserve">{xml_escape(pkg.get('description') or '')}</Description>
\t\t\t<Tags>{xml_escape(tags)}</Tags>
\t\t\t<Categories>{xml_escape(cats)}</Categories>
\t\t\t<GalleryFlags>Public</GalleryFlags>
\t\t\t<Properties>{props}
\t\t\t</Properties>
\t\t</Metadata>
\t\t<Installation>
\t\t\t<InstallationTarget Id="Microsoft.VisualStudio.Code" />
\t\t</Installation>
\t\t<Dependencies/>
\t\t<Assets>
\t\t\t<Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true" />
\t\t</Assets>
\t</PackageManifest>
"""


def to_content_types(entries: list[str]) -> str:
    mimes: dict[str, str] = {".json": "application/json", ".vsixmanifest": "text/xml"}
    for name in entries:
        ext = Path(name).suffix.lower()
        if ext and ext not in mimes:
            guess, _ = mimetypes.guess_type("x" + ext)
            mimes[ext] = guess or "application/octet-stream"
    parts = [
        f'<Default Extension="{xml_escape(e)}" ContentType="{xml_escape(ct)}"/>'
        for e, ct in sorted(mimes.items())
    ]
    body = "".join(parts)
    return f'<?xml version="1.0" encoding="utf-8"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">{body}</Types>\n'


def main() -> None:
    with open(ROOT / "package.json", encoding="utf-8") as f:
        pkg = json.load(f)

    files = collect_extension_files()
    names = ["extension.vsixmanifest", "[Content_Types].xml"] + [n for n, _ in files]
    manifest_xml = to_vsix_manifest(pkg)
    ct_xml = to_content_types(names)

    out_name = f"{pkg['name']}-{pkg['version']}.vsix"
    out_path = ROOT / out_name

    with zipfile.ZipFile(out_path, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("extension.vsixmanifest", manifest_xml)
        z.writestr("[Content_Types].xml", ct_xml)
        for arc, fs_path in files:
            z.write(fs_path, arc, compress_type=zipfile.ZIP_DEFLATED)

    print(f"Wrote {out_path} ({os.path.getsize(out_path)} bytes)")


if __name__ == "__main__":
    main()
