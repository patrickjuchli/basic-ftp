const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("assert");
const net = require("net");
const tls = require("tls");
const { Readable, Writable } = require("stream");
const { Client, FTPContext } = require("../dist");
const SocketMock = require("./SocketMock");

const TIMEOUT = 100;
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const request = ftp => ftp.handle(undefined, (res, task) => res instanceof Error ? task.reject(res) : task.resolve(res));

describe("Control response limits", { timeout: 5000 }, () => {
    /** @type {FTPContext} */
    let ftp;
    let interval;
    beforeEach(() => {
        ftp = new FTPContext(TIMEOUT);
        ftp.socket = new SocketMock();
        ftp.socket.connect();
    });
    afterEach(() => {
        clearInterval(interval);
        ftp.close();
    });

    const exceeded = { message: "FTP control response exceeded maximum allowed size" };
    const timedOut = { message: "Timeout (control socket)" };

    // SocketMock has no inactivity timeout, only the deadline can end these.
    for (const [title, first, repeated] of [
        ["blank lines in a multiline response", "220-Welcome\r\n", "\r\n"],
        ["lines in a multiline response", "220-Welcome\r\n", "x\r\n"],
        ["lines outside of a response", "x\r\n", "x\r\n"],
    ]) {
        it(`times out if server keeps sending ${title}`, async () => {
            const task = request(ftp);
            ftp.socket.emit("data", first);
            interval = setInterval(() => ftp.socket.emit("data", repeated), 5);
            await assert.rejects(task, timedOut);
            assert.equal(ftp.closed, true);
        });

        it(`limits the size of ${title}`, async () => {
            const task = request(ftp);
            ftp.socket.emit("data", first);
            for (let i = 0; i < 2 ** 16 && !ftp.closed; i++) {
                ftp.socket.emit("data", repeated);
            }
            await assert.rejects(task, exceeded);
        });
    }

    it("ignores any number of blank lines outside of a response", async () => {
        for (let i = 0; i < 10000; i++) {
            ftp.socket.emit("data", "\r\n");
        }
        assert.equal(ftp.closed, false);
        const task = request(ftp);
        ftp.socket.emit("data", "200 OK\r\n");
        assert.equal((await task).message, "200 OK");
    });

    it("accepts a multiline response just below the size limit", async () => {
        const task = request(ftp);
        const response = `211-Features\n${"x\n".repeat(4000)}211 End`;
        for (const line of response.split("\n")) {
            ftp.socket.emit("data", line + "\n");
        }
        assert.equal((await task).message, response);
    });

    // A code without text is already a complete response, don't split right after one.
    it("accepts a response split at any other position", async () => {
        const response = "220-Hi\r\n\r\nThere\r\n220 End\r\n";
        const closingCodeEnd = response.indexOf("220 End") + 3;
        for (let i = 1; i < closingCodeEnd; i++) {
            if (i === 3) {
                continue;
            }
            const task = request(ftp);
            ftp.socket.emit("data", response.slice(0, i));
            ftp.socket.emit("data", response.slice(i));
            assert.equal((await task).message, "220-Hi\nThere\n220 End", `split at ${i}`);
            ftp.socket = new SocketMock();
            ftp.socket.connect();
        }
    });

    it("accepts a single line response split within its code", async () => {
        const task = request(ftp);
        ftp.socket.emit("data", "25");
        ftp.socket.emit("data", "0 OK\r\n");
        assert.equal((await task).message, "250 OK");
    });

    it("accepts a chunked multiline response that completes in time", async () => {
        const task = request(ftp);
        ftp.socket.emit("data", "220-Welcome\r\n");
        await wait(TIMEOUT / 4);
        ftp.socket.emit("data", "\r\n");
        ftp.socket.emit("data", "220 Done\r\n");
        assert.equal((await task).message, "220-Welcome\n220 Done");
        await wait(2 * TIMEOUT);
        assert.equal(ftp.closed, false);
    });

    it("doesn't extend the deadline for complete responses", async () => {
        const task = ftp.handle(undefined, (res, task) => {
            if (res instanceof Error) {
                task.reject(res);
            }
        });
        interval = setInterval(() => ftp.socket.emit("data", "150 Still working\r\n"), 5);
        await assert.rejects(task, timedOut);
    });

    it("starts a new deadline for each task", async () => {
        for (let i = 0; i < 4; i++) {
            const task = request(ftp);
            await wait(TIMEOUT / 2);
            ftp.socket.emit("data", "200 OK\r\n");
            await task;
        }
        assert.equal(ftp.closed, false);
    });

    it("doesn't close an idle client", async () => {
        ftp.socket.emit("data", "\r\n");
        ftp.socket.emit("data", "220-Hello\r\n");
        await wait(2 * TIMEOUT);
        assert.equal(ftp.closed, false);
    });

    it("doesn't interrupt a transfer, but applies again after it", async () => {
        const task = request(ftp);
        ftp._trackControlTimeout(false);
        ftp.socket.emit("data", "\r\n");
        await wait(2 * TIMEOUT);
        assert.equal(ftp.closed, false);
        ftp._trackControlTimeout(true);
        await assert.rejects(task, timedOut);
    });

    it("discards an incomplete response and its deadline with a new socket", async () => {
        const task = request(ftp);
        task.catch(() => {});
        ftp.socket.emit("data", "220-Hello\r\n");
        ftp.socket = new SocketMock();
        ftp.socket.connect();
        await wait(2 * TIMEOUT);
        assert.equal(ftp.closed, false);
        ftp.socket.emit("data", "200 OK\r\n");
        assert.equal((await task).message, "200 OK");
    });

    for (const timeout of [0, 2 ** 31]) {
        it(`doesn't time out early with timeout ${timeout}`, async () => {
            const other = new FTPContext(timeout);
            other.socket = new SocketMock();
            other.socket.connect();
            const task = request(other);
            other.socket.emit("data", "220-Hello\r\n");
            await wait(TIMEOUT);
            assert.equal(other.closed, false);
            other.socket.emit("data", "220 Done\r\n");
            await task;
        });
    }
});

