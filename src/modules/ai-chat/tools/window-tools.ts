import { Injectable, OnModuleInit } from '@nestjs/common';
import { MENU_ACTION_MAP, RIGHTS_WITHOUT_WINDOW } from '../../auth/menu-action-map';
import { KovaNeedsInput, KovaTool } from './kova-tool.types';
import { KovaToolRegistry } from './kova-tool-registry.service';

const STOP = new Set(['the', 'an', 'of', 'to', 'for', 'open', 'show', 'go', 'window', 'screen', 'page', 'me', 'please', 'my', 'and', 'in']);
const words = (s: string): string[] => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').split(' ').filter((w) => w.length > 1 && !STOP.has(w));
const stem = (w: string): string => (w.endsWith('ies') ? `${w.slice(0, -3)}y` : w.replace(/(es|s)$/, ''));

/**
 * Finds the windows that match what the person asked for, from the same list the menu and the rights screen use
 * (MENU_ACTION_MAP), and only those the person may open. It does not open anything itself: it hands back the window names
 * and the screen shows an Open button for each, so the click is always the person's own. It reads no business data. ES-1183.
 */
export function matchWindows(query: string, allowed: string[] | null, limit = 5): Array<{ action: string; title: string }> {
  const q = words(query).map(stem);
  if (!q.length) return [];
  const scored = MENU_ACTION_MAP
    .filter((e) => !RIGHTS_WITHOUT_WINDOW.has(e.action) && (allowed === null || allowed.includes(e.action)))
    .map((e) => {
      const tw = words(`${e.title} ${e.action.replace(/_/g, ' ')}`).map(stem);
      const hit = q.filter((w) => tw.some((t) => t === w || (w.length > 3 && t.length > 3 && (t.startsWith(w) || w.startsWith(t))))).length;
      // every asked word found ranks above a partial match; a shorter title (more exact) wins ties
      return { e, score: hit === 0 ? 0 : hit / q.length + hit / (tw.length + 1) / 10 };
    })
    .filter((x) => x.score >= 0.5)
    .sort((a, b) => b.score - a.score || a.e.title.length - b.e.title.length);
  const seen = new Set<string>();
  const out: Array<{ action: string; title: string }> = [];
  for (const { e } of scored) {
    if (seen.has(e.title)) continue;
    seen.add(e.title);
    out.push({ action: e.action, title: e.title });
    if (out.length >= limit) break;
  }
  return out;
}

@Injectable()
export class KovaWindowTools implements OnModuleInit {
  constructor(private readonly registry: KovaToolRegistry) {}

  onModuleInit(): void {
    this.registry.register(this.openWindow());
  }

  openWindow(): KovaTool {
    return {
      name: 'open_window',
      group: 'help',
      description: 'Open an application window or screen by its name. Use ONLY when the person says open, go to, take me to or launch a window (for example: open Member Master, take me to Day End, go to Loan Repayment). "Take me to X" and "go to X" always mean open the window X. Not for looking up data.',
      parameters: { windowName: { type: 'string', description: 'the name of the window as the person said it', minLength: 2, maxLength: 60, fromUserText: true } },
      required: ['windowName'],
      requiredActions: [],
      readOnly: true,
      source: { service: 'MENU_ACTION_MAP', method: 'matchWindows', http: 'GET' },
      run: async (args, ctx) => {
        const found = matchWindows(String(args.windowName), ctx.allowed ?? null);
        if (!found.length) throw new KovaNeedsInput('windowName', `I could not find a window you can open that matches "${args.windowName}". Which window do you mean?`);
        return {
          title: found.length === 1 ? `Open ${found[0].title}` : `Windows matching "${args.windowName}"`,
          summary: found.length === 1 ? 'Press the button to open it.' : 'Press the window you want to open.',
          columns: [{ key: 'window', label: 'Window' }],
          rows: found.map((f) => ({ window: f.title })),
          openActions: found,
        };
      },
    };
  }
}
