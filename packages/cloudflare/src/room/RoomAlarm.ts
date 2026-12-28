import {
  deleteCustomRoomIndex,
  deleteCustomRoomInvitation,
} from "../custom-room-index.js";
import type { ScheduledOperationRow } from "./RoomTypes.js";
import {
  ROOM_INDEX_UPSERT_OPERATION_KIND,
  ROOM_INDEX_DELETE_OPERATION_KIND,
  ROOM_DISCONNECT_OPERATION_TYPE,
  ROOM_PROCESSED_COMMAND_CLEANUP_OPERATION_TYPE,
} from "./RoomConstants.js";
import {
  isValidTimestamp,
  parseJsonValue,
  isNonEmptyString,
} from "./RoomInput.js";
import { isJsonObject } from "../json.js";
import type { RoomPersistence } from "./RoomPersistence.js";
import { deleteRoomState } from "./RoomSchema.js";
import type { RoomIndexSync } from "./RoomIndexSync.js";
import type { RoomMembership } from "./RoomMembership.js";

export async function processRoomAlarm(
  storage: DurableObjectStorage,
  database: D1Database,
  persistence: RoomPersistence,
  indexSync: RoomIndexSync,
  membership: RoomMembership,
): Promise<void> {
  const now = Date.now();
  const dueOperations = storage.sql
    .exec<ScheduledOperationRow>(
      `SELECT
          operation_id AS operationId,
          due_at AS dueAt,
          kind,
          payload_json AS payloadJson
         FROM flarelobby_room_scheduled_operations
         WHERE due_at <= ?
         ORDER BY due_at ASC, operation_id ASC`,
      now,
    )
    .toArray();

  let roomDeleted = false;

  for (const operation of dueOperations) {
    if (
      operation.kind === ROOM_INDEX_UPSERT_OPERATION_KIND ||
      operation.kind === ROOM_INDEX_DELETE_OPERATION_KIND
    ) {
      await indexSync.processCustomRoomIndexOperation(operation);
      continue;
    }

    if (operation.kind === "room_retention") {
      const room = persistence.readRoomRow();
      if (room?.state === "finished") {
        try {
          if (room.kind === "custom" && room.visibility === "public") {
            await deleteCustomRoomIndex(database, room.roomId);
          }
          if (room.kind === "custom" && room.joinMethod === "invitation") {
            await deleteCustomRoomInvitation(database, room.roomId);
          }
          deleteRoomState(storage.sql);
          roomDeleted = true;
          break;
        } catch {
          indexSync.rescheduleCustomRoomIndexOperation(operation);
          continue;
        }
      }

      // 状態が戻ることは通常ありませんが、古い予約が残っていても
      // アクティブな Room を削除しないように期限だけを破棄します。
      storage.sql.exec(
        "DELETE FROM flarelobby_room_scheduled_operations WHERE operation_id = ?",
        operation.operationId,
      );
      continue;
    }

    const payload = parseJsonValue(operation.payloadJson);

    if (
      isJsonObject(payload) &&
      payload["type"] === ROOM_DISCONNECT_OPERATION_TYPE
    ) {
      const participantId = payload["participantId"];
      const disconnectedAt = payload["disconnectedAt"];

      if (isNonEmptyString(participantId) && isValidTimestamp(disconnectedAt)) {
        const result = membership.expireDisconnectedParticipant(
          persistence.readRoomRow(),
          participantId,
          disconnectedAt,
        );

        if (result === "deferred") {
          continue;
        }
        if (result === "removed") {
          await indexSync.enqueueCustomRoomIndexSync();
          continue;
        }
      }

      storage.sql.exec(
        "DELETE FROM flarelobby_room_scheduled_operations WHERE operation_id = ?",
        operation.operationId,
      );
      continue;
    }

    if (
      isJsonObject(payload) &&
      payload["type"] === ROOM_PROCESSED_COMMAND_CLEANUP_OPERATION_TYPE
    ) {
      persistence.purgeExpiredProcessedCommands(now);
      const nextExpiry = storage.sql
        .exec<{ nextExpiresAt: number | null }>(
          "SELECT MIN(expires_at) AS nextExpiresAt FROM flarelobby_processed_commands",
        )
        .one().nextExpiresAt;

      if (nextExpiry === null) {
        storage.sql.exec(
          "DELETE FROM flarelobby_room_scheduled_operations WHERE operation_id = ?",
          operation.operationId,
        );
      } else {
        storage.sql.exec(
          `UPDATE flarelobby_room_scheduled_operations
             SET due_at = ?, payload_json = ?
             WHERE operation_id = ?`,
          nextExpiry,
          JSON.stringify({
            type: ROOM_PROCESSED_COMMAND_CLEANUP_OPERATION_TYPE,
          }),
          operation.operationId,
        );
      }
      continue;
    }

    // marker/noop は実行済みとして削除します。削除を状態変更と同じ
    // ストレージゲート内で行うため、Alarm の再試行でも二重処理になりません。
    storage.sql.exec(
      "DELETE FROM flarelobby_room_scheduled_operations WHERE operation_id = ?",
      operation.operationId,
    );
  }

  if (roomDeleted) {
    await storage.deleteAlarm();
    return;
  }

  await persistence.synchronizeAlarm();
}
