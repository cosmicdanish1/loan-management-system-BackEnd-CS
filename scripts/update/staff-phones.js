'use strict';
// ES-1254: switches the staff phone connection of this server on or off: the .env setting and the Windows firewall together.
//   node scripts/update/staff-phones.js on | off | keep [--no-restart]        (as administrator)
// "keep" leaves the setting as it is and only puts the firewall right: used when the installer runs over an existing server.
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { parseEnv } = require('./env-file');

const SETTING = 'STAFF_APP_HTTPS_ENABLED';
const RULES = { connection: 'Fibe Staff Phones', discovery: 'Fibe Staff Phones (find server)' };

/** Changes one line and nothing else in the file. */
function setSetting(text, name, value) {
    const line = new RegExp(`^[ \\t]*${name}[ \\t]*=[^\\r\\n]*`, 'gm');
    if (line.test(text)) return text.replace(line, `${name}=${value}`);
    const eol = text.includes('\r\n') ? '\r\n' : '\n';
    return `${text}${text === '' || text.endsWith('\n') ? '' : eol}${name}=${value}${eol}`;
}

/** Private networks only: on a network marked "public" in Windows the phones stay locked out. */
function firewallCommands(on, port) {
    const remove = Object.values(RULES).map((name) => ['advfirewall', 'firewall', 'delete', 'rule', `name=${name}`]);
    if (!on) return remove;
    const allow = (name, protocol, localport) => ['advfirewall', 'firewall', 'add', 'rule', `name=${name}`, 'dir=in', 'action=allow', `protocol=${protocol}`, `localport=${localport}`, 'profile=private'];
    return [...remove, allow(RULES.connection, 'TCP', port), allow(RULES.discovery, 'UDP', 5353)];
}

function run(mode, { root, exec, restart }) {
    if (!['on', 'off', 'keep'].includes(mode)) throw new Error('Use: staff-phones on | off');
    const file = path.join(root, '.env');
    if (!fs.existsSync(file)) throw new Error(`The settings file is missing: ${file}`);
    const text = fs.readFileSync(file, 'latin1'); // latin1 keeps every byte of the file as it is
    const env = parseEnv(text);
    const on = mode === 'keep' ? String(env[SETTING]).toLowerCase() === 'true' : mode === 'on';
    const port = Number(env.STAFF_APP_HTTPS_PORT || 3443);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('STAFF_APP_HTTPS_PORT in .env is not a port number.');

    for (const args of firewallCommands(on, port)) {
        // "delete" fails when there is no such rule yet, which is fine
        if (exec('netsh', args) !== 0 && args[2] === 'add') throw new Error('The Windows firewall could not be changed. Run this as administrator.');
    }
    if (mode !== 'keep') {
        const next = setSetting(text, SETTING, String(on));
        if (next !== text) fs.writeFileSync(file, next, 'latin1');
    }
    if (restart && exec(path.join(root, 'tools', 'nssm.exe'), ['restart', 'FibeBackend']) !== 0) {
        throw new Error('The setting is saved, but the service FibeBackend could not be restarted. Restart it in Windows Services.');
    }
    return on;
}

module.exports = { setSetting, firewallCommands, run, RULES };

if (require.main === module) {
    try {
        const on = run(process.argv[2], {
            root: path.resolve(__dirname, '..', '..'),
            restart: !process.argv.includes('--no-restart'),
            exec: (cmd, args) => spawnSync(cmd, args, { stdio: 'ignore', windowsHide: true }).status,
        });
        console.log(`Staff phones are ${on ? 'ON' : 'OFF'}.`);
    } catch (e) {
        console.error(`[ERROR] ${e.message}`);
        process.exit(1);
    }
}
