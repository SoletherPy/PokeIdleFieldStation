'use strict';

const { once } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const ui = path.join(__dirname, '..', 'electron', 'ui');
const mime = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.png': 'image/png',
};

async function startPreview() {
  const files = new Map();
  for (const folder of ['', 'assets', 'locales', 'modules', 'styles']) {
    const dir = path.join(ui, folder);
    if (!fs.existsSync(dir)) continue;
    for (const file of fs.readdirSync(dir, { withFileTypes: true })) {
      if (file.isFile()) files.set(path.posix.join('/', folder, file.name), path.join(dir, file.name));
    }
  }
  files.set('/', path.join(ui, 'index.html'));
  files.set('/preview-client.js', path.join(__dirname, 'preview-client.js'));
  const server = http.createServer((request, response) => {
    const file = files.get(request.url.split('?')[0]);
    if (!file) {
      response.writeHead(404).end();
      return;
    }
    fs.readFile(file, (error, data) => {
      if (error) {
        response.writeHead(500).end();
        return;
      }
      const ext = path.extname(file);
      response.writeHead(200, { 'Content-Type': mime[ext], 'Cache-Control': 'no-store' });
      if (ext === '.html') {
        const app = '<script defer src="app.js"></script>';
        response.end(data.toString('utf8').replace(app, '<script defer src="preview-client.js"></script>\n  ' + app));
      } else {
        response.end(data);
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, url: `http://127.0.0.1:${server.address().port}/` };
}

if (require.main === module) {
  startPreview().then(({ url }) => console.log(`Open ${url} in your browser. Press Ctrl+C to close the preview.`))
    .catch(error => { console.error(error); process.exitCode = 1; });
}

module.exports = { startPreview };
