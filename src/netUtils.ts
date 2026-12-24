import { Socket } from "net"
import { connect as connectTLS, ConnectionOptions, TLSSocket } from "tls"

/**
 * Returns a string describing the encryption on a given socket instance.
 */
export function describeTLS(socket: Socket | TLSSocket): string {
    if (socket instanceof TLSSocket) {
        const protocol = socket.getProtocol()
        return protocol ? protocol : "Server socket or disconnected client socket"
    }
    return "No encryption"
}

/**
 * Returns a string describing the remote address of a socket.
 */
export function describeAddress(socket: Socket): string {
    if (socket.remoteFamily === "IPv6") {
        return `[${socket.remoteAddress}]:${socket.remotePort}`
    }
    return `${socket.remoteAddress}:${socket.remotePort}`
}

/**
 * Run an action after a timeout in milliseconds. Like for sockets, 0 means no timeout.
 */
export function startDeadline(timeout: number, action: () => void): NodeJS.Timeout | undefined {
    // Node would run the action immediately if the delay was above this maximum.
    const maxDelay = 2 ** 31 - 1
    return timeout > 0 ? setTimeout(action, Math.min(timeout, maxDelay)) : undefined
}

/**
 * Upgrade a socket connection with TLS.
 *
 * @param timeout - Maximum time in milliseconds the TLS handshake can take. Use 0 for no timeout.
 */
export function upgradeSocket(socket: Socket, options: ConnectionOptions, timeout = 0): Promise<TLSSocket> {
    return new Promise((resolve, reject) => {
        const tlsOptions = Object.assign({}, options, {
            socket
        })
        let deadline: NodeJS.Timeout | undefined = undefined
        const tlsSocket = connectTLS(tlsOptions, () => {
            clearTimeout(deadline)
            const expectCertificate = tlsOptions.rejectUnauthorized !== false
            if (expectCertificate && !tlsSocket.authorized) {
                reject(tlsSocket.authorizationError)
            }
            else {
                // Remove error listener added below.
                tlsSocket.removeAllListeners("error")
                resolve(tlsSocket)
            }
        }).once("error", error => {
            clearTimeout(deadline)
            reject(error)
        })
        deadline = startDeadline(timeout, () => {
            tlsSocket.destroy(new Error("Timeout (control socket)"))
        })
    })
}

/**
 * Returns true if an IP address is a loopback address.
 */
export function isLoopback(ip: string): boolean {
    return ip === "::1" || ip.startsWith("127.")
}

/**
 * Returns true if an IP is a private address according to https://tools.ietf.org/html/rfc1918#section-3.
 * This will handle IPv4-mapped IPv6 addresses correctly but return false for all other IPv6 addresses.
 *
 * @param ip  The IP as a string, e.g. "192.168.0.1"
 */
export function ipIsPrivateV4Address(ip = ""): boolean {
    // Handle IPv4-mapped IPv6 addresses like ::ffff:192.168.0.1
    if (ip.startsWith("::ffff:")) {
        ip = ip.substr(7) // Strip ::ffff: prefix
    }
    const octets = ip.split(".").map(o => parseInt(o, 10))
    return octets[0] === 10                                             // 10.0.0.0 - 10.255.255.255
        || (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31)    // 172.16.0.0 - 172.31.255.255
        || (octets[0] === 192 && octets[1] === 168)                    // 192.168.0.0 - 192.168.255.255
        || ip === "127.0.0.1"
}