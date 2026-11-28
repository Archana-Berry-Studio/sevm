/*
 * node_modules/net — node:http-shaped surface on top of the mochinode_net
 * engine plugin (mochinode_net.dll, living in mochi_modules/).
 *
 * Cooperative, single-threaded serve loop: one request at a time, driven
 * from JS.  The native accept is non-blocking, so the loop yields with a
 * short timer between accepts — that keeps the engine's event loop (and a
 * host-driven remote debugger) responsive instead of parking the only
 * thread inside accept().  The native plugin is an engine plugin, the
 * framing lives in lib/http.js.
 *
 * HTTP/1.1 keep-alive is honoured: a connection is reused while the client
 * asks for it and answers within KEEPALIVE_IDLE_MS.  Pipelined requests
 * (several in one TCP segment) are served from the same buffer without
 * touching the socket again.
 */

import { loadNative } from '../mochinode/index.js';
import { parseRequest, makeResponse, wantsKeepAlive } from './lib/http.js';
import { setTimeout as osSetTimeout } from 'mbjs:os';

const native = await loadNative('mochinode_net.dll');

const KEEPALIVE_IDLE_MS = 2000;   /* idle gap before a kept socket is closed */
const MAX_REQ_PER_CONN = 100;     /* defensive cap: no connection pins us */

/* Locate the next complete request in `buf`; return {req, rest} or null. */
function tryTakeRequest(buf) {
    const i = buf.indexOf('\r\n\r\n');
    if (i < 0) return null;
    const bodyStart = i + 4;
    const head = buf.slice(0, i);
    const cl = /content-length:\s*(\d+)/i.exec(head);
    const needBody = cl ? parseInt(cl[1], 10) : 0;
    if (buf.length - bodyStart < needBody) return null;
    const raw = buf.slice(0, bodyStart + needBody);
    return { req: parseRequest(raw), rest: buf.slice(bodyStart + needBody) };
}

export function createServer(handler) {
    const server = {
        handler,

        async listen(port, onListen) {
            const fd = native.httpServer(port);
            if (fd < 0)
                throw new Error('net: listen(' + port + ') failed');
            server.fd = fd;
            if (onListen) onListen();

            while (true) {
                const conn = native.httpAccept(fd);
                if (conn < 0) {
                    /* no pending connection: yield to the engine loop
                       (timers, jobs, and the host's own work) */
                    await new Promise(r => osSetTimeout(r, 5));
                    continue;
                }

                let buf = '';
                let served = 0;
                /* A client that connects and never sends a request must not
                   pin the only serve-loop thread forever.  The first request
                   waits longer (a client may be slow to speak); later ones on
                   a kept socket only get the idle gap. */
                let deadline = Date.now() + 2500;

                for (;;) {
                    let taken = tryTakeRequest(buf);
                    if (!taken) {
                        const chunk = native.httpRead(conn, 16384);
                        if (chunk === undefined) break;    /* EOF or socket error */
                        if (chunk === -2) {
                            /* WSAEWOULDBLOCK: nothing has arrived yet. NOT EOF —
                               breaking here closed the socket while a request
                               was still inbound and the connection died with
                               RST. */
                            if (Date.now() > deadline) break;
                            await new Promise(r => osSetTimeout(r, 1));
                            continue;
                        }
                        buf += chunk;
                        taken = tryTakeRequest(buf);
                        if (!taken) {
                            /* headers incomplete or body unfinished */
                            if (Date.now() > deadline) break;
                            continue;
                        }
                    }

                    const { req, rest } = taken;
                    buf = rest;
                    served++;

                    const keepAlive = wantsKeepAlive(req) && served < MAX_REQ_PER_CONN;
                    const res = makeResponse(native.httpWrite, conn, keepAlive);

                    try {
                        await server.handler(req, res);
                    } catch (e) {
                        if (typeof e === 'object' && e && e.message) {
                            res.statusCode = 500;
                            res.json({ error: String(e.message) });
                        }
                    }

                    if (!keepAlive) break;
                    /* next request on this socket: only the idle gap counts */
                    deadline = Date.now() + KEEPALIVE_IDLE_MS;
                }

                native.httpClose(conn);
            }
        },
    };
    return server;
}

export default { createServer };
