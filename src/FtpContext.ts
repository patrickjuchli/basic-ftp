import { Socket } from "net"
import { ConnectionOptions as TLSConnectionOptions, TLSSocket } from "tls"
import { startDeadline } from "./netUtils"
import { canCompleteMessage, parseControlResponse } from "./parseControlResponse"
import { StringEncoding } from "./StringEncoding"

interface Task {
    /** Handles a response for a task. */
    readonly responseHandler: ResponseHandler
    /** Resolves or rejects a task. */
    readonly resolver: TaskResolver
    /** Call stack when task was run. */
    readonly stack: string
}

export interface TaskResolver {
    resolve(args: any): void
    reject(err: Error): void
}

export interface FTPResponse {
    /** FTP response code */
    readonly code: number
    /** Whole response including response code */
    readonly message: string
}

export type ResponseHandler = (response: Error | FTPResponse, task: TaskResolver) => void

/**
 * Describes an FTP server error response including the FTP response code.
 */
export class FTPError extends Error {
    /** FTP response code */
    readonly code: number

    constructor(res: FTPResponse) {
        super(res.message)
        this.name = this.constructor.name
        this.code = res.code
    }
}

function doNothing() {
    /** Do nothing */
}

function isUTF16(encoding: StringEncoding): boolean {
    return encoding !== undefined && /^(utf-?16le|ucs-?2)$/i.test(encoding)
}

// Limit the accepted size of the control response. Responses are short, listings use the data connection.
const maxControlResponseLength = 2 ** 13

/**
 * FTPContext holds the control and data sockets of an FTP connection and provides a
 * simplified way to interact with an FTP server, handle responses, errors and timeouts.
 *
 * It doesn't implement or use any FTP commands. It's only a foundation to make writing an FTP
 * client as easy as possible. You won't usually instantiate this, but use `Client`.
 */
export class FTPContext {
    /** Debug-level logging of all socket communication. */
    verbose = false
    /** IP version to prefer (4: IPv4, 6: IPv6, undefined: automatic). */
    ipFamily: number | undefined = undefined
    /** Options for TLS connections. */
    tlsOptions: TLSConnectionOptions = {}
    /** Most recent TLS session from the control connection, used to resume the session on data connections. */
    tlsSessionStore: Buffer | undefined = undefined
    /** Current task to be resolved or rejected. */
    protected _task: Task | undefined
    /** A multiline response might be received as multiple chunks. */
    protected _partialResponse = ""
    /** Limits the total time spent waiting for the control connection. */
    protected _controlDeadline: NodeJS.Timeout | undefined
    /** The reason why a context has been closed. */
    protected _closingError: NodeJS.ErrnoException | undefined
    /** Encoding supported by Node applied to commands, responses and directory listing data. */
    protected _encoding: StringEncoding
    /** FTP control connection */
    protected _socket: Socket | TLSSocket
    /** FTP data connection */
    protected _dataSocket: Socket | TLSSocket | undefined

    /**
     * Instantiate an FTP context.
     *
     * @param timeout - Timeout in milliseconds to apply to control and data connections. Use 0 for no timeout.
     * @param encoding - Encoding to use for control connection. UTF-8 by default. Use "latin1" for older servers.
     */
    constructor(readonly timeout = 0, encoding: StringEncoding = "utf8") {
        this._encoding = encoding
        // Help Typescript understand that we do indeed set _socket in the constructor but use the setter method to do so.
        this._socket = this.socket = this._newSocket()
        this._dataSocket = undefined
    }

    /**
     * Close the context.
     */
    close() {
        // Internally, closing a context is always described with an error. If there is still a task running, it will
        // abort with an exception that the user closed the client during a task. If no task is running, no exception is
        // thrown but all newly submitted tasks after that will abort the exception that the client has been closed.
        // In addition the user will get a stack trace pointing to where exactly the client has been closed. So in any
        // case use _closingError to determine whether a context is closed. This also allows us to have a single code-path
        // for closing a context making the implementation easier.
        const message = this._task ? "User closed client during task" : "User closed client"
        const err = new Error(message)
        this.closeWithError(err)
    }

