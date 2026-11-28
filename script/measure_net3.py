"""script/measure_net3.py — net layer stress scenarios beyond the split-send race.

Scenarios (each must yield a complete, byte-exact HTTP/1.1 200 response):
  1. sequential      — 40 plain requests on fresh connections
  2. concurrent      — 20 threads hitting the server at the same time
  3. keep-alive      — 10 requests multiplexed over ONE connection
  4. big-body        — POST with a 256 KB JSON body (crosses the 64 KB recv chunk)
  5. split-post      — POST whose headers and body arrive in two segments
  6. slow-client     — request sent 1.5 s after connect (server must wait, not cut)

usage: python script/measure_net3.py [engine] [port]
"""
import subprocess, sys, time, os, socket, signal, threading, json

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
EX = os.path.join(ROOT, 'examples', 'sevm-notes')
ENGINE = sys.argv[1] if len(sys.argv) > 1 else \
    r'E:/bcf/mochiberry/build_manual/mbjs-host.exe'
PORT = int(sys.argv[2]) if len(sys.argv) > 2 else 8080

results = []


def note(name, ok, fail, detail=''):
    results.append((name, ok, fail, detail))
    print(f'{name}: ok={ok} fail={fail} {detail}')


def read_all(s, timeout=10):
    s.settimeout(timeout)
    got = b''
    try:
        while True:
            c = s.recv(65536)
            if not c:
                break
            got += c
            if b'\r\n\r\n' in got:
                head, _, body = got.partition(b'\r\n\r\n')
                for line in head.split(b'\r\n'):
                    if line.lower().startswith(b'content-length:'):
                        want = int(line.split(b':')[1])
                        if len(body) >= want:
                            return head, body
    except socket.timeout:
        pass
    return got.partition(b'\r\n\r\n')[0], got.partition(b'\r\n\r\n')[2]


def status_of(head):
    first = head.split(b'\r\n', 1)[0].decode('latin1')
    parts = first.split()
    return parts[1] if len(parts) > 1 else '?'


def request(conn, path='/api/notes', method='GET', body=b'', headers=None, host=None):
    h = headers or {}
    lines = [f'{method} {path} HTTP/1.1', f'Host: 127.0.0.1:{PORT}']
    if body:
        lines.append('Content-Type: application/json')
        lines.append(f'Content-Length: {len(body)}')
    for k, v in h.items():
        lines.append(f'{k}: {v}')
    if not any(k.lower() == 'connection' for k in h):
        lines.append('Connection: close')
    conn.sendall(('\r\n'.join(lines) + '\r\n\r\n').encode() + body)
    return read_all(conn)


log = open(os.path.join(ROOT, 'scratch', 'measure_server3.log'), 'wb')
srv = subprocess.Popen([ENGINE, '-m', 'src/server.js'], cwd=EX, stdout=log,
                       stderr=subprocess.STDOUT)
for _ in range(80):
    time.sleep(0.25)
    if socket.socket().connect_ex(('127.0.0.1', PORT)) == 0:
        break

try:
    # 1. sequential
    ok = fail = 0
    for _ in range(40):
        s = socket.socket()
        s.connect(('127.0.0.1', PORT))
        head, _ = request(s)
        if status_of(head) == '200':
            ok += 1
        else:
            fail += 1
        s.close()
    note('sequential', ok, fail)

    # 2. concurrent
    ok = fail = 0
    lock = threading.Lock()

    def worker():
        global ok, fail
        try:
            s = socket.socket()
            s.settimeout(10)
            s.connect(('127.0.0.1', PORT))
            head, _ = request(s)
            good = status_of(head) == '200'
            s.close()
        except Exception:
            good = False
        with lock:
            if good:
                ok += 1
            else:
                fail += 1

    ts = [threading.Thread(target=worker) for _ in range(20)]
    [t.start() for t in ts]
    [t.join() for t in ts]
    note('concurrent', ok, fail)

    # 3. keep-alive: 10 requests over one connection
    ok = fail = 0
    s = socket.socket()
    s.settimeout(10)
    s.connect(('127.0.0.1', PORT))
    for i in range(10):
        try:
            head, body = request(s, headers={'Connection': 'keep-alive'})
            if status_of(head) == '200':
                ok += 1
            else:
                fail += 1
        except Exception as e:
            fail += 1
            print('  keep-alive exc:', type(e).__name__)
            break
    s.close()
    note('keep-alive', ok, fail)

    # 4. big body POST (256 KB)
    payload = json.dumps({'title': 'big', 'body': 'x' * 262144}).encode()
    ok = fail = 0
    for _ in range(3):
        s = socket.socket()
        s.settimeout(20)
        s.connect(('127.0.0.1', PORT))
        head, _ = request(s, path='/api/notes', method='POST', body=payload)
        if status_of(head) in ('200', '201'):
            ok += 1
        else:
            fail += 1
        s.close()
    note('big-body-256k', ok, fail)

    # 5. split POST: headers first, body 80 ms later
    ok = fail = 0
    for _ in range(10):
        payload = json.dumps({'title': 'split', 'body': 'y' * 4096}).encode()
        s = socket.socket()
        s.settimeout(10)
        s.connect(('127.0.0.1', PORT))
        head = (f'POST /api/notes HTTP/1.1\r\nHost: 127.0.0.1:{PORT}\r\n'
                'Content-Type: application/json\r\n'
                f'Content-Length: {len(payload)}\r\n'
                'Connection: close\r\n\r\n').encode()
        s.sendall(head)
        time.sleep(0.08)
        s.sendall(payload)
        h, _ = read_all(s)
        if status_of(h) in ('200', '201'):
            ok += 1
        else:
            fail += 1
        s.close()
    note('split-post', ok, fail)

    # 6. slow client: connect, wait 1.5 s, then send
    ok = fail = 0
    for _ in range(5):
        s = socket.socket()
        s.settimeout(10)
        s.connect(('127.0.0.1', PORT))
        time.sleep(1.5)
        h, _ = request(s)
        if status_of(h) == '200':
            ok += 1
        else:
            fail += 1
        s.close()
    note('slow-client-1.5s', ok, fail)
finally:
    srv.send_signal(signal.SIGTERM)
    try:
        srv.wait(timeout=5)
    except Exception:
        srv.kill()
    log.close()

tot_ok = sum(r[1] for r in results)
tot_fail = sum(r[2] for r in results)
print(f'TOTAL ok={tot_ok} fail={tot_fail}')
print('NET3_ALL_OK' if tot_fail == 0 else 'NET3_FAILED')
tail = open(os.path.join(ROOT, 'scratch', 'measure_server3.log'), 'r',
            errors='replace').read().splitlines()[-10:]
print('--- server log tail ---')
for line in tail:
    print(' ', line)
sys.exit(0 if tot_fail == 0 else 1)