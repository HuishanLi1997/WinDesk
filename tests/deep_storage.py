"""Exercise the installed host against an isolated, drive-letter-mounted fixture on Windows."""

import ctypes
import os
import string
import subprocess
import tempfile
from pathlib import Path

from storage_cleanup import request


def inspect_volume(host, drive, root):
    total_bytes = 0
    counts = 0
    fixtures = {
        r"Media\Library\movie.mp4": b"video",
        r"Media\old.zip": b"archive",
        r"Users\Example\AppData\Local\Temp\old.tmp": b"tmp",
        r"ProgramData\Example\logs\current.log": b"log",
        r"ProgramData\VMware\VDM\dumps\previous.dmp": b"dump",
        r"Users\Example\AppData\Local\SmartInstall\Feelaware\package.bin": b"package",
        r"Projects\Tmp\draft.tmp": b"draft",
    }
    for i in range(105):
        fixtures[f"Pages\\sample-{i:03}.dat"] = bytes([i])
    # A normal path that exceeds MAX_PATH on the mounted drive.
    long_dir = "\\".join(["projects", *["long-directory-name-" + str(k) * 15 for k in range(9)]])
    fixtures[long_dir + "\\长文件名.txt"] = b"long"
    for name, payload in fixtures.items():
        file = Path("\\\\?\\" + str(root / name))
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_bytes(payload)
        total_bytes += len(payload)
        counts += 1

    outside = root.parent / "outside"
    outside.mkdir()
    (outside / "excluded.bin").write_bytes(b"must not appear")
    junction = root / "Media" / "link"
    subprocess.run(["cmd.exe", "/d", "/c", "mklink", "/J", str(junction), str(outside)], check=True)

    progress = []
    done, rows = request(host, os.environ, progress=progress, op="deepScan", kind="device", id=drive)
    assert done["type"] == "done" and done.get("supportsDeepScan"), done
    folders = {row["path"]: row for row in rows if row["kind"] == "deepFolder"}
    summary = folders[""]
    assert progress and summary["bytes"] == total_bytes and summary["files"] == counts, summary
    assert summary["skipped"] >= 1 and "Media\\link" not in folders, summary
    assert folders[long_dir]["bytes"] == 4
    assert folders["Media"]["bytes"] == len(b"videoarchive")
    for path, expected in {
        r"ProgramData\Example\logs": "diagnostic",
        r"ProgramData\VMware\VDM\dumps": "diagnostic",
        r"Users\Example\AppData\Local\SmartInstall\Feelaware": "appData",
        r"Users\Example\AppData\Local\Temp": "temp",
        r"Projects\Tmp": "tempReview",
    }.items():
        assert folders[path]["category"] == expected, folders[path]

    def page(path, **fields):
        terminal, rows = request(host, os.environ, op="deepFiles", kind="device", id=drive, path=path, **fields)
        assert terminal["type"] == "done", terminal
        return [r for r in rows if r["kind"] == "deepFile"], next(r for r in rows if r["kind"] == "deepPage")

    first, info = page("Pages")
    assert len(first) == 100 and info["more"], info
    second, info = page("Pages", after=first[-1]["name"])
    assert not info["more"] and len(second) == 5, info
    assert [r["name"] for r in first + second] == [f"sample-{i:03}.dat" for i in range(105)]
    deep, _ = page(long_dir)
    assert deep[0]["name"] == "长文件名.txt" and deep[0]["modified"]
    for invalid in ("Media\\link", "..", str(outside)):
        rejected, _ = request(host, os.environ, op="deepFiles", kind="device", id=drive, path=invalid)
        assert rejected["type"] == "error", (invalid, rejected)
    assert (outside / "excluded.bin").read_bytes() == b"must not appear"


def main():
    host = Path(os.environ["LOCALAPPDATA"]) / "WinDesk/NativeHost/WinDeskHost.exe"
    with tempfile.TemporaryDirectory() as temp:
        root = Path(temp) / "fixture"
        root.mkdir()
        used = ctypes.windll.kernel32.GetLogicalDrives()
        drive = next(c + ":" for c in reversed(string.ascii_uppercase[3:]) if not used & (1 << (ord(c)-65)))
        subprocess.run(["subst", drive, str(root)], check=True)
        try:
            inspect_volume(host, drive, root)
        finally:
            subprocess.run(["subst", drive, "/D"], check=True)


if __name__ == "__main__":
    main()
