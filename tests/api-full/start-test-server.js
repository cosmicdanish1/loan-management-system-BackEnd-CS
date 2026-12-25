const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const BACKEND = path.join(__dirname, '../..');
const SBX = path.join(__dirname, 'results', 'sbx');
fs.mkdirSync(path.join(SBX, 'backups'), { recursive: true });
const base = require(BACKEND + '/node_modules/dotenv').parse(fs.readFileSync(BACKEND + '/.env'));
const DB = 'EMP_APITest_1225';
fs.writeFileSync(path.join(SBX, 'db-config.json'), JSON.stringify({ host: 'localhost', port: 5432, database: DB, username: base.DB_USERNAME, password: base.DB_PASSWORD, logging: false }));
const env = {
  ...process.env, ...base,
  PORT: '3011', NODE_ENV: 'development', SWAGGER_ENABLED: 'true',
  DB_DATABASE: DB, DB_CONFIG_PATH: path.join(SBX, 'db-config.json'),
  BACKUP_PATH: path.join(SBX, 'backups'), BACKUP_DIR: path.join(SBX, 'backups'), BACKUP_ALLOWED_DESTINATIONS: path.join(SBX, 'backups'),
  LOG_FILE_PATH: path.join(SBX, 'logs'), KOVA_AI_DIR: path.join(SBX, 'kova'),
  FIBE_INSTALL_DIR: SBX, FIBE_SERVICE_NAME: 'FibeApiTestNoService',
  STAFF_APP_HTTPS_ENABLED: 'false', STAFF_APP_ANNOUNCE: 'false', ALERTS_ENABLED: 'false', ALERT_STARTUP: 'false',
  THROTTLE_LIMIT: '1000000', MOBILE_THROTTLE_LIMIT: '1000000',
  SMTP_HOST: '', SMTP_USER: '', SMTP_PASS: '', MSG91_AUTH_KEY: '', WHATSAPP_API_KEY: '',
  TELEGRAM_BOT_TOKEN: '', TELEGRAM_CHAT_ID: '', DISCORD_WEBHOOK_URL: '', JIRA_API_TOKEN: '', JIRA_EMAIL: '',
  UPDATE_REPO_TOKEN: '', GEMINI_API_KEYS: '', GROQ_API_KEY: '', TOGETHER_API_KEY: '',
};
const child = spawn(process.execPath, ['-r', path.join(__dirname, 'netguard.js'), path.join(BACKEND, 'dist-apitest', 'main.js')], { cwd: SBX, env, stdio: 'inherit' });
child.on('exit', (c) => process.exit(c ?? 1));
