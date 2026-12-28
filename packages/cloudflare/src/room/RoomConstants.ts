export const ROOM_RETENTION_OPERATION_ID = "__flarelobby_room_retention__";
export const ROOM_INDEX_UPSERT_OPERATION_KIND =
  "custom_room_index_upsert" as const;
export const ROOM_INDEX_DELETE_OPERATION_KIND =
  "custom_room_index_delete" as const;
export const ROOM_PROCESSED_COMMAND_CLEANUP_OPERATION_ID =
  "__flarelobby_processed_command_cleanup__";
export const ROOM_DISCONNECT_OPERATION_PREFIX = "__flarelobby_disconnect__:";
export const ROOM_SET_READY_COMMAND = "room.set_ready";
export const ROOM_SELECT_TEAM_COMMAND = "room.select_team";
export const ROOM_UPDATE_SETTINGS_COMMAND = "room.update_settings";
export const ROOM_TRANSFER_HOST_COMMAND = "room.transfer_host";
export const ROOM_KICK_COMMAND = "room.kick";
export const ROOM_START_MATCH_COMMAND = "room.start_match";
export const ROOM_CLOSE_COMMAND = "room.close";
export const ROOM_SNAPSHOT_EVENT = "room.snapshot";
export const GAME_MESSAGE_EVENT = "game.message";
export const ROOM_WEBSOCKET_ATTACHMENT_VERSION = 1 as const;
export const DEFAULT_WEBSOCKET_MESSAGE_BYTES = 8 * 1024;
export const DEFAULT_WEBSOCKET_MESSAGE_LIMIT = 60;
export const ROOM_HOST_ALLOWED_HEADER = "x-flarelobby-host-allowed";
export const ROOM_WEBSOCKET_MESSAGE_BYTES_HEADER =
  "x-flarelobby-websocket-message-bytes";
export const ROOM_WEBSOCKET_MESSAGE_LIMIT_HEADER =
  "x-flarelobby-websocket-message-limit";
export const ROOM_WEBSOCKET_TAG_PREFIX = "flarelobby:room:";
export const PARTICIPANT_WEBSOCKET_TAG_PREFIX = "flarelobby:participant:";
export const PRINCIPAL_WEBSOCKET_TAG_PREFIX = "flarelobby:principal:";
export const ROLE_WEBSOCKET_TAG_PREFIX = "flarelobby:role:";
export const RESUME_WEBSOCKET_TAG_PREFIX = "flarelobby:resume:";
export const MAX_GAME_MESSAGE_NAME_LENGTH = 128;
export const ROOM_DISCONNECT_OPERATION_TYPE = "participant_disconnect";
export const ROOM_PROCESSED_COMMAND_CLEANUP_OPERATION_TYPE =
  "processed_command_cleanup";

export function getDisconnectOperationId(participantId: string): string {
  return `${ROOM_DISCONNECT_OPERATION_PREFIX}${participantId}`;
}
