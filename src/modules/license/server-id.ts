import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import { execFileSync } from 'child_process';
import { b32encode } from './license-crypto';

/**
 * The server ID a license key can be bound to (ES-1058).
 * It comes from the operating system's own machine identifier (Windows MachineGuid, Linux /etc/machine-id,
 * macOS IOPlatformUUID), hashed, so the raw identifier never leaves the server. It is the same no matter which
 * frontend PC asks, survives reboots and hardware swaps, and changes only when the operating system is reinstalled.
 * Shown as XXXXX-XXXXX; inside a key it is the 10 characters without the dash.
 */
let cached: string | null = null;

function rawMachineIdentifier(): string {
  try {
    if (process.platform === 'win32') {
      const out = execFileSync('reg', ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid'], { encoding: 'utf8', windowsHide: true });
      const m = out.match(/MachineGuid\s+REG_SZ\s+([0-9a-fA-F-]{8,})/);
      if (m) return m[1].toLowerCase();
    } else if (process.platform === 'darwin') {
      const out = execFileSync('ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'], { encoding: 'utf8' });
      const m = out.match(/"IOPlatformUUID"\s*=\s*"([^"]+)"/);
      if (m) return m[1].toLowerCase();
    } else {
      for (const f of ['/etc/machine-id', '/var/lib/dbus/machine-id']) {
        if (fs.existsSync(f)) {
          const v = fs.readFileSync(f, 'utf8').trim();
          if (v) return v.toLowerCase();
        }
      }
    }
  } catch {
    /* fall through to the weaker fallback */
  }
  // Last resort: host name and platform. Weaker (a renamed PC changes it), but never empty.
  return `fallback:${os.hostname().toLowerCase()}:${os.platform()}:${os.arch()}`;
}

/** 10 characters, A-Z and 2-7 (never contains 0, so it can not collide with NO_SERVER). */
export function getServerId(): string {
  if (!cached) {
    const digest = crypto.createHash('sha256').update(`PWT-SERVER|${rawMachineIdentifier()}`).digest();
    cached = b32encode(digest).slice(0, 10);
  }
  return cached;
}

export function formatServerId(id: string): string {
  return `${id.slice(0, 5)}-${id.slice(5, 10)}`;
}

/** Pasted or typed server ID (with or without the dash, any case) to the 10-character form, or null if malformed. */
export function normalizeServerId(input: string): string | null {
  const s = (input || '').replace(/[\s-]/g, '').toUpperCase();
  return /^[A-Z2-7]{10}$/.test(s) ? s : null;
}
