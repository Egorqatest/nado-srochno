"use strict";

const { PeerServer } = require("peer");

const port = Number(process.env.PORT || 9000);

// This server only helps browsers find one another. Match state and gameplay
// remain in the host browser; no rooms or player data are stored here.
PeerServer({
  port,
  path: "/peerjs",
  proxied: true,
  allow_discovery: false,
});

console.log(`PeerJS signaling server listening on port ${port}`);
