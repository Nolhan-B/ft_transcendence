import { GatewayContext } from "../../types.js";
import { leaveRoomFully } from "./lobby-rules.js";

export function handleLeaveRoom(
  ctx: GatewayContext,
  msg: { roomCode: string },
): void {
  // All their tabs leave the room with them
  leaveRoomFully(ctx, msg.roomCode);
}
