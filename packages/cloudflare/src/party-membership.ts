import { DurableObject } from "cloudflare:workers";

/**
 * 認証主体ごとの現在のパーティー所属を保持するレジストリ DO です。
 *
 * 各主体は同時に 1 つのパーティーへしか所属できない不変条件 (ADR-0005) を、
 * 主体 ID を分割キーとする単一 writer で原子的に検査します。
 */
export class PartyMembershipDurableObject extends DurableObject<Env> {
  public constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS flarelobby_party_memberships (
          singleton_id INTEGER PRIMARY KEY CHECK (singleton_id = 1),
          player_id TEXT NOT NULL,
          party_id TEXT NOT NULL
        )
      `);
    });
  }

  /** 所属がない場合だけ `nextPartyId` へ進めます。既存なら `false` を返します。 */
  public async claim(
    playerId: string,
    expectedPartyId: string | null,
    nextPartyId: string,
  ): Promise<boolean> {
    const current = this.readCurrentPartyId();
    if ((current ?? null) !== expectedPartyId) {
      return false;
    }
    this.ctx.storage.sql.exec(
      `INSERT INTO flarelobby_party_memberships (singleton_id, player_id, party_id)
       VALUES (1, ?, ?)
       ON CONFLICT(singleton_id) DO UPDATE SET party_id = excluded.party_id`,
      playerId,
      nextPartyId,
    );
    return true;
  }

  /** `partyId` が現在値と一致する場合だけ所属を解除します。 */
  public async release(_playerId: string, partyId: string): Promise<boolean> {
    const current = this.readCurrentPartyId();
    if (current !== partyId) {
      return false;
    }
    this.ctx.storage.sql.exec(
      `DELETE FROM flarelobby_party_memberships WHERE singleton_id = 1`,
    );
    return true;
  }

  private readCurrentPartyId(): string | null {
    const row = this.ctx.storage.sql
      .exec<{ partyId: string }>(
        `SELECT party_id AS partyId FROM flarelobby_party_memberships
         WHERE singleton_id = 1`,
      )
      .toArray()[0];
    return row?.partyId ?? null;
  }
}
