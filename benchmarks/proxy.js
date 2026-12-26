// Local unauthenticated forward proxy that adds upstream proxy auth.
// Needed in sandboxes where Chromium cannot do proxy auth itself but
// egress requires an authenticated HTTP proxy (HTTPS_PROXY env).
// Usage: const { startProxy } = require('./proxy'); const { port, close } = await startProxy();
const http = require('http');
const net = require('net');

function startProxy() {
  const upstream = process.env.HTTPS_PROXY || process.env.https_proxy;
  if (!upstream) return Promise.resolve(null);
  const u = new URL(upstream);
  const auth = 'Basic ' + Buffer.from(decodeURIComponent(u.username) + ':' + decodeURIComponent(u.password)).toString('base64');
  const server = http.createServer((req, res) => {
    // plain HTTP forwarding
    const opts = { host: u.hostname, port: u.port, path: req.url, method: req.method,
      headers: { ...req.headers, 'Proxy-Authorization': auth } };
    const up = http.request(opts, (ur) => { res.writeHead(ur.statusCode, ur.headers); ur.pipe(res); });
    up.on('error', () => { res.writeHead(502); res.end(); });
    req.pipe(up);
  });
  server.on('connect', (req, clientSocket, head) => {
    const up = net.connect(Number(u.port), u.hostname, () => {
      up.write(`CONNECT ${req.url} HTTP/1.1\r\nHost: ${req.url}\r\nProxy-Authorization: ${auth}\r\n\r\n`);
      let buf = Buffer.alloc(0);
      const onData = (d) => {
        buf = Buffer.concat([buf, d]);
        const idx = buf.indexOf('\r\n\r\n');
        if (idx === -1) return;
        up.removeListener('data', onData);
        const statusLine = buf.slice(0, idx).toString().split('\r\n')[0];
        if (!/ 200 /.test(statusLine)) { clientSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'); up.end(); return; }
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        const rest = buf.slice(idx + 4);
        if (rest.length) clientSocket.write(rest);
        if (head && head.length) up.write(head);
        up.pipe(clientSocket); clientSocket.pipe(up);
      };
      up.on('data', onData);
    });
    up.on('error', () => clientSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'));
    clientSocket.on('error', () => up.destroy());
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ port: server.address().port, close: () => server.close() }));
  });
}
module.exports = { startProxy };
