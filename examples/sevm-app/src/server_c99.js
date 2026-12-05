const cmcMalloc = ffi("msvcrt.dll", "malloc", "ptr(u64)");
const cmcMemcpy = ffi("msvcrt.dll", "memcpy", "ptr(ptr,ptr,u64)");
const cmcMemset = ffi("msvcrt.dll", "memset", "ptr(ptr,i32,u64)");
const cmcStrlen = ffi("msvcrt.dll", "strlen", "u64(str)");
const cFopen = ffi("msvcrt.dll", "fopen", "handle(str,str)");
const cFseek = ffi("msvcrt.dll", "fseek", "i32(handle,i64,i32)");
const cFtell = ffi("msvcrt.dll", "ftell", "i64(handle)");
const cFread = ffi("msvcrt.dll", "fread", "u64(handle,u64,u64,handle)");
const cFclose = ffi("msvcrt.dll", "fclose", "i32(handle)");
const cGetModuleFileName = ffi("kernel32.dll", "GetModuleFileNameA", "i64(handle,str,u64)");
const cSleep = ffi("kernel32.dll", "Sleep", "void(u32)");
const cSqrt = ffi("msvcrt.dll", "sqrt", "f64(f64)");
const wsaStartup = ffi("ws2_32.dll", "WSAStartup", "i32(u16,ptr)");
const skt = ffi("ws2_32.dll", "socket", "i32(i32,i32,i32)");
const sktBind = ffi("ws2_32.dll", "bind", "i32(i32,ptr,i32)");
const sktListen = ffi("ws2_32.dll", "listen", "i32(i32,i32)");
const sktAccept = ffi("ws2_32.dll", "accept", "i32(i32,ptr,ptr)");
const sktRecv = ffi("ws2_32.dll", "recv", "i32(i32,ptr,i32,i32)");
const sktSend = ffi("ws2_32.dll", "send", "i32(i32,ptr,i32,i32)");
const sktClose = ffi("ws2_32.dll", "closesocket", "i32(i32)");

function readFile(path) {
    const f = cFopen(path, "rb");
    if (!f) return null;
    cFseek(f, 0, 2);
    const n = cFtell(f);
    cFseek(f, 0, 0);
    const buf = cmcMalloc(n + 1);
    cmcMemset(buf, 0, n + 1);
    cFread(buf, 1, n, f);
    cFclose(f);
    return String(buf);
}

function asset(name, fallback) {
    let data = readFile("public/" + name);
    if (!data) data = readFile("examples/sevm-app/public/" + name);
    if (!data) {
        const b = cmcMalloc(1024);
        cmcMemset(b, 0, 1024);
        cGetModuleFileName(0, b, 1024);
        const exe = String(b);
        const slash = Number(exe.lastIndexOf("\\"));
        const dir = exe.substring(0, slash);
        data = readFile(dir + "/../examples/sevm-app/public/" + name);
    }
    if (!data) data = fallback;
    return String(data);
}

const wsa = cmcMalloc(512);
cmcMemset(wsa, 0, 512);
const started = wsaStartup(514, wsa);
const addr = cmcMalloc(16);
const addrBytes = "\x02\x00\x0b\xb8\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00";
cmcMemcpy(addr, addrBytes, 16);
const lenbuf = cmcMalloc(4);
const lenBytes = "\x10\x00\x00\x00";
cmcMemcpy(lenbuf, lenBytes, 4);
const fd = skt(2, 1, 0);
const bound = sktBind(fd, addr, 16);
const listening = sktListen(fd, 8);
let items = "[{\"id\":1,\"title\":\"Brew coffee for the RPi cluster\",\"done\":0},{\"id\":2,\"title\":\"Ship SEVM to GitHub\",\"done\":1},{\"id\":3,\"title\":\"Measure engine size < 1 MB\",\"done\":1}]";
console.log("sevm_c99 startup", started, "bind", bound, "listen", listening);
console.log("sevm_c99 listening http://127.0.0.1:3000/");

while (1) {
    const client = sktAccept(fd, addr, lenbuf);
    if (client < 0) {
        cSleep(10);
        continue;
    }
    const buf = cmcMalloc(8192);
    cmcMemset(buf, 0, 8192);
    const got = sktRecv(client, buf, 8191, 0);
    const req = String(buf);
    const eol = req.indexOf("\r\n");
    const line = req.substring(0, eol);
    const parts = line.split(" ");
    const method = parts[0];
    const target = parts[1];
    let route = target;
    let q = "";
    const qm = target.indexOf("?");
    if (qm >= 0) {
        route = target.substring(0, qm);
        if (target.indexOf("?q=") >= 0) q = target.substring(qm + 3);
        if (target.indexOf("?v=") >= 0) q = target.substring(qm + 3);
        if (target.indexOf("&q=") >= 0) q = target.substring(target.indexOf("&q=") + 3);
        if (target.indexOf("&v=") >= 0) q = target.substring(target.indexOf("&v=") + 3);
    }
    let status = "200 OK";
    let ctype = "application/json";
    let body = "";
    if (route == "/") {
        ctype = "text/html; charset=utf-8";
        body = asset("index.html", "");
    } else if (route == "/vue.global.prod.js") {
        ctype = "application/javascript";
        body = asset("vue.global.prod.js", "");
    } else if (route == "/api/health") {
        body = "{\"ok\":true,\"engine\":\"MochiBerry\",\"sqlite\":\"3.50.4\",\"requested\":\"" + target + "\"}";
    } else if (route == "/api/dynalib/float") {
        const v = Number(q);
        if (v == 0) body = "{\"fn\":\"msvcrt!sqrt\",\"arg\":0,\"result\":0}";
        else body = "{\"fn\":\"msvcrt!sqrt\",\"arg\":" + v + ",\"result\":" + cSqrt(v) + "}";
    } else if (route == "/api/items" && method == "POST") {
        let title = "untitled";
        const sep = req.indexOf("\r\n\r\n");
        if (sep >= 0) {
            const payload = req.substring(sep + 4);
            const tp = payload.indexOf("\"title\":\"");
            if (tp >= 0) {
                const rest = payload.substring(tp + 9);
                const ep = rest.indexOf("\"");
                if (ep > 0) title = rest.substring(0, ep);
            }
        }
        items = items.substring(0, items.length - 1) + ",{\"id\":4,\"title\":\"" + title + "\",\"done\":0}]";
        status = "201 Created";
        body = "{\"ok\":true,\"title\":\"" + title + "\"}";
    } else if (route == "/api/items") {
        body = "{\"count\":3,\"items\":" + items + "}";
    } else {
        status = "404 Not Found";
        body = "{\"error\":\"Not Found\",\"path\":\"" + route + "\"}";
    }
    const header = "HTTP/1.1 " + status + "\r\nContent-Type: " + ctype + "\r\nContent-Length: " + cmcStrlen(body) + "\r\nConnection: close\r\n\r\n";
    sktSend(client, header, cmcStrlen(header), 0);
    sktSend(client, body, cmcStrlen(body), 0);
    console.log("sevm_c99 served", got, method, route);
    sktClose(client);
}
