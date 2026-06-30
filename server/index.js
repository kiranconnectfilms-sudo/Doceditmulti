'use strict';

require('dotenv').config();

const express = require('express');
const path = require('path');

const editRoute = require('./routes/edit');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json());
app.use(express.static(path.join(__dirname, '..', 'public')));

app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    aiConfigured: Boolean(process.env.ANTHROPIC_API_KEY),
  });
});

app.use('/api', editRoute);

app.use((err, req, res, next) => {
  if (err && err.code === 'LIMIT_FILE_SIZE') {
    return res.status(413).json({ error: `File is too large. Max size is ${process.env.MAX_UPLOAD_MB || 25}MB.` });
  }
  console.error(err);
  res.status(500).json({ error: 'Unexpected server error.' });
});

app.listen(PORT, () => {
  const keySet = Boolean(process.env.ANTHROPIC_API_KEY);
  console.log(`\n  AI Document Editor running at http://localhost:${PORT}`);
  if (!keySet) {
    console.log('\n  WARNING: ANTHROPIC_API_KEY is not set.');
    console.log('  Copy .env.example to .env and add your key, then restart:');
    console.log('    cp .env.example .env');
    console.log('  Get a key at https://console.anthropic.com/settings/keys\n');
  } else {
    console.log('  AI features ready.\n');
  }
});
