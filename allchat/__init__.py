"""AllChat — an agent-oriented team chat.

The package contains the two deployable roles:

* ``allchat.relay``        — the message-switching relay (state, routing, tools)
* ``allchat.client_node``   — the per-host edge that serves the web UI and proxies

Run either with ``python -m allchat relay|client``.
"""

__version__ = "0.2.0"
