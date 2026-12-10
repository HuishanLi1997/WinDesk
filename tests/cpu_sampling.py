"""Verify the installed host's CPU data against Windows counters on the same machine."""
import ctypes
import os
import time
from pathlib import Path

from storage_cleanup import request


def windows_times():
    idle, kernel, user = [ctypes.c_uint64() for _ in range(3)]
    assert ctypes.windll.kernel32.GetSystemTimes(
        ctypes.byref(idle), ctypes.byref(kernel), ctypes.byref(user)
    )
    return idle.value, kernel.value + user.value


def main():
    host = Path(os.environ["LOCALAPPDATA"]) / "WinDesk/NativeHost/WinDeskHost.exe"

    def read(kind, **options):
        done, rows = request(host, os.environ, op="list", kind=kind, **options)
        assert done["type"] == "done", done
        return rows

    def device(**options):
        before = windows_times()
        system = next(r for r in read("device", **options) if r["kind"] == "system")
        after = windows_times()
        if system["cpuSource"] == "systemTimes":
            assert before[0] <= int(system["cpuIdle"]) <= after[0]
            assert before[1] <= int(system["cpuTotal"]) <= after[1]
        return system

    first = device()
    assert 0 <= first["cpu"] <= 100 and first["cpuWindowMs"] >= 900, first
    assert first["logicalProcessors"] >= 1 and abs(time.time() * 1000 - first["cpuAt"]) < 45000
    second = device(sample="counter")
    elapsed = int(second["cpuTotal"]) - int(first["cpuTotal"])
    idle = int(second["cpuIdle"]) - int(first["cpuIdle"])
    assert elapsed > 0 and 0 <= idle <= elapsed
    assert second["cpuClockMs"] > first["cpuClockMs"]
    print("System source:", first["cpuSource"], "time %:", round(100 * (elapsed-idle)/elapsed, 1),
          "provider CPU Utility:", second["cpuUtility"])

    current = next(r for r in read("process") if r["pid"] == os.getpid())
    following = next(r for r in read("process", sample="counter") if r["pid"] == os.getpid())
    assert 0 <= current["cpu"] <= 100 and current["cpuWindowMs"] > 0
    assert current["started"] and current["started"] == following["started"]
    assert int(current["cpuTicks"]) <= int(following["cpuTicks"])
    assert current["cpuClockMs"] < following["cpuClockMs"]


if __name__ == "__main__":
    main()
