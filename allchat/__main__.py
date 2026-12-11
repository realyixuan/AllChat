"""``python -m allchat {relay,client}`` — the two deployable roles."""

from __future__ import annotations

import sys


def main(argv: list[str] | None = None) -> int:
    args = list(sys.argv[1:] if argv is None else argv)
    if not args or args[0] in ("-h", "--help"):
        print(
            "AllChat\n\n"
            "Usage: python -m allchat <role> [options]\n\n"
            "Roles:\n"
            "  relay    message-switching relay + web UI (single-process mode)\n"
            "  client   per-host edge: serves the web UI and proxies a relay\n\n"
            "Run `python -m allchat <role> --help` for role options."
        )
        return 0

    role, rest = args[0], args[1:]
    if role == "relay":
        from . import relay

        sys.argv = [sys.argv[0], *rest]
        relay.main()
        return 0
    if role == "client":
        from . import client_node

        sys.argv = [sys.argv[0], *rest]
        client_node.main()
        return 0

    print(f"Unknown role: {role}", file=sys.stderr)
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
