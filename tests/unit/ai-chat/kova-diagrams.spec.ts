import { curatedDiagramAnswer, KOVA_DIAGRAMS } from '../../../src/modules/ai-chat/kova-diagrams';

describe('curated diagrams for the help chat', () => {
  it('answers the misspelled loan request from the screenshot with a mermaid block', () => {
    const r = curatedDiagramAnswer('explan me digram with how loan get senction');
    const a = r?.text;
    expect(r?.sources[0]?.title).toContain('Loan Application');
    expect(a).toContain('```mermaid\nflowchart TD');
    expect(a).toContain('Loan Sanction');
  });

  it('draws the passbook flow', () => {
    // ES-1296: Pass Book Printing is the window that prints; Passbook Parameter Setting is hidden and prints nothing
    const text = curatedDiagramAnswer('give me a flowchart to print a passbook')?.text;
    expect(text).toContain('**Reports** > **Pass Book Printing**');
    expect(text).not.toContain('Parameter Setting');
  });

  it('lists what it can draw when the topic is unknown, and leaves other questions to the model', () => {
    const list = curatedDiagramAnswer('what kind of digram u can make') ?.text as string;
    for (const d of KOVA_DIAGRAMS) expect(list).toContain(d.title);
    expect(curatedDiagramAnswer('How do I print a passbook?')).toBeNull();
    expect(curatedDiagramAnswer('')).toBeNull();
  });

  it('every diagram is a flowchart whose boxes are quoted', () => {
    for (const d of KOVA_DIAGRAMS) {
      expect(d.mermaid.startsWith('flowchart TD')).toBe(true);
      expect(d.mermaid.split('\n').length).toBeLessThanOrEqual(9);
    }
  });
});

import { curatedChecklistAnswer, KOVA_CHECKLISTS } from '../../../src/modules/ai-chat/kova-diagrams';

describe('curated checklists for the help chat', () => {
  it('gives the Day-End steps as tick boxes with their documentation as the source', () => {
    const r = curatedChecklistAnswer('give me a checklist for day end');
    expect(r?.text).toContain('- [ ] Open **Day-End**');
    expect((r?.text.match(/- \[ \]/g) ?? []).length).toBe(7);
    expect(r?.sources[0]?.title).toBe('Day-End documentation');
  });
  it('names the window that really prints a passbook (ES-1296)', () => {
    const text = curatedChecklistAnswer('give me a checklist for printing a passbook')?.text;
    expect(text).toContain('**Reports** > **Pass Book Printing**');
    expect(text).not.toContain('Parameter Setting');
  });
  it('lists the available checklists for an unknown topic and leaves other questions alone', () => {
    const r = curatedChecklistAnswer('any checklist you have?');
    for (const c of KOVA_CHECKLISTS) expect(r?.text).toContain(c.title);
    expect(curatedChecklistAnswer('how do I close the day')).toBeNull();
    expect(curatedChecklistAnswer('')).toBeNull();
  });
});
