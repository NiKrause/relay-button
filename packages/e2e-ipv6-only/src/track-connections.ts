// Imported before anything that loads @libp2p/webrtc: that module takes
// RTCPeerConnection from the global scope when it is evaluated and keeps the
// connection to itself. Which addresses a connection ended up using can only
// be asked of the connection.

export const peerConnections: RTCPeerConnection[] = []

globalThis.RTCPeerConnection = class extends globalThis.RTCPeerConnection {
  constructor(configuration?: RTCConfiguration) {
    super(configuration)
    peerConnections.push(this)
  }
}
