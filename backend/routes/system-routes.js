const path = require('path');

function registerSystemRoutes(app, { express, databaseClient, frontendRoot, authenticateToken, requireDirector, checkReadiness }) {
  app.get('/api/health', (_req, res) => {
    res.json({
      status: 'API is running',
      database: databaseClient,
      timestamp: new Date().toISOString()
    });
  });

  app.get('/api/ready', async (_req, res) => {
    const deployedSha = process.env.APP_COMMIT_SHA || process.env.VERCEL_GIT_COMMIT_SHA || '';
    const commit = /^[0-9a-f]{40}$/i.test(deployedSha) ? deployedSha : null;
    try {
      const ready = await checkReadiness();
      return res.status(ready ? 200 : 503).json({ ready, commit });
    } catch {
      return res.status(503).json({ ready: false, commit });
    }
  });

  const requireDirectorAsset = [authenticateToken, requireDirector].filter(Boolean);
  if (requireDirectorAsset.length === 2) {
    app.get('/src/pages/director-panel.html', ...requireDirectorAsset, (_req, res) => {
      res.sendFile(path.join(frontendRoot, 'src', 'pages', 'director-panel.html'));
    });
    app.get('/src/scripts/director-reports.js', ...requireDirectorAsset, (_req, res) => {
      res.sendFile(path.join(frontendRoot, 'src', 'scripts', 'director-reports.js'));
    });
  }

  app.use('/src', express.static(path.join(frontendRoot, 'src')));
  app.get(['/', '/index.html'], (_req, res) => {
    res.sendFile(path.join(frontendRoot, 'index.html'));
  });
}

module.exports = {
  registerSystemRoutes
};
