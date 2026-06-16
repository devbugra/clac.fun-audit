// PM2 process file for the clac.fun lottery keeper.
// Usage:
//   cp deploy/keeper.env.example .env.keeper   # fill in real secrets, chmod 600
//   pm2 start deploy/ecosystem.config.js
//   pm2 logs clac-keeper
//   pm2 save && pm2 startup           # survive reboots
// Health:  curl -s localhost:8787/health | jq
module.exports = {
  apps: [
    {
      name: 'clac-keeper',
      script: 'pnpm',
      args: 'keeper',
      cwd: __dirname + '/..',
      autorestart: true,
      max_restarts: 50,
      restart_delay: 5000,
      // Load secrets from a file you keep OUT of git (chmod 600).
      env_file: '.env.keeper',
      // Restart if memory leaks; the keeper is tiny.
      max_memory_restart: '300M',
    },
  ],
}
