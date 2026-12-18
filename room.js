const PEER_CDN = "https://cdn.jsdelivr.net/npm/peerjs@1.5.5/dist/peerjs.min.js";
// Our own free Render service only performs WebRTC signalling. Game traffic
// stays directly between the host browser and its guests.
const PEER_SERVER = Object.freeze({
  host: "nado-srochno-peer.onrender.com",
  port: 443,
  // PeerJS appends its `/peerjs` API route to this service path.
  path: "/peerjs",
  secure: true,
  config: {
    // A direct browser-to-browser route is frequently blocked by office NATs.
    // Relay every game connection through TURN so guests on different networks
    // use the same reliable path instead of waiting for an ICE direct route.
    iceTransportPolicy: "relay",
    iceServers: [
      { urls: "stun:stun.relay.metered.ca:80" },
      { urls: "turn:global.relay.metered.ca:80", username: "053b6d6d96037e3c1dbbfa43", credential: "J5ti+ap2imblRHzr" },
      { urls: "turn:global.relay.metered.ca:80?transport=tcp", username: "053b6d6d96037e3c1dbbfa43", credential: "J5ti+ap2imblRHzr" },
      { urls: "turn:global.relay.metered.ca:443", username: "053b6d6d96037e3c1dbbfa43", credential: "J5ti+ap2imblRHzr" },
      { urls: "turns:global.relay.metered.ca:443?transport=tcp", username: "053b6d6d96037e3c1dbbfa43", credential: "J5ti+ap2imblRHzr" },
    ],
  },
});
const MAX_PLAYERS = 12;

let peerLibrary;
function loadPeer() {
  if (window.Peer) return Promise.resolve();
  if (!peerLibrary) peerLibrary = new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = PEER_CDN;
    script.onload = resolve;
    script.onerror = () => { peerLibrary = null; script.remove(); reject(new Error("peerjs")); };
    document.head.append(script);
  });
  return peerLibrary;
}