    /**
     * Close the context with an error.
     */
    closeWithError(err: Error) {
        // If this context already has been closed, don't overwrite the reason.
        if (this._closingError) {
            return
        }
        this._closingError = err
        // Close the sockets but don't fully reset this context to preserve `this._closingError`.
        this._closeControlSocket()
        this._closeSocket(this._dataSocket)
        // Give the user's task a chance to react, maybe cleanup resources.
        this._passToHandler(err)
        // The task might not have been rejected by the user after receiving the error.
        this._stopTrackingTask()
    }

    /**
     * Returns true if this context has been closed or hasn't been connected yet. You can reopen it with `access`.
     */
    get closed(): boolean {
        return this.socket.remoteAddress === undefined || this._closingError !== undefined
    }

    /**
     * Reset this contex and all of its state.
     */
    reset() {
        this.socket = this._newSocket()
    }

    /**
     * Get the FTP control socket.
     */
    get socket(): Socket | TLSSocket {
        return this._socket
    }

    /**
     * Set the socket for the control connection. This will only close the current control socket
     * if the new one is not an upgrade to the current one.
     */
    set socket(socket: Socket | TLSSocket) {
        // No data socket should be open in any case where the control socket is set or upgraded.
        this.dataSocket = undefined
        // This being a reset, reset any other state apart from the socket.
        this.tlsOptions = {}
        this.tlsSessionStore = undefined
        this._partialResponse = ""
        clearTimeout(this._controlDeadline)
        if (this._socket) {
            const newSocketUpgradesExisting = socket.localPort === this._socket.localPort
            if (newSocketUpgradesExisting) {
                this._removeSocketListeners(this.socket)
            } else {
                this._closeControlSocket()
            }
        }
        if (socket) {
            // Setting a completely new control socket is in essence something like a reset. That's
            // why we also close any open data connection above. We can go one step further and reset
            // a possible closing error. That means that a closed FTPContext can be "reopened" by
            // setting a new control socket.
            this._closingError = undefined
            // Don't set a timeout yet. Timeout for control sockets is only active during a task, see handle() below.
            socket.setTimeout(0)
            socket.setEncoding(this._encoding)
            socket.setKeepAlive(true)
            socket.on("data", data => this._onControlSocketData(data))
            // Server sending a FIN packet is treated as an error.
            socket.on("end", () => this.closeWithError(new Error("Server sent FIN packet unexpectedly, closing connection.")))
            // Control being closed without error by server is treated as an error.
            socket.on("close", hadError => { if (!hadError) this.closeWithError(new Error("Server closed connection unexpectedly.")) })
            this._setupDefaultErrorHandlers(socket, "control socket")
            if (socket instanceof TLSSocket) {
                socket.on("session", session => { this.tlsSessionStore = session })
            }
        }
        this._socket = socket
    }

    /**
     * Get the current FTP data connection if present.
     */
    get dataSocket(): Socket | TLSSocket | undefined {
        return this._dataSocket
    }

    /**
     * Set the socket for the data connection. This will automatically close the former data socket.
     */
    set dataSocket(socket: Socket | TLSSocket | undefined) {
        this._closeSocket(this._dataSocket)
        if (socket) {
            // Don't set a timeout yet. Timeout data socket should be activated when data transmission starts
            // and timeout on control socket is deactivated.
            socket.setTimeout(0)
            this._setupDefaultErrorHandlers(socket, "data socket")
        }
        this._dataSocket = socket
    }

    /**
     * Get the currently used encoding.
     */
    get encoding(): StringEncoding {
        return this._encoding
    }

    /**
     * Set the encoding used for the control socket.
     *
     * See https://nodejs.org/api/buffer.html#buffer_buffers_and_character_encodings for what encodings
     * are supported by Node.
     */
    set encoding(encoding: StringEncoding) {
        this._encoding = encoding
        if (this.socket) {
            this.socket.setEncoding(encoding)
        }
    }

    /**
     * Send an FTP command without waiting for or handling the result.
     */
    send(command: string) {
        const containsPassword = command.startsWith("PASS")
        const description = containsPassword ? "PASS ###" : command
        const commandBytes = Buffer.from(command, this.encoding)
        // Also check the encoded bytes, some encodings truncate other characters to control characters.
        // UTF-16 doesn't, but its bytes regularly contain these values as one half of a character.
        const hasControlBytes = !isUTF16(this.encoding) && commandBytes.some(byte => byte === 0x0D || byte === 0x0A || byte === 0x00)
        if (/[\r\n\0]/.test(command) || hasControlBytes) {
            throw new Error(`Invalid command: Contains control characters. (${description})`);
        }
        this.log(`> ${description}`)
        // Write the bytes that have been checked instead of encoding the command again.
        this._socket.write(Buffer.concat([commandBytes, Buffer.from("\r\n", this.encoding)]))
    }

