# Searches the memory of every process on this machine for the stand-in token.
import os, sys
token = "standin" + "token0123456789"
needles = [token.encode(), token.encode("utf-16-le")]
found, read = [], 0
for pid in filter(str.isdigit, os.listdir("/proc")):
    if int(pid) == os.getpid(): continue
    try:
        name = open(f"/proc/{pid}/comm").read().strip()
        maps = open(f"/proc/{pid}/maps").read().splitlines()
        mem = open(f"/proc/{pid}/mem", "rb", 0)
    except OSError: continue
    read += 1; hit = False
    for line in maps:
        span, mode = line.split()[:2]
        if "r" not in mode or "[v" in line: continue
        a, b = (int(x, 16) for x in span.split("-"))
        tail = b""
        while a < b and not hit:
            size = min(b - a, 1 << 24)
            try: mem.seek(a); data = mem.read(size)
            except (OSError, ValueError, OverflowError): break
            if not data: break
            block = tail + data
            hit = any(n in block for n in needles); tail = block[-128:]; a += len(data)
        if hit: break
    if hit: found.append(name)
print(f"PROOF {sys.argv[1]}: {read} processes searched in memory, token in: {', '.join(sorted(found)) or 'none'}")