/** Browser-hosted room: the host is authoritative for lobby and game actions. */
export class P2PRoom {
  constructor({ onLobby, onHostAction, onMessage, onStatus, onClosed, onConnected }) {
    this.onLobby = onLobby; this.onHostAction = onHostAction; this.onMessage = onMessage;
    this.onStatus = onStatus; this.onClosed = onClosed; this.onConnected = onConnected;
    this.peer = null; this.clients = new Map(); this.players = new Map(); this.lastState = null;
    this.clientId = crypto.randomUUID(); this.slot = null; this.isHost = false; this.connection = null; this.closed = false; this.connected = false; this.connectTimer = null; this.connectFailed = false;
  }
  get roster() { return [...this.players.values()].map(({ clientId, slot, roleId, ready }) => ({ clientId, slot, roleId, ready })); }
  async host() {
    await loadPeer(); this.isHost = true; const peer = this.peer = new window.Peer(PEER_SERVER);
    peer.on("open", id => {
      if (this.peer !== peer || this.closed) return;
      this.roomId = id; this.slot = 0; this.players.set(this.clientId, { clientId:this.clientId, slot:0, roleId:null, ready:false });
      this.onStatus("Комната создана в вашем браузере · игроков: 1/12", "online"); this.emitLobby();
      this.markConnected();
    });
    peer.on("connection", connection => { if (this.peer === peer && !this.closed) this.accept(connection); else connection.close(); });
    peer.on("error", () => { if (this.peer === peer && !this.closed) this.onStatus("Не удалось создать комнату. Попробуйте ещё раз.", "error"); });
    peer.on("disconnected", () => { if (this.peer === peer && !this.closed) this.onStatus("Сервис приглашений недоступен. Пересоздайте комнату для новых участников.", "error"); });
  }
  async join(roomId) {
    await loadPeer(); this.roomId = roomId; const peer = this.peer = new window.Peer(PEER_SERVER);
    peer.on("open", () => {
      if (this.peer !== peer || this.closed) return;
      this.onStatus("Сигнальный сервер доступен. Соединяюсь с ведущим…");
      const connection = this.connection = peer.connect(roomId, { reliable:true, metadata:{ clientId:this.clientId } });
      this.connectTimer = setTimeout(() => {
        if (!connection.open && !this.closed) {
          this.connectFailed = true;
          this.onStatus("Не удалось построить WebRTC-связь с ведущим. Проверьте VPN/корпоративную сеть и создайте новую комнату.", "error");
          connection.close();
        }
      }, 30000);
      connection.on("open", () => {
        clearTimeout(this.connectTimer); this.connectTimer = null;
        this.onStatus("Связь с ведущим есть.", "online"); this.markConnected();
      });
      connection.on("data", message => this.receive(message));
      const lost = () => this.closeFromHost();
      connection.on("close", lost); connection.on("error", lost);
    });
    peer.on("error", () => { if (this.peer === peer && !this.closed) this.onStatus("Не удалось подключиться к комнате. Проверьте ссылку и сеть.", "error"); });
  }
  markConnected() { if (this.connected) return; this.connected = true; this.onConnected?.(); }
  accept(connection) {
    connection.on("open", () => {
      if (this.clients.size >= MAX_PLAYERS - 1) { this.send(connection, { type:"full" }); setTimeout(() => connection.close(), 100); return; }
      const clientId = connection.metadata?.clientId || crypto.randomUUID();
      const slot = this.freeSlot();
      if (slot < 1) { this.send(connection, { type:"full" }); connection.close(); return; }
      const player = { clientId, slot, roleId:null, ready:false };
      this.clients.set(connection, player); this.players.set(clientId, player);
      this.sendCritical(connection, { type:"welcome", slot, clientId, lobby:this.lobbyState(), game:this.lastState });
      this.emitLobby();
      connection.on("data", action => this.receiveFromGuest(connection, action));
      const remove = () => this.remove(connection); connection.on("close", remove); connection.on("error", remove);
    });
  }
  freeSlot() { for (let slot=1; slot<MAX_PLAYERS; slot++) if (![...this.players.values()].some(player => player.slot===slot)) return slot; return -1; }
  lobbyState() { return { players:this.roster, count:this.players.size, maxPlayers:MAX_PLAYERS }; }
  emitLobby() { const message={ type:"lobby", lobby:this.lobbyState() }; this.onLobby(message.lobby); this.broadcast(message); }
  selectCharacter(roleId) { this.dispatch({ type:"selectCharacter", roleId }); }
  dispatch(action) {
    if (this.isHost) return this.receiveAction(this.players.get(this.clientId), action);
    if (!this.connection?.open) return this.onStatus("Связь с ведущим потеряна. Войдите в новую комнату.", "error");
    this.send(this.connection, action);
  }
  receiveFromGuest(connection, action) { const player=this.clients.get(connection); if (player) this.receiveAction(player, action); }
  receiveAction(player, action) {
    if (!action || typeof action.type !== "string" || !player) return;
    if (action.type === "selectCharacter") {
      const roleId = action.roleId;
      if (!Number.isInteger(roleId) || roleId < 0 || roleId >= MAX_PLAYERS) return;
      if ([...this.players.values()].some(other => other.roleId === roleId && other.clientId !== player.clientId)) return this.sendPlayer(player, { type:"error", message:"Этого персонажа уже разобрали" });
      player.roleId=roleId; this.emitLobby(); return;
    }
    if (action.type === "ready") { player.ready=Boolean(action.ready); this.emitLobby(); return; }
    if (action.type === "startMission" && player.slot !== 0) return this.sendPlayer(player, { type:"error", message:"Запустить операцию может только ведущий" });
    if (["startMission","input","attack","leave"].includes(action.type)) this.onHostAction({ ...action, clientId:player.clientId, slot:player.slot });
  }
  publish(message) { this.broadcast(message); }
  publishState(game) { this.lastState=game; const message={type:"snapshot",game}; this.onMessage(message); this.broadcast(message); }
  sendPlayer(player, message) { for (const [connection, candidate] of this.clients) if (candidate === player) this.send(connection, message); }
  broadcast(message) { for (const connection of this.clients.keys()) this.send(connection, message); }
  send(connection, message) { if (connection?.open && (connection.bufferSize || 0) < 2) connection.send(message); }
  sendCritical(connection, message) { if (connection?.open) connection.send(message); }
  receive(message) {
    if (!message) return;
    if (message.type === "hostClosed") return this.closeFromHost();
    if (message.type === "full") { this.onStatus("Комната заполнена: максимум 12 игроков", "error"); this.connection?.close(); return; }
    if (message.type === "welcome") { this.slot=message.slot; this.clientId=message.clientId; this.applyLobby(message.lobby); if (message.game) this.onMessage({type:"snapshot",game:message.game}); return; }
    if (message.type === "lobby") return this.applyLobby(message.lobby);
    this.onMessage(message);
  }
  applyLobby(lobby) { this.players = new Map(lobby.players.map(player => [player.clientId, player])); this.onLobby(lobby); }
  remove(connection) { const player=this.clients.get(connection); if (!player) return; this.clients.delete(connection); this.players.delete(player.clientId); this.emitLobby(); }
  closeFromHost() { if (!this.isHost && !this.closed && !this.connectFailed) { clearTimeout(this.connectTimer); this.onStatus("Связь с ведущим потеряна. Войдите в новую комнату.", "error"); this.onClosed?.(); } }
  close() {
    if (this.closed) return; this.closed=true; clearTimeout(this.connectTimer);
    if (this.isHost) {
      const clients = [...this.clients.keys()];
      this.broadcast({ type:"hostClosed" });
      const peer = this.peer;
      setTimeout(() => { clients.forEach(connection => connection.close()); peer?.destroy(); }, 80);
    } else {
      this.connection?.close(); this.peer?.destroy();
    }
    this.clients.clear(); this.players.clear(); this.peer=null;
  }
}