    /**
     * Send an FTP command and handle the first response. Use this if you have a simple
     * request-response situation.
     */
    request(command: string): Promise<FTPResponse> {
        return this.handle(command, (res, task) => {
            if (res instanceof Error) {
                task.reject(res)
            }
            else {
                task.resolve(res)
            }
        })
    }

    /**
     * Send an FTP command and handle any response until you resolve/reject. Use this if you expect multiple responses
     * to a request. This returns a Promise that will hold whatever the response handler passed on when resolving/rejecting its task.
     */
    handle(command: string | undefined, responseHandler: ResponseHandler): Promise<any> {
        if (this._task) {
            const err = new Error("User launched a task while another one is still running. Forgot to use 'await' or '.then()'?")
            err.stack += `\nRunning task launched at: ${this._task.stack}`
            this.closeWithError(err)
            // Don't return here, continue with returning the Promise that will then be rejected
            // because the context closed already. That way, users will receive an exception where
            // they called this method by mistake.
        }
        return new Promise((resolveTask, rejectTask) => {
            // A task can only be settled once. A handler can still hold on to its resolver after
            // that, for example because a stream reports an error late. By then the next task
            // might be running already and stopping to track it would leave it without a response.
            let settled = false
            const stopTrackingOnce = () => {
                if (settled) {
                    return
                }
                settled = true
                this._stopTrackingTask()
            }
            this._task = {
                stack: new Error().stack || "Unknown call stack",
                responseHandler,
                resolver: {
                    resolve: arg => {
                        stopTrackingOnce()
                        resolveTask(arg)
                    },
                    reject: err => {
                        stopTrackingOnce()
                        rejectTask(err)
                    }
                }
            }
            if (this._closingError) {
                // This client has been closed. Provide an error that describes this one as being caused
                // by `_closingError`, include stack traces for both.
                const err = new Error(`Client is closed because ${this._closingError.message}`) as NodeJS.ErrnoException // Type 'Error' is not correctly defined, doesn't have 'code'.
                err.stack += `\nClosing reason: ${this._closingError.stack}`
                err.code = this._closingError.code !== undefined ? this._closingError.code : "0"
                this._passToHandler(err)
                return
            }
            // Only track control socket timeout during the lifecycle of a task. This avoids timeouts on idle sockets,
            // the default socket behaviour which is not expected by most users.
            this._trackControlTimeout(true)
            if (command) {
                // Nothing has been sent if this fails, so the task can be rejected without closing the client.
                try {
                    this.send(command)
                }
                catch (err) {
                    this._task.resolver.reject(err as Error)
                }
            }
        })
    }

    /**
     * Log message if set to be verbose.
     */
    log(message: string) {
        if (this.verbose) {
            // tslint:disable-next-line no-console
            console.log(message)
        }
    }

    /**
     * Return true if the control socket is using TLS. This does not mean that a session
     * has already been negotiated.
     */
    get hasTLS(): boolean {
        return "encrypted" in this._socket
    }

    /**
     * Removes reference to current task and handler. This won't resolve or reject the task.
     * @protected
     */
    protected _stopTrackingTask() {
        // Disable timeout on control socket if there is no task active.
        this._trackControlTimeout(false)
        this._task = undefined
    }

    /**
     * Start or stop tracking timeouts on the control connection. The socket timeout only detects
     * inactivity, a server could avoid it forever by sending something every now and then. That's
     * why there is also a deadline that is not extended by incoming data.
     *
     * Internal use only, transfers use this to let the data connection track timeouts instead.
     */
    _trackControlTimeout(enabled: boolean) {
        this.socket.setTimeout(enabled ? this.timeout : 0)
        clearTimeout(this._controlDeadline)
        this._controlDeadline = enabled ? startDeadline(this.timeout, () => {
            this.closeWithError(new Error("Timeout (control socket)"))
        }) : undefined
    }

