import { AuditController } from './audit.controller';
import type { AuditService } from './audit.service';

function setup(pages: Record<string, unknown>[][] = [[]]) {
  let call = 0;
  const searchEvents = jest.fn(() => {
    const items = pages[call] ?? [];
    call += 1;
    return Promise.resolve({
      items,
      next:
        call < pages.length
          ? { before_at: '2026-12-01T00:00:00Z', before_id: call }
          : null,
    });
  });
  const searchRowChanges = jest
    .fn()
    .mockResolvedValue({ items: [], next: null });
  const requestTrail = jest
    .fn()
    .mockResolvedValue({ events: [], row_changes: [] });
  const controller = new AuditController({
    searchEvents,
    searchRowChanges,
    requestTrail,
  } as unknown as AuditService);
  return { controller, searchEvents, searchRowChanges, requestTrail };
}

describe('AuditController', () => {
  it('hides session keep-alive rows unless asked, and passes the cursor', async () => {
    const { controller, searchEvents } = setup();
    await controller.searchEvents({
      dev_eui: '2CF7F1C071900081',
      before_id: 5,
      before_at: '2026-12-01T00:00:00Z',
      limit: 50,
    });
    expect(searchEvents).toHaveBeenLastCalledWith(
      {
        dev_eui: '2CF7F1C071900081',
        exclude_actions: ['supabase.token_refreshed'],
      },
      { beforeAt: '2026-12-01T00:00:00Z', beforeId: 5, limit: 50 },
    );

    await controller.searchEvents({ include_session_refresh: true });
    expect(searchEvents).toHaveBeenLastCalledWith(
      { exclude_actions: undefined },
      expect.anything(),
    );
  });

  it('passes row-change filters through', async () => {
    const { controller, searchRowChanges } = setup();
    await controller.searchRowChanges({
      table_name: 'cw_report_template_alert_points',
      template_id: 6,
    });
    expect(searchRowChanges).toHaveBeenCalledWith(
      { table_name: 'cw_report_template_alert_points', template_id: 6 },
      { beforeAt: undefined, beforeId: undefined, limit: undefined },
    );
  });

  it('exports every page as CSV with escaping and a BOM', async () => {
    const { controller, searchEvents } = setup([
      [
        {
          occurred_at: '2026-11-24T08:43:35Z',
          action: 'report_template.update',
          actor_email: 'a@b.jp',
          details: { body: { name: '第１冷却槽, "A"' } },
        },
      ],
      [
        {
          occurred_at: '2026-11-24T08:45:03Z',
          action: 'auth.login',
          actor_email: 'c@d.jp',
        },
      ],
    ]);
    const csv = await controller.exportEvents({});
    expect(searchEvents).toHaveBeenCalledTimes(2);
    expect(csv.startsWith('﻿occurred_at,action,outcome')).toBe(true);
    const lines = csv.trim().split('\r\n');
    expect(lines).toHaveLength(3);
    expect(lines[1]).toContain(
      '"{""body"":{""name"":""第１冷却槽, \\""A\\""""}}"',
    );
    expect(lines[2]).toContain('auth.login');
  });
});
