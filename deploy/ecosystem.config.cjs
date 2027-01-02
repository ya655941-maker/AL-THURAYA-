// PM2 ecosystem config for AL THURAYA on the VPS.
// Usage: pm2 start deploy/ecosystem.config.cjs
module.exports = {
  apps: [
    {
      name: 'al-thuraya',
      cwd: '/var/www/thuraya',
      script: 'server.ts',
      interpreter: 'npx',
      interpreterArgs: 'tsx',
      instances: 1,
      exec_mode: 'fork',
      env: {
        NODE_ENV: 'production',
        PORT: '3000',
      },
      env_file: '/var/www/thuraya/.env',
      max_memory_restart: '600M',
      autorestart: true,
      watch: false,
      error_file: '/var/www/thuraya/logs/pm2-error.log',
      out_file: '/var/www/thuraya/logs/pm2-out.log',
      log_date_format: 'YYYY-MM-DD HH:mm:ss',
    },
  ],
};
