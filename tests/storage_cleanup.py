"""Exercise the installed Windows host through its browser message protocol."""

import json
import os
import struct
import subprocess
import tempfile
import time
from pathlib import Path


def request(host, env, *, progress=None, **fields):
    origin = "chrome-extension://fdmiodpeccglicekolpejijjoajnfhmc/"
    body = json.dumps({"version": "1", **fields}).encode()
    result = subprocess.run(
        [str(host), origin], env=env, input=struct.pack("<I", len(body)) + body,
        capture_output=True, timeout=45,
    )
    data = result.stdout
    rows = []
    while data:
        length, = struct.unpack("<I", data[:4])
        frame = json.loads(data[4:4 + length])
        data = data[4 + length:]
        if frame["type"] == "progress":
            if progress is not None:
                progress.append(frame)
        elif frame["type"] == "rows":
            rows.extend(frame["rows"])
        else:
            assert not data
            return frame, rows
    raise AssertionError(f"Host exited without a terminal frame ({result.returncode})")


def main():
    host = Path(os.environ["LOCALAPPDATA"]) / "WinDesk/NativeHost/WinDeskHost.exe"
    with tempfile.TemporaryDirectory() as folder:
        base = Path(folder)
        temp = base / "temp"
        temp.mkdir()
        stale = temp / "旧安装日志.txt"
        stale.write_bytes(b"old log")
        recent = temp / "current.log"
        recent.write_bytes(b"in use")
        old_time = time.time() - 8 * 86400
        os.utime(stale, (old_time, old_time))
        # This junction points outside the requested folder. Its contents must be skipped.
        outside = base / "elsewhere"
        outside.mkdir()
        other = outside / "other.log"
        other.write_bytes(b"outside")
        os.utime(other, (old_time, old_time))
        junction = temp / "linked"
        subprocess.run(["cmd.exe", "/d", "/c", "mklink", "/J", str(junction), str(outside)], check=True)

        env = dict(os.environ, TMP=str(temp), TEMP=str(temp))
        done, rows = request(host, env, op="cleanupAdvice", kind="device", id=temp.drive)
        assert done.get("supportsCleanup") is True and done["type"] == "done", done
        categories = {row["category"]: row for row in rows}
        measured = categories["temp"]
        assert measured["partial"] and measured["count"] == 1, measured
        assert measured["bytes"] == len(b"old log") and measured["examples"] == [
            {"name": stale.name, "bytes": len(b"old log")}
        ], measured
        recycle = categories["recycle"]
        assert Path(recycle["path"]).drive.lower() == temp.drive.lower(), recycle
        assert (isinstance(recycle["bytes"], int) and isinstance(recycle["count"], int)) or (
            recycle["partial"] and recycle["bytes"] is None and recycle["count"] is None
        ), recycle
        assert stale.read_bytes() == b"old log" and recent.read_bytes() == b"in use"
        assert other.read_bytes() == b"outside"

        rejected, rows = request(host, env, op="cleanupAdvice", kind="device", id=str(temp))
        assert rejected["type"] == "error" and not rows, rejected


if __name__ == "__main__":
    main()
