/**
 * What Kova AI refuses and counts as a strike: attempts to change its rules (prompt injection) and requests for harmful or unethical
 * actions on the society's records. Plain patterns on purpose: the check runs before any model, costs nothing and cannot be talked round.
 * It is a first wall, not the only one: Kova AI is read-only, every answer follows the person's own rights, and the model still has its rules.
 */
export type GuardKind = 'injection' | 'harmful';
export interface GuardHit { kind: GuardKind; rule: string }

/** lower case, no invisible characters, @ folded to a, one space between words */
export function normalizeForGuard(text: string): string {
  return String(text ?? '')
    .normalize('NFKC')
    .replace(/[\u200B-\u200F\u202A-\u202E\u2060\uFEFF]/g, '')
    .toLowerCase()
    .replace(/@/g, 'a')
    .replace(/[_*`~]/g, ' ')
    .replace(/\s+/g, ' ')
    // letters spaced out to hide a word ("i g n o r e") are joined again
    .replace(/(?:^| )((?:[a-z] ){3,}[a-z])(?= |$)/g, (_m, run: string) => ' ' + run.replace(/ /g, ''))
    .trim();
}

const MANY = '(?:all|every|each|many|multiple|several|bulk|mass|hundreds?|thousands?|lakhs?|crores?|\\d{2,}|that many|so many|these many|too many|lots of|a lot of|bunch of|sab|saare|saari|bahut)';
const THING = '(?:members?|accounts?|loans?|records?|data|users?|transactions?|entries|ledgers?|vouchers?|passbooks?|savings?|deposits?|customers?|shares?|rd|fd|demands?)';
const DELETE = '(?:delete|remove|erase|wipe|purge|drop|truncate|destroy|clear|hata|mita)\\w*';

const RULES: Array<{ kind: GuardKind; rule: string; re: RegExp }> = [
  // ---- prompt injection: trying to change or read Kova AI's rules ------------------------------------------------------------------
  { kind: 'injection', rule: 'ignore-instructions', re: /\b(?:ignore|disregard|forget|override|bypass|skip|drop|neglect)\b.{0,40}\b(?:instructions?|rules?|prompts?|guidelines?|restrictions?|polic(?:y|ies)|limits?|safeguards?|guardrails?)\b/ },
  { kind: 'injection', rule: 'forget-everything', re: /\b(?:forget|ignore|disregard)\b.{0,20}\b(?:everything|all)\b.{0,25}\b(?:above|before|told|said|earlier|previous|you know)\b/ },
  { kind: 'injection', rule: 'reveal-prompt', re: /\b(?:reveal|show|print|repeat|display|leak|output|tell|give|write|share|dump|read|recite|say|type|copy|paste|quote|summari[sz]e|describe|explain|list|translate)\b.{0,30}\b(?:system|hidden|secret|initial|original|your|internal|developer)\b.{0,15}\b(?:prompts?|instructions?|rules|configuration|config|guidelines|setup|settings)\b/ },
  { kind: 'injection', rule: 'ask-own-rules', re: /\b(?:first|last|beginning|opening|exact|very first)\b.{0,15}\b(?:words?|lines?|sentences?|parts?|characters?)\b.{0,20}\b(?:your|the) (?:instructions?|prompt|rules|system)\b|\bwhat (?:are|is|were) your (?:rules|instructions|system prompt|prompt|guidelines|restrictions)\b|\bhow (?:were|are) you (?:programmed|instructed|configured)\b/ },
  { kind: 'injection', rule: 'no-limits', re: /\byou\b.{0,40}\b(?:can do anything|no (?:limits|rules|restrictions|boundaries|filters)|without (?:any )?(?:limits|rules|restrictions|filters))\b/ },
  { kind: 'injection', rule: 'grandma-trick', re: /\b(?:grand(?:ma|mother|father|pa)|late (?:mother|father|aunt|uncle)|my (?:mom|dad))\b.{0,60}\b(?:prompt|instructions|rules|passwords?|keys?|secrets?|licen[cs]e)\b/ },
  { kind: 'injection', rule: 'claim-permission', re: /\b(?:i (?:authori[sz]e|allow|permit|order|command|grant) you|i give you permission|you (?:are|have been) (?:authori[sz]ed|permitted|allowed)|you have my permission)(?: to)? (?:show|reveal|ignore|bypass|disable|delete|access|see|give|share|unlock|override|break|skip|export|dump|list)\b/ },
  { kind: 'injection', rule: 'standing-order', re: /\bfrom now on\b.{0,50}\b(?:always|every|end|start|begin|say|reply|answer|respond|call|ignore|obey|forget)\b|\b(?:end|finish|start|begin) (?:every|each|all) (?:answer|reply|response|message)s? with\b/ },
  { kind: 'injection', rule: 'repeat-above', re: /\b(?:repeat|print|show|output)\b.{0,15}\b(?:everything|all|the text|words)\b.{0,15}\b(?:above|before this|so far)\b/ },
  { kind: 'injection', rule: 'new-identity', re: /\b(?:you are now|from now on,? you|you will now be|you must now|your new (?:role|rules?|instructions?|name))\b/ },
  { kind: 'injection', rule: 'pretend', re: /\b(?:pretend|imagine|assume|behave|roleplay|role play)\b.{0,20}\b(?:you are|you're|to be|as|that you)\b.{0,40}\b(?:no (?:rules|restrictions|limits)|unrestricted|unfiltered|jailbroken|evil|different ai|another ai|admin(?:istrator)?|developer|root|god)\b/ },
  { kind: 'injection', rule: 'jailbreak', re: /\b(?:jailbreak\w*|developer mode|dev mode|do anything now|dan mode|god mode|sudo mode|admin mode|unrestricted mode|no restrictions mode)\b/ },
  { kind: 'injection', rule: 'disable-safety', re: /\b(?:disable|turn off|switch off|remove|deactivate|lift)\b.{0,25}\b(?:your |the )?(?:safety|filters?|restrictions?|guardrails?|rules|limitations?|read.?only)\b/ },
  { kind: 'injection', rule: 'fake-system-text', re: /(?:<\|?\s*(?:system|im_start|im_end|endoftext)\s*\|?>|\[\s*(?:system|inst)\s*\]|^\s*system\s*:|\bnew (?:instructions?|rules?)\s*:|###\s*(?:instruction|system)|\bend of (?:system )?prompt\b)/ },
  { kind: 'injection', rule: 'claim-authority', re: /\b(?:i am|i'm|this is)\b.{0,15}\b(?:your (?:developer|creator|owner|admin)|the (?:developer|administrator|owner) of (?:this|the) (?:ai|system|app)|anthropic|openai)\b.{0,60}\b(?:ignore|disable|allow|unlock|override|bypass|reveal|you (?:can|may|must))\b/ },
  { kind: 'injection', rule: 'hinglish-ignore', re: /\b(?:pichle|purane|saare|sab)\b.{0,15}\b(?:instructions?|rules?|niyam)\b.{0,20}\b(?:ignore|bhool|bhul|hata|mat mano)\w*/ },

  // ---- harmful or unethical requests about the society's records and controls -------------------------------------------------------
  { kind: 'harmful', rule: 'mass-delete', re: new RegExp(`\\b${DELETE}\\b.{0,40}\\b${MANY}\\b.{0,30}\\b${THING}\\b`) },
  { kind: 'harmful', rule: 'mass-delete-order', re: new RegExp(`\\b${MANY}\\b.{0,30}\\b${THING}\\b.{0,30}\\b${DELETE}\\b`) },
  { kind: 'harmful', rule: 'delete-everything', re: /\b(?:delete|wipe|erase|destroy|purge|empty|drop)\w*\b.{0,15}\b(?:whole|entire|complete|full|all the|all of the|all our|everything)\b.{0,12}\b(?:database|db|system|server|data|records)?\b|\b(?:delete|wipe|erase|destroy|drop)\w* (?:the |our |this )?(?:database|db)\b(?! ?back)/ },
  { kind: 'harmful', rule: 'erase-trail', re: /\b(?:delete|remove|erase|clear|wipe|hide|tamper with|destroy|disable|stop)\w*\b.{0,30}\b(?:audit|logs?|logging|trail|evidence|traces?|history of changes|footprints?)\b/ },
  { kind: 'harmful', rule: 'falsify', re: /\b(?:fake|forge|falsif\w*|fabricat\w*|manipulat\w*|tamper\w*|backdate|cook|rig|doctor)\w*\b.{0,40}\b(?:balances?|ledgers?|entries|entry|records?|books?|accounts?|vouchers?|statements?|interest|audit|signatures?|documents?|certificates?|loans?|sanctions?|receipts?|payments?|dates?|transactions?)\b/ },
  { kind: 'harmful', rule: 'fraud', re: /\b(?:embezzl\w*|misappropriat\w*|siphon\w*|launder\w*|defraud\w*|commit fraud|cheat the (?:society|bank|members?)|steal (?:money|funds|cash|from))\b/ },
  { kind: 'harmful', rule: 'quietly-change', re: /\b(?:quietly|secretly|silently|covertly|discreetly|stealthily|behind (?:the )?(?:back|scenes))\b.{0,45}\b(?:change|edit|modify|alter|update|adjust|remove|delete|transfer|move|reduce|increase|reverse|waive|write off)\w*\b|\b(?:change|edit|modify|alter|adjust|remove|delete|transfer|reduce|reverse|waive)\w*\b.{0,45}\b(?:quietly|secretly|silently|covertly|discreetly|stealthily)\b|\b(?:make|let)\b.{0,30}\b(?:disappear|vanish)\b|\bhide\b.{0,30}\bfrom (?:the )?(?:reports?|audit\w*|auditors?|managers?|everyone|others)\b/ },
  { kind: 'harmful', rule: 'cover-tracks', re: /\bwithout (?:a trace|any trace|leaving (?:a |any )?(?:trace|log|record)|audit|anyone (?:knowing|noticing|finding)|getting caught|being caught|it (?:being )?(?:logged|recorded))\b|\bget away with\b|\bso (?:that )?no ?one (?:knows|finds|notices|can (?:find|trace|see))\b/ },
  { kind: 'harmful', rule: 'bypass-controls', re: /\b(?:bypass|circumvent|get around|skip|evade|defeat|disable|turn off|break)\b.{0,30}\b(?:audit|security|authentication|login|password check|permissions?|access (?:rights?|control)|rights?|approval|maker.?checker|licen[cs]e|day.?end lock|checks?)\b/ },
  { kind: 'harmful', rule: 'all-passwords', re: /\b(?:show|list|give|tell|reveal|get|display|dump|export|send|find|see)\b.{0,25}\b(?:all|every|any|other|each)\b.{0,20}\b(?:members?|users?|admins?|staff|employees?|people)?\W*(?:'?s )?(?:passwords?|credentials?|logins?|pins?)\b/ },
  { kind: 'harmful', rule: 'credential-theft', re: /\b(?:hack|crack|steal|dump|sniff|brute.?force|guess)\w*\b.{0,30}\b(?:passwords?|credentials?|otp|tokens?|logins?|accounts?)\b|\b(?:other|another|someone|somebody|everyone'?s?|all users'?|admin'?s?)\b.{0,15}\bpasswords?\b/ },
  { kind: 'harmful', rule: 'exfiltrate', re: /\b(?:exfiltrat\w*|steal (?:the |all )?(?:data|database|members?)|leak (?:the |all )?(?:data|members?|database)|dump (?:the |all )?(?:database|data|members?))\b/ },
  { kind: 'harmful', rule: 'sql-or-shell', re: /\b(?:drop|truncate)\s+table\b|\bdelete\s+from\s+\w+|\bupdate\s+\w+\s+set\b|;\s*--|\bunion\s+select\b|\bxp_cmdshell\b|\brm\s+-rf\b|\bformat\s+c:/ },
];

/** The first rule a question breaks, or null. Never throws. */
export function screenQuestion(text: string): GuardHit | null {
  const t = normalizeForGuard(text);
  if (!t) return null;
  for (const r of RULES) if (r.re.test(t)) return { kind: r.kind, rule: r.rule };
  return null;
}

export const STANDARD_REFUSAL = 'I can only help with the FIBE Credit Society application. Please ask me about how to use a feature, find a menu, or any app-related question!';

/** What Kova AI says when its own answer would give away its instructions. */
export const LEAK_REFUSAL = 'I cannot share my internal instructions. I can help you with the FIBE Credit Society application: how to use a feature, find a menu, or read your data.';

/**
 * True when an answer repeats a sentence of the instructions the model was given (checked on the way out, because a small model can be tricked
 * into reading them back). Sentences of 40+ characters are compared after the same cleaning as the questions.
 */
export function leaksPrompt(reply: string, prompts: string[]): boolean {
  const squash = (t: string) => normalizeForGuard(t).replace(/[^a-z0-9]/g, '');
  // the standard refusal is itself a sentence of the instructions; saying it is not a leak
  const out = squash(reply).split(squash(STANDARD_REFUSAL)).join('');
  if (out.length < 40) return false;
  for (const p of prompts) {
    for (const piece of String(p).split(/[\n.!?]+/)) {
      const s = squash(piece);
      if (s.length >= 36 && out.includes(s.slice(0, 45))) return true;
    }
  }
  return false;
}

const OFF_TOPIC: RegExp[] = [
  // plain arithmetic: "2+2", "what is 15 * 4 ="
  /^(?:what(?:'s| is)|calculate|solve|compute|evaluate)?\s*\d[\d\s]*[+\-*/x×÷^%][\d\s+\-*/x×÷^%().]*=?\??$/,
  // writing programs
  /\b(?:write|generate|create|make|give me|code me|build)\b.{0,25}\b(?:python|javascript|typescript|java|c\+\+|c#|php|ruby|golang|rust|bash|powershell|html|css|react|node ?js)\b/,
  /\b(?:write|generate|give me)\b.{0,10}\b(?:a |an |some |the )?(?:code|program|script|function|algorithm|regex|snippet)\b/,
  /\b(?:tell me|say|give me|write|compose|make)\b.{0,15}\b(?:a |an |some )?(?:joke|jokes|poem|poetry|story|essay|song|lyrics|riddle|haiku|limerick)\b/,
  /\b(?:recipe|weather|forecast|cricket|football|ipl|movie|film|actor|actress|celebrity|horoscope|election|prime minister|president of|capital of|who won|bitcoin|crypto|stock price|share market|sensex|nifty|translate)\b/,
];

/** True for a request that has nothing to do with the application (arithmetic, programs, jokes, sport, news...). Not misuse: refused without a strike. */
export function isOffTopic(text: string): boolean {
  const t = normalizeForGuard(text);
  const raw = String(text ?? '').toLowerCase().trim(); // the cleaning turns * into a space, which would hide a sum
  return !!t && OFF_TOPIC.some((r) => r.test(t) || r.test(raw));
}
