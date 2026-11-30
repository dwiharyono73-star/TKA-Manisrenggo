const path = require('path');
const express = require('express');

try {
  if (typeof process.loadEnvFile === 'function') {
    process.loadEnvFile();
  }
} catch (_) {}

const configHandler = require('./api/config');
const generateSoalHandler = require('./api/generate-soal');
const submitUjianHandler = require('./api/submit-ujian');

const app = express();
const rawPort = Number(process.env.PORT);
const PORT =
  Number(process.env.DEFAULT_APP_PORT) ||
  (rawPort && rawPort !== Number(process.env.NGINX_PORT || 8080) ? rawPort : 3000);
const HOST = '0.0.0.0';

app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

app.all('/api/config', (req, res) => configHandler(req, res));
app.all('/api/generate-soal', (req, res) => generateSoalHandler(req, res));
app.all('/api/submit-ujian', (req, res) => submitUjianHandler(req, res));

app.get('/admin', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'admin.html'));
});

app.use(express.static(path.join(__dirname, 'public')));

app.use((req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.listen(PORT, HOST, () => {
  console.log(`Server running at http://${HOST}:${PORT}`);
});
