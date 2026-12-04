import { NotFoundException } from '@nestjs/common';
import { SocietyCalendarService } from '../../../src/modules/society-calendar/society-calendar.service';

// ES-764: deleting an unknown event must be 404. The pg driver answers DELETE ... RETURNING as [rows, count].
describe('SocietyCalendarService.remove', () => {
  const make = (answer: any) => new SocietyCalendarService({ query: jest.fn(async () => answer) } as any);
  it('404 when nothing was deleted (driver shape [[], 0] and plain [])', async () => {
    await expect(make([[], 0]).remove(5)).rejects.toBeInstanceOf(NotFoundException);
    await expect(make([]).remove(5)).rejects.toBeInstanceOf(NotFoundException);
  });
  it('deletes by the id as a bound parameter', async () => {
    const query = jest.fn(async (..._a: any[]) => [[{ id: 5 }], 1]);
    await new SocietyCalendarService({ query } as any).remove(5);
    expect(query).toHaveBeenCalledWith('DELETE FROM society_events WHERE id = $1 RETURNING id', [5]);
  });
  it('succeeds when a row was deleted (driver shape [[{id}], 1] and plain [{id}])', async () => {
    await expect(make([[{ id: 5 }], 1]).remove(5)).resolves.toBeUndefined();
    await expect(make([{ id: 5 }]).remove(5)).resolves.toBeUndefined();
  });
});
