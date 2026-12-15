import { jidNormalizedUser, type proto, type WASocket } from 'baileys';

// The text of a message, from the kinds a person types: plain, with a link
// preview or reply, or as a photo/video caption. Takes the message already
// unwrapped (normalizeMessageContent) from disappearing and view-once ones.
export function messageText(
  message: proto.IMessage | undefined,
): string | undefined {
  if (!message) return undefined;
  return (
    message.conversation ??
    message.extendedTextMessage?.text ??
    message.imageMessage?.caption ??
    message.videoMessage?.caption ??
    undefined
  );
}

// How a message with no words is shown in the transcript, or undefined for
// one that isn't a message to the customer (a reaction, an edit, a deletion).
export function mediaLabel(
  message: proto.IMessage | undefined,
): string | undefined {
  if (!message) return undefined;
  if (message.audioMessage) return '🎤 Voice message';
  if (message.imageMessage) return '📷 Photo';
  if (message.videoMessage) return '🎬 Video';
  if (message.stickerMessage) return 'Sticker';
  if (message.documentMessage) return '📄 Document';
  if (message.contactMessage) return 'Contact';
  if (message.locationMessage) return '📍 Location';
  return undefined;
}

// This socket's own JIDs (phone number and "@lid"), normalized.
export function ownJids(sock: WASocket) {
  return [sock.user?.id, sock.user?.lid]
    .filter((jid): jid is string => !!jid)
    .map(jidNormalizedUser);
}
