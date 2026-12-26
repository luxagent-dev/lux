"""Keep CI store cleanup relative to directory handles, not writable paths."""

import json
import os
import shutil
import stat
import sys
import time
from contextlib import contextmanager, suppress
from datetime import datetime


@contextmanager
def directory(name, parent=None):
    fd = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
    try:
        yield fd
    finally:
        os.close(fd)


def delete(parent, name):
    # Unlink a file or a link itself. For directories, only use the fd-based
    # rmtree implementation, which checks identity during recursive traversal.
    with suppress(FileNotFoundError):
        try:
            os.unlink(name, dir_fd=parent)
        except (IsADirectoryError, PermissionError):
            if stat.S_ISDIR(os.stat(name, dir_fd=parent, follow_symlinks=False).st_mode):
                shutil.rmtree(name, dir_fd=parent)
            else:
                raise


def discard_old(parent, name, now):
    with suppress(OSError):
        info = os.stat(name, dir_fd=parent, follow_symlinks=False)
        if now - info.st_mtime > 6 * 3600:
            delete(parent, name)


def read_meta(artifact):
    # Do not follow metadata symlinks or block opening a FIFO.
    fd = os.open(
        ".lux-store.json", os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK,
        dir_fd=artifact,
    )
    with os.fdopen(fd, encoding="utf-8") as stream:
        if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
            return None
        return json.load(stream)


def prune(root, base, keep, max_bytes):
    now = time.time()
    with suppress(OSError), directory("tmp", root) as tmp:
        for name in os.listdir(tmp):
            discard_old(tmp, name, now)

    live = []
    with suppress(OSError), directory("runs", root) as runs:
        for run in os.listdir(runs):
            with suppress(OSError), directory(run, runs) as run_fd:
                for name in os.listdir(run_fd):
                    try:
                        with directory(name, run_fd) as artifact:
                            meta = read_meta(artifact)
                        expires = datetime.fromisoformat(meta["expiresAt"]).timestamp()
                        created = meta["createdAt"]
                        size = meta["size"]
                        if not isinstance(created, str) or not isinstance(size, (int, float)):
                            raise ValueError("Invalid artifact metadata")
                    except (OSError, ValueError, TypeError, KeyError, OverflowError):
                        discard_old(run_fd, name, now)
                        continue
                    if expires <= now:
                        with suppress(OSError):
                            delete(run_fd, name)
                    else:
                        live.append((created, run, name, size))
                # If a writer populated the directory, rmdir leaves it alone.
                with suppress(OSError):
                    os.rmdir(run, dir_fd=runs)

        total = sum(entry[3] for entry in live)
        for _, run, name, size in sorted(live, key=lambda entry: entry[0]):
            if total <= max_bytes:
                break
            if os.path.join(base, "runs", run, name) == keep:
                continue
            with suppress(OSError), directory(run, runs) as run_fd:
                delete(run_fd, name)
                total -= size


def main(base, command, *args):
    if sys.version_info < (3, 11) or not shutil.rmtree.avoids_symlink_attacks:
        raise RuntimeError("CI store cleanup requires Python 3.11+ with fd-based shutil.rmtree")
    with directory(base) as root:
        if command == "prune":
            keep, limit = args
            prune(root, base, keep, float(limit))
        elif command == "remove":
            run, name = args
            with suppress(FileNotFoundError), directory("runs", root) as runs:
                with directory(run, runs) as run_fd:
                    delete(run_fd, name)
        elif command == "discard":
            with suppress(FileNotFoundError), directory("tmp", root) as tmp:
                delete(tmp, args[0])
        elif command == "publish":
            run, name, staging, mode = args
            with directory("tmp", root) as tmp, directory("runs", root) as runs:
                with directory(run, runs) as run_fd:
                    trash = staging + "-old"
                    if mode == "replace":
                        os.rename(name, trash, src_dir_fd=run_fd, dst_dir_fd=tmp)
                    os.rename(staging, name, src_dir_fd=tmp, dst_dir_fd=run_fd)
                    if mode == "replace":
                        delete(tmp, trash)
        else:
            raise ValueError("Unknown CI store cleanup command")


if __name__ == "__main__":
    try:
        main(*sys.argv[1:])
    except (OSError, RuntimeError, ValueError) as error:
        sys.exit(f"CI store cleanup: {error}")