    /**
     * Handle incoming data on the control socket. The chunk is going to be of type `string`
     * because we let `socket` handle encoding with `setEncoding`.
     * @protected
     */
    protected _onControlSocketData(chunk: string) {
        this.log(`< ${chunk}`)
        // This chunk might complete an earlier partial response. Protect against unbounded response attack.
        if (this._partialResponse.length + chunk.length > maxControlResponseLength) {
            this.closeWithError(new Error("FTP control response exceeded maximum allowed size"))
            return
        }
        const completeResponse = this._partialResponse + chunk
        // Avoid parsing everything again for each of many small chunks.
        if (!canCompleteMessage(completeResponse, this._partialResponse.length)) {
            // Blank lines outside of a response have no meaning, don't let them add up on an idle connection.
            this._partialResponse = /\S/.test(completeResponse) ? completeResponse : ""
            return
        }
        const parsed = parseControlResponse(completeResponse)
        // Remember any incomplete remainder. Keep the received text as it is if there is no message yet,
        // lines dropped by the parser have to count towards the maximum size as well.
        this._partialResponse = parsed.messages.length > 0 ? parsed.rest : completeResponse
        // Each response group is passed along individually.
        for (const message of parsed.messages) {
            const code = parseInt(message.substr(0, 3), 10)
            const response = { code, message }
            const err = code >= 400 ? new FTPError(response) : undefined
            this._passToHandler(err ? err : response)
        }
    }

    /**
     * Send the current handler a response. This is usually a control socket response
     * or a socket event, like an error or timeout.
     * @protected
     */
    protected _passToHandler(response: Error | FTPResponse) {
        const task = this._task
        if (task) {
            // Handlers run during socket events where nobody could catch an error. Report it to the
            // task instead and close because the state of the session is unknown at this point.
            try {
                task.responseHandler(response, task.resolver)
            }
            catch (err) {
                task.resolver.reject(err as Error)
                this.closeWithError(err as Error)
            }
        }
        // Errors other than FTPError always close the client. If there isn't an active task to handle the error,
        // the next one submitted will receive it using `_closingError`.
        // There is only one edge-case: If there is an FTPError while no task is active, the error will be dropped.
        // But that means that the user sent an FTP command with no intention of handling the result. So why should the
        // error be handled? Maybe log it at least? Debug logging will already do that and the client stays useable after
        // FTPError. So maybe no need to do anything here.
    }

    /**
     * Setup all error handlers for a socket.
     * @protected
     */
    protected _setupDefaultErrorHandlers(socket: Socket, identifier: string) {
        socket.once("error", error => {
            error.message += ` (${identifier})`
            this.closeWithError(error)
        })
        socket.once("close", hadError => {
            if (hadError) {
                this.closeWithError(new Error(`Socket closed due to transmission error (${identifier})`))
            }
        })
        socket.once("timeout", () => {
            socket.destroy()
            this.closeWithError(new Error(`Timeout (${identifier})`))
        })
    }

    /**
     * Close the control socket. Sends QUIT, then FIN, and ignores any response or error.
     */
    protected _closeControlSocket() {
        this._removeSocketListeners(this._socket)
        this._socket.on("error", doNothing)
        this.send("QUIT")
        this._closeSocket(this._socket)
    }

    /**
     * Close a socket, ignores any error.
     * @protected
     */
    protected _closeSocket(socket: Socket | undefined) {
        if (socket) {
            this._removeSocketListeners(socket)
            socket.on("error", doNothing)
            socket.destroy()
        }
    }

    /**
     * Remove all default listeners for socket.
     * @protected
     */
    protected _removeSocketListeners(socket: Socket) {
        socket.removeAllListeners()
        // Before Node.js 10.3.0, using `socket.removeAllListeners()` without any name did not work: https://github.com/nodejs/node/issues/20923.
        socket.removeAllListeners("timeout")
        socket.removeAllListeners("data")
        socket.removeAllListeners("end")
        socket.removeAllListeners("error")
        socket.removeAllListeners("close")
        socket.removeAllListeners("connect")
    }

    /**
     * Provide a new socket instance.
     *
     * Internal use only, replaced for unit tests.
     */
    _newSocket(): Socket {
        return new Socket()
    }
}
