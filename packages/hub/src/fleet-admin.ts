import { ToolError } from '@boss/assistant';
import type { AdminReader, HqAspect, Json } from '@boss/assistant';
import type { InternalAnswer } from './api-internal.js';
import { UserFleetView, summariseMetrics } from './fleet-view.js';
import type { FleetViewDeps } from './fleet-view.js';

/**
 * HQ as the Admin's Secretary reads it (ADR-0037): the accounts and HQ itself, through the
 * Client API's GETs as the Admin, which see nothing inside any account. Nothing here
 * changes anything.
 */
export class AdminHqView implements AdminReader {
  private readonly own: UserFleetView;

  constructor(private readonly deps: FleetViewDeps, private readonly adminId: string, zone = 'UTC') {
    // Its cards, the Help and the Secretary's own settings are read as a User's are.
    this.own = new UserFleetView(deps, adminId, zone);
  }

  private async read(path: string): Promise<Record<string, unknown>> {
    if (!this.deps.get) throw new ToolError('this HQ cannot read that');
    const answer: InternalAnswer = await this.deps.get(this.adminId, path);
    if (answer.status >= 400) {
      const error = (answer.body?.error ?? {}) as { code?: string; message?: string };
      throw new ToolError(`${error.message ?? `HQ answered ${answer.status}`}${error.code ? ` (${error.code})` : ''}`);
    }
    return answer.body ?? {};
  }

  async accounts(): Promise<Json> {
    const answer = await this.read('/api/v1/users');
    return ((answer.users ?? []) as Array<Record<string, unknown>>).map((user) => ({
      username: (user.username ?? null) as Json,
      role: (user.role ?? null) as Json,
      disabled: (user.disabled ?? false) as Json,
      may_update_hq: ((user.permissions as { update?: boolean } | undefined)?.update ?? false) as Json,
      last_sign_in: (user.last_signin_at ?? null) as Json,
      leaders: ((user.nodes ?? []) as Array<Record<string, unknown>>).map((node) => ({ name: (node.name ?? null) as Json, online: (node.online ?? false) as Json })),
    }));
  }

  async hq(input: { aspect: HqAspect; range?: string; level?: string; contains?: string; limit?: number }): Promise<Json> {
    switch (input.aspect) {
      case 'status': {
        const { now: _now, ...rest } = await this.read('/api/v1/status');
        return rest as Json;
      }
      case 'metrics': return summariseMetrics(await this.read(`/api/v1/hub/metrics?range=${encodeURIComponent(input.range ?? '24h')}`));
      case 'logs': {
        const query = new URLSearchParams({ limit: String(input.limit ?? 50) });
        if (input.level) query.set('level', input.level);
        if (input.contains) query.set('contains', input.contains);
        const answer = await this.read(`/api/v1/hub/logs?${query}`);
        return { entries: (answer.entries ?? []) as Json, truncated: (answer.truncated ?? false) as Json };
      }
      case 'update': {
        const { now: _now, ...rest } = await this.read('/api/v1/hub/update');
        return rest as Json;
      }
      case 'secretary': return this.own.secretary();
    }
  }

  cards(input: { card?: number }): Promise<Json> {
    return this.own.cards(input);
  }

  help(input: { topic?: string }): Promise<Json> {
    return this.own.help(input);
  }
}
