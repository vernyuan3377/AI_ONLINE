"""Build a Windows Agent archive from an explicit allowlist, never a deployed directory."""
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile

ROOT = Path(__file__).resolve().parents[1]
FILES = (
    "LICENSE",
    "AIOnlineControl.exe",
    "AIOnlineControl.exe.config",
    "agent/index.mjs",
    "agent/agy-bridge.mjs",
    "agent/codex-activity.mjs",
    "agent/codex-bridge.mjs",
    "agent/delivery.mjs",
    "agent/desktop-rollout.mjs",
    "agent/desktop-sessions.mjs",
    "agent/remote-setup.mjs",
    "agent/tool-result.mjs",
)


def build():
    output = ROOT / "dist" / "AI-Online-Agent-Windows.zip"
    output.parent.mkdir(exist_ok=True)
    contents = {name: name for name in FILES}
    contents["README.md"] = "docs/AGENT_SETUP.md"
    staging = output.with_suffix(".zip.part")
    with ZipFile(staging, "w", compression=ZIP_DEFLATED) as archive:
        for name, relative in contents.items():
            source = ROOT / relative
            if source.resolve(strict=True) != source:
                raise ValueError(f"Refusing to distribute a redirected file: {relative}")
            archive.write(source, name)
    with ZipFile(staging) as archive:
        if archive.namelist() != list(contents) or archive.testzip() is not None:
            raise ValueError("Invalid Agent archive")
    staging.replace(output)
    return output


if __name__ == "__main__":
    print(build())
