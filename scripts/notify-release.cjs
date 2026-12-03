// Posts a release card to Telegram and Discord from the release workflow (.github/workflows/release.yml).
//
//   KIND=Backend|Frontend  VERSION=1.2.3  STATUS=ready|failed  RUN_URL=<actions run url>
//   TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID, [TELEGRAM_TOPIC_ID]   (repository secrets; all optional)
//   DISCORD_WEBHOOK_URL                                          (repository secret; optional)
//
// Release notes come from the same place the release itself uses:
//   Frontend: src/features/onboarding/whatsNew/releaseNotes.json (entry for VERSION)
//   Backend:  the commit messages since the previous backend-v* tag (subject + "- " bullet lines)
// This file is identical in both repositories. It never fails the release: every problem is only logged.
const fs = require('fs');
const { execSync } = require('child_process');

const env = process.env;
const KIND = env.KIND || 'Backend';
const VERSION = env.VERSION || '';
const FAILED = env.STATUS === 'failed';
const RUN_URL = env.RUN_URL || '';
const REPO = env.GITHUB_REPOSITORY || '';

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const sh = (cmd) => { try { return execSync(cmd, { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim(); } catch { return ''; } };

// ───────────── release notes ─────────────
let title = '';
const groups = []; // { label, icon, items[] }

if (KIND === 'Frontend') {
    try {
        const file = 'src/features/onboarding/whatsNew/releaseNotes.json';
        const entry = (JSON.parse(fs.readFileSync(file, 'utf8')).releases || []).find((r) => r.version === VERSION);
        if (entry) {
            title = entry.title || '';
            if (entry.new?.length) groups.push({ label: 'New', icon: '✨', items: entry.new });
            if (entry.improved?.length) groups.push({ label: 'Improved', icon: '🔧', items: entry.improved });
            if (entry.fixed?.length) groups.push({ label: 'Fixed', icon: '🐞', items: entry.fixed });
        }
    } catch { /* fall back to commits below */ }
}

if (groups.length === 0) {
    const prev = sh(`git describe --tags --abbrev=0 --match "${KIND === 'Frontend' ? 'v*' : 'backend-v*'}" "${env.GITHUB_REF_NAME || 'HEAD'}^"`);
    const body = sh(`git log ${prev ? `${prev}..HEAD` : '-n 5'} --no-merges --pretty=format:"@@%s%n%b"`);
    const items = [];
    for (const block of body.split('@@').map((b) => b.trim()).filter(Boolean)) {
        const [subject, ...rest] = block.split('\n');
        const bullets = rest.map((l) => l.trim()).filter((l) => l.startsWith('- ')).map((l) => l.slice(2));
        items.push(subject.replace(/\s*\(v?\d+\.\d+\.\d+\)\s*$/, ''));
        for (const b of bullets) items.push(`   ${b}`);
    }
    if (items.length) groups.push({ label: 'Changes', icon: '📝', items });
}

const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);
const releaseUrl = KIND === 'Frontend'
    ? 'https://github.com/cosmicdanish1/fibe-loan-releases/releases'
    : ''; // the backend releases repo is private: no public link

// ───────────── Telegram card (HTML) ─────────────
function telegramText() {
    const head = FAILED
        ? `❌ <b>${esc(KIND)} release ${esc(VERSION)} FAILED</b>`
        : `🚀 <b>${esc(KIND)} ${esc(VERSION)}</b> is built and waiting to be published`;
    const lines = [head];
    if (title && !FAILED) lines.push(`<i>${esc(title)}</i>`);
    lines.push('');
    if (FAILED) {
        lines.push('The build or the tests failed, so <b>no update was created</b>. Servers and installed apps stay on the previous version.');
        if (RUN_URL) lines.push('', `🔎 ${esc(RUN_URL)}`);
        return lines.join('\n');
    }
    let budget = 3000;
    for (const g of groups) {
        lines.push(`${g.icon} <b>${esc(g.label)}</b>`);
        for (const item of g.items) {
            const l = item.startsWith('   ') ? `   – ${esc(clip(item.trim(), 240))}` : `• ${esc(clip(item, 260))}`;
            if (budget - l.length < 0) { lines.push('…and more in the full release notes.'); budget = -1; break; }
            budget -= l.length; lines.push(l);
        }
        lines.push('');
        if (budget < 0) break;
    }
    lines.push(`<b>Next step</b>  Open the draft release on GitHub and press <b>Publish</b>. ${KIND === 'Frontend' ? 'Installed apps then offer the update.' : 'Servers then see it under Utility → System Update.'}`);
    if (RUN_URL) lines.push(`🔎 ${esc(RUN_URL)}`);
    if (releaseUrl) lines.push(`📦 ${esc(releaseUrl)}`);
    return lines.join('\n');
}

// ───────────── Discord card (embed) ─────────────
function discordBody() {
    const fields = FAILED ? [] : groups.map((g) => {
        let text = g.items.map((i) => (i.startsWith('   ') ? `   – ${clip(i.trim(), 200)}` : `• ${clip(i, 220)}`)).join('\n');
        if (text.length > 1000) text = `${text.slice(0, 990).trimEnd()}\n…and more`;
        return { name: `${g.icon} ${g.label}`, value: text || '—' };
    });
    return {
        username: 'Espat Releases',
        allowed_mentions: { parse: [] },
        embeds: [{
            title: FAILED ? `❌ ${KIND} release ${VERSION} failed` : `🚀 ${KIND} ${VERSION} is built`,
            description: FAILED
                ? 'The build or the tests failed, so **no update was created**. Servers and installed apps stay on the previous version.'
                : `${title ? `*${title}*\n\n` : ''}Open the draft release on GitHub and press **Publish** so ${KIND === 'Frontend' ? 'installed apps' : 'servers'} can update.`,
            color: FAILED ? 0xef4444 : 0x22c55e,
            fields,
            footer: { text: `Espat Society · ${REPO || KIND}` },
            timestamp: new Date().toISOString(),
            ...(RUN_URL ? { url: RUN_URL } : {}),
        }],
    };
}

async function post(name, url, body) {
    try {
        const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(15000) });
        console.log(`${name}: ${res.ok ? 'sent' : `HTTP ${res.status} ${(await res.text()).slice(0, 200)}`}`);
    } catch (e) { console.log(`${name}: not sent (${e.cause?.code || e.message})`); }
}

(async () => {
    if (!VERSION) { console.log('No VERSION: nothing to announce.'); return; }
    if (env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID) {
        const topic = Number(env.TELEGRAM_TOPIC_ID);
        await post('Telegram', `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
            chat_id: env.TELEGRAM_CHAT_ID,
            ...(Number.isInteger(topic) && topic > 0 ? { message_thread_id: topic } : {}),
            text: telegramText().slice(0, 4000),
            parse_mode: 'HTML',
            disable_web_page_preview: true,
        });
    } else console.log('Telegram: secrets not set, skipped.');
    if (/^https:\/\/(?:discord|discordapp)\.com\/api\/webhooks\//.test(env.DISCORD_WEBHOOK_URL || '')) {
        await post('Discord', env.DISCORD_WEBHOOK_URL, discordBody());
    } else console.log('Discord: webhook secret not set, skipped.');
})();
