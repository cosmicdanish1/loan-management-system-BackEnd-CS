/**
 * Ready-made diagrams for the help chat. A small local model cannot be trusted to draw a correct diagram, so when
 * someone asks for one we answer from this checked list (instant, no model, no keys). Windows and steps come from the
 * application's own documentation (docs/final-documentation). Add a topic by adding one entry.
 */
export interface KovaDiagram {
  id: string;
  /** every group must match (any word of the group) in the question */
  topic: RegExp[];
  title: string;
  intro: string;
  mermaid: string;
  outro: string;
  /** the documentation the steps come from, shown as the proof under the answer */
  source: { title: string; heading: string };
}

export const KOVA_DIAGRAMS: KovaDiagram[] = [
  {
    id: 'loan-sanction',
    topic: [/\b(loan|loans|lone)\b/i, /\b(sanction|senction|sanctioned|approve|approval|approved|get|lifecycle|process|steps?|disburse\w*)\b/i],
    title: 'How a loan is sanctioned and paid out',
    intro: '📊 **How a loan goes from application to payment**',
    mermaid: [
      'flowchart TD',
      '  A["1. Loan Application: member, amount and surety are entered"] --> B["2. Loan Sanction: the loan is sanctioned"]',
      '  B --> C["3. Loan Payment: cash or bank is chosen and deductions are shown"]',
      '  C --> D["4. Pass Transactions: the voucher is passed and posted"]',
      '  D --> E["✅ Loan is live and repayments start"]',
    ].join('\n'),
    source: { title: 'Loan Application documentation', heading: 'Sanction, Disbursement and Pass Transactions' },
    outro: '1. **Loan Application**: enter the member, the amount and the surety.\n2. **Loan Sanction**: the application is sanctioned.\n3. **Loan Payment**: choose cash or bank; any share or RD deduction is shown before you save.\n4. **Pass Transactions**: the payment voucher is passed. Only after this is the money posted. 💡',
  },
  {
    id: 'passbook-print',
    topic: [/\b(passbook|pass book)\b/i, /\b(print|printing|template|parameter|setting)\b/i],
    title: 'How to print a passbook',
    intro: '📊 **How to print a passbook**',
    mermaid: [
      'flowchart TD',
      '  A["Reports menu: Pass Book Printing"] --> B["Enter the member number and choose Deposit or Loan Passbook"]',
      '  B --> C["Search: the pending transactions are shown"]',
      '  C --> D["New passbook: Print first page"]',
      '  C --> E["Print details: only the pending transactions"]',
      '  D --> F["Print Preview: check the page, choose the printer, Print"]',
      '  E --> F',
    ].join('\n'),
    source: { title: 'Staff Guide: Passbook', heading: 'How to print a passbook' },
    outro: 'Open **Reports** > **Pass Book Printing**, enter the member number, choose the passbook type and click **Search**. Use **Print first page** for a new passbook and **Print details** for the pending transactions, then check the preview and click **Print**.',
  },
];

const ASKS_FOR_DIAGRAM = /\b(di?a?gr?a?m\w*|digram|flow\s?-?chart|flow\s?-?diagram|flow|picture|visual)\b/i;

const block = (d: KovaDiagram): string => `${d.intro}\n\n\`\`\`mermaid\n${d.mermaid}\n\`\`\`\n\n${d.outro}`;

/** A ready-made answer when the question asks for a diagram, otherwise null (the model answers as usual). */
export function curatedDiagramAnswer(question: string): { text: string; sources: Array<{ title: string; heading: string }> } | null {
  const q = String(question || '');
  if (!ASKS_FOR_DIAGRAM.test(q)) return null;
  const hit = KOVA_DIAGRAMS.find((d) => d.topic.every((group) => group.test(q)));
  if (hit) return { text: block(hit), sources: [hit.source] };
  const list = KOVA_DIAGRAMS.map((d) => `- ${d.title}`).join('\n');
  return { sources: KOVA_DIAGRAMS.map((d) => d.source), text: `📊 I can draw these now. Ask for one by name, for example "diagram of how a loan is sanctioned":\n\n${list}\n\nFor other questions I answer in words.` };
}

/**
 * Ready-made checklists (tick boxes on screen). Same rule as the diagrams: the steps come from the application's own
 * documentation, never from the model.
 */
export interface KovaChecklist {
  id: string;
  topic: RegExp[];
  title: string;
  items: string[];
  source: { title: string; heading: string };
}

export const KOVA_CHECKLISTS: KovaChecklist[] = [
  {
    id: 'day-end',
    topic: [/\bday[\s-]?end\b|\bclose the day\b|\bclosing the day\b/i],
    title: 'Day-End closing',
    items: [
      'Open **Day-End** and read the Opening, Credit, Debit and Closing figures and the System Verification panel.',
      'Pass every voucher of the day that is still unpassed (**Pass Transactions**).',
      'Approve or settle every loan application that is still pending.',
      'Click **Close Day**.',
      'Confirm or change the next working date, then **OK**.',
      'Wait for the run to finish (validation, report, backup, clean-up; usually 15 to 35 seconds).',
      'Refresh the screen and check that the next day is open for entries.',
    ],
    source: { title: 'Day-End documentation', heading: 'Step-by-step user guide' },
  },
  {
    id: 'loan-sanction',
    topic: [/\b(loan|loans|lone)\b/i],
    title: 'From loan application to payment',
    items: [
      '**Loan Application**: enter the member, the amount and the surety.',
      '**Loan Sanction**: sanction the application.',
      '**Loan Payment**: choose cash or bank and check the share or RD deduction shown.',
      '**Pass Transactions**: pass the payment voucher. The money is posted only after this.',
    ],
    source: { title: 'Loan Application documentation', heading: 'Sanction, Disbursement and Pass Transactions' },
  },
  {
    id: 'passbook-print',
    topic: [/\b(passbook|pass book)\b/i],
    title: 'Printing a passbook',
    items: [
      'Open **Reports** > **Pass Book Printing**.',
      'Enter the member number, choose **Deposit Passbook** or **Loan Passbook** and click **Search**.',
      'For a new passbook only: click **Print first page** to print the member details.',
      'Click **Print details** to print the transactions that are still pending.',
      'In the **Print Preview**, check the page, choose the printer and click **Print**.',
      'If there is more than one page, flip the passbook when asked and click **Continue printing**.',
    ],
    source: { title: 'Staff Guide: Passbook', heading: 'How to print a passbook' },
  },
];

const ASKS_FOR_CHECKLIST = /\b(check\s?-?list|checklist|to-?do list|tick list)\b/i;

/** A ready-made checklist when the question asks for one, otherwise null. Checked before the diagrams. */
export function curatedChecklistAnswer(question: string): { text: string; sources: Array<{ title: string; heading: string }> } | null {
  const q = String(question || '');
  if (!ASKS_FOR_CHECKLIST.test(q)) return null;
  const hit = KOVA_CHECKLISTS.find((c) => c.topic.every((g) => g.test(q)));
  if (hit) return { text: `✅ **${hit.title}**\n\n${hit.items.map((i) => `- [ ] ${i}`).join('\n')}`, sources: [hit.source] };
  const list = KOVA_CHECKLISTS.map((c) => `- ${c.title}`).join('\n');
  return { sources: KOVA_CHECKLISTS.map((c) => c.source), text: `✅ I have these checklists. Ask for one by name, for example "checklist for day end":\n\n${list}` };
}
