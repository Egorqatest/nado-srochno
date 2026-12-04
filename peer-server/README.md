# PeerJS signaling server

This tiny service is deployed separately from GitHub Pages. It only brokers the
initial WebRTC handshake; it does not store rooms, player data, or game state.

For Koyeb, deploy this directory with the included `Dockerfile`. The platform
provides the `PORT` environment variable automatically.
