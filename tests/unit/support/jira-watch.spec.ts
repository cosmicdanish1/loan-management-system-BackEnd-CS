import { classifyJiraChange } from '../../../src/modules/support/services/jira-watch.service';
import { adfToText, parseJiraTime } from '../../../src/modules/support/services/jira-client.service';

const WM = Date.parse('2026-12-03T10:00:00Z');
const cur = (o: Partial<{ statusName: string; commentId: string | null; createdMs: number }> = {}) =>
    ({ statusName: 'To Do', commentId: null, createdMs: WM + 120_000, ...o });

describe('classifyJiraChange (ES-41)', () => {
    it('announces a ticket created since the last poll and raised by hand in Jira', () => {
        expect(classifyJiraChange(null, cur(), WM, false)).toEqual({ isNew: true, statusChanged: false, newComment: false });
    });
    it('does not announce a Support Desk ticket as new (it already had its own card)', () => {
        expect(classifyJiraChange(null, cur(), WM, true).isNew).toBe(false);
    });
    it('only remembers an older ticket seen for the first time', () => {
        expect(classifyJiraChange(null, cur({ createdMs: WM - 86_400_000 }), WM, false).isNew).toBe(false);
    });
    it('detects a status change', () => {
        const r = classifyJiraChange({ statusName: 'To Do', lastCommentId: null }, cur({ statusName: 'In Progress' }), WM, false);
        expect(r.statusChanged).toBe(true);
    });
    it('detects nothing when status and comment are the same', () => {
        const r = classifyJiraChange({ statusName: 'To Do', lastCommentId: '5' }, cur({ commentId: '5' }), WM, false);
        expect(r).toEqual({ isNew: false, statusChanged: false, newComment: false });
    });
    it('detects a newer comment but not an older one left after a deletion', () => {
        expect(classifyJiraChange({ statusName: 'To Do', lastCommentId: '5' }, cur({ commentId: '6' }), WM, false).newComment).toBe(true);
        expect(classifyJiraChange({ statusName: 'To Do', lastCommentId: '5' }, cur({ commentId: '4' }), WM, false).newComment).toBe(false);
    });
});

describe('Jira helpers (ES-41)', () => {
    it('parses Jira times with an offset that has no colon', () => {
        expect(parseJiraTime('2026-10-11T22:21:01.765+0530')).toBe(Date.parse('2026-10-11T16:51:01.765Z'));
        expect(parseJiraTime(undefined)).toBe(0);
    });
    it('turns a rich-text body into plain text', () => {
        const body = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Hello' }] }, { type: 'paragraph', content: [{ type: 'text', text: 'World' }] }] };
        expect(adfToText(body).trim()).toBe('Hello\nWorld');
    });
});