describe("Control connection deadline with a server", { timeout: 5000 }, () => {
    let servers;
    let intervals;
    /** @type {Client} */
    let client;

    const timedOut = { message: "Timeout (control socket)" };
    const listen = async onConnection => {
        const server = net.createServer(conn => {
            conn.on("error", () => {});
            onConnection(conn);
        });
        servers.push(server);
        await new Promise(resolve => server.listen(0, "127.0.0.1", () => resolve()));
        return server.address().port;
    };
    const repeat = (conn, text) => intervals.push(setInterval(() => conn.write(text), 5));
    /** Connect to a server that calls a handler for each received command. */
    const connect = async handlers => {
        const dataPort = await listen(conn => conn.end("data"));
        const port = await listen(conn => {
            conn.write("220 Welcome\r\n");
            conn.on("data", data => {
                const command = data.toString().trim().split(" ")[0];
                if (command === "EPSV") {
                    conn.write(`229 Passive (|||${dataPort}|)\r\n`);
                }
                else if (handlers[command]) {
                    handlers[command](conn);
                }
            });
        });
        await client.connect("127.0.0.1", port);
    };
    const download = () => client.downloadTo(new Writable({ write: (chunk, enc, done) => done() }), "file");
    const upload = () => client.uploadFrom(Readable.from(["data"]), "file");

    beforeEach(() => {
        servers = [];
        intervals = [];
        client = new Client(TIMEOUT);
    });
    afterEach(() => {
        intervals.forEach(clearInterval);
        client.close();
        servers.forEach(server => server.close());
    });

    it("limits a command answered by blank lines", async () => {
        await connect({ PWD: conn => { conn.write("257-Path\r\n"); repeat(conn, "\r\n"); } });
        await assert.rejects(client.send("PWD"), timedOut);
        assert.equal(client.closed, true);
    });

    it("limits a login that keeps asking for a password", async () => {
        await connect({ USER: conn => repeat(conn, "331 Password\r\n") });
        await assert.rejects(client.login("user", "pass"), timedOut);
    });

    for (const [name, command, transfer] of [["download", "RETR", download], ["upload", "STOR", upload]]) {
        it(`limits preliminary responses before a ${name}`, async () => {
            await connect({ [command]: conn => repeat(conn, "110 Wait\r\n") });
            await assert.rejects(transfer(), timedOut);
        });

        it(`limits preliminary responses after a ${name}`, async () => {
            await connect({ [command]: conn => { conn.write("150 Ready\r\n"); repeat(conn, "110 Wait\r\n"); } });
            await assert.rejects(transfer(), timedOut);
        });
    }

    it("limits the TLS handshake", async () => {
        await connect({ AUTH: conn => conn.write("234 Go ahead\r\n") });
        await assert.rejects(client.useTLS(), timedOut);
        assert.equal(client.closed, true);
        await assert.rejects(client.send("PWD"), { message: "Client is closed because Timeout (control socket)" });
    });

    it("doesn't close a new connection when an earlier TLS handshake fails", async () => {
        await connect({ AUTH: conn => conn.write("234 Go ahead\r\n") });
        const upgrade = assert.rejects(client.useTLS());
        await wait(TIMEOUT / 4);
        client.close();
        await connect({});
        await upgrade;
        await wait(2 * TIMEOUT);
        assert.equal(client.closed, false);
    });

    it("stops the deadline after a successful TLS handshake", async () => {
        // Anonymous cipher, doesn't need a certificate
        const options = { ciphers: "AECDH-AES128-SHA:@SECLEVEL=0", maxVersion: "TLSv1.2" };
        await connect({ AUTH: conn => {
            conn.removeAllListeners("data");
            conn.write("234 Go ahead\r\n");
            const secure = new tls.TLSSocket(conn, { ...options, isServer: true });
            secure.on("error", () => {});
            secure.on("data", () => secure.write("257 Path\r\n"));
        } });
        await client.useTLS({ ...options, rejectUnauthorized: false });
        await wait(2 * TIMEOUT);
        assert.equal(client.closed, false);
        assert.equal((await client.send("PWD")).code, 257);
    });
});
