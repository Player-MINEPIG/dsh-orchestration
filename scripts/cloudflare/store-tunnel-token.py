#!/usr/bin/python3
"""Store a Tunnel token locally without passing it through shell arguments."""
import getpass
import os
from pathlib import Path
import re
import sys
import tempfile
import warnings

def main():
    if os.geteuid() != 0 or not sys.stdin.isatty() or not sys.stderr.isatty():
        raise RuntimeError("Run this command with sudo in an interactive SSH terminal.")
    directory = Path("/etc/cloudflared-dsh")
    target = directory / "tunnel-token"
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    if directory.is_symlink() or directory.stat().st_uid != 0:
        raise RuntimeError("Unsafe token directory.")
    os.chmod(directory, 0o700)
    if target.exists() or target.is_symlink():
        raise RuntimeError("A token is already stored. Refusing to replace it.")
    warnings.simplefilter("error", getpass.GetPassWarning)
    entered = getpass.getpass("Paste the dsh-aws token or official install command (hidden), then Enter: ").strip()
    matched = re.fullmatch(r"(?:sudo cloudflared service install )?([A-Za-z0-9_+/=-]+)", entered)
    value = matched.group(1) if matched else ""
    entered = None
    if not 40 <= len(value) <= 8192 or not re.fullmatch(r"[A-Za-z0-9_+/=-]+", value):
        raise RuntimeError("Input is not a single Tunnel token. Nothing was saved.")
    descriptor, temporary = tempfile.mkstemp(prefix=".token-", dir=directory)
    try:
        os.fchmod(descriptor, 0o600)
        with os.fdopen(descriptor, "w", encoding="ascii") as output:
            output.write(value)
            output.flush()
            os.fsync(output.fileno())
        value = None
        os.link(temporary, target, follow_symlinks=False)
        directory_fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(directory_fd)
        finally:
            os.close(directory_fd)
    finally:
        os.unlink(temporary)
    print("Token saved on AWS with root-only permissions. Tunnel remains stopped.")

if __name__ == "__main__":
    try:
        main()
    except (KeyboardInterrupt, EOFError):
        print("Cancelled; no token was saved.", file=sys.stderr)
        sys.exit(1)
    except Exception:
        print("Token was not saved. Check the interactive terminal and file permissions.", file=sys.stderr)
        sys.exit(1)
