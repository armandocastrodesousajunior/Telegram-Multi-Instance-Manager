import { TelegramClient, Api } from 'telegram';
import { NewMessageEvent } from 'telegram/events/NewMessage';
import { EditedMessageEvent } from 'telegram/events/EditedMessage';
import { dispatchWebhook } from '../webhooks/dispatcher';
import { callManager } from './calls/CallManager';
import { getCachedWebhooks } from './utils';
import { claimMessageEvent, trackUpdatePts } from './updatesSync';

const LOG_PREFIX = '[TG-EventHandler]';

// ── Cache Passivo de Telefones em RAM (Zero RPC) ───────────────────────────────
const MAX_PHONE_CACHE = 10_000;
const userPhoneCache = new Map<string, string>();

// ── Controle de Warm-up em Background (Evita enxurrada de getDialogs) ─────────
const inFlightWarmups = new Map<string, Promise<void>>();
const warmupCooldowns = new Map<string, number>();
const WARMUP_COOLDOWN_MS = 60_000;

/**
 * Normaliza e formata o número de telefone no formato internacional (+...).
 * Retorna string vazia caso não haja número disponível.
 */
export function formatPhoneNumber(rawPhone?: string | null): string {
  if (!rawPhone) return '';
  const cleaned = rawPhone.toString().trim().replace(/[^\d+]/g, '');
  if (!cleaned) return '';
  return cleaned.startsWith('+') ? cleaned : `+${cleaned}`;
}

/**
 * Armazena passivamente telefones descobertos em updates ou respostas da API
 * sem realizar nenhuma requisição de rede adicional.
 */
export function cacheDiscoveredUsers(users: any[]): void {
  if (!Array.isArray(users) || users.length === 0) return;

  for (const u of users) {
    if (!u || !u.id) continue;
    const phone = formatPhoneNumber(u.phone);
    if (!phone) continue;

    const uid = u.id.toString();
    if (userPhoneCache.size >= MAX_PHONE_CACHE && !userPhoneCache.has(uid)) {
      const oldestKey = userPhoneCache.keys().next().value;
      if (oldestKey) userPhoneCache.delete(oldestKey);
    }
    userPhoneCache.set(uid, phone);
  }
}

function captureEntitiesPhones(event: any): void {
  try {
    const msgSender = event?.message?._sender;
    if (msgSender?.id && msgSender?.phone) {
      cacheDiscoveredUsers([msgSender]);
    }

    const entitiesMap = event?.originalUpdate?._entities || event?._entities;
    if (entitiesMap instanceof Map) {
      for (const ent of entitiesMap.values()) {
        if (ent?.id && ent?.phone) {
          cacheDiscoveredUsers([ent]);
        }
      }
    }
  } catch {}
}

/**
 * Extrai o número de telefone exclusivamente de dados já disponíveis em memória
 * (entidades do update, MessageMediaContact ou cache passivo em RAM).
 *
 * IMPORTANTE: Não dispara `client.getEntity()` pela rede para evitar tempestade
 * de RPCs `users.GetUsers` e FloodWait sob alta demanda.
 */
export function extractPhoneFromEvent(event: any): string {
  try {
    captureEntitiesPhones(event);

    const message = event?.message;

    // 1. Telefone direto na entidade já resolvida no update
    if (message?._sender?.phone) {
      return formatPhoneNumber(message._sender.phone);
    }

    // 2. Contato compartilhado na mensagem (MessageMediaContact)
    if (message?.media?.phoneNumber) {
      return formatPhoneNumber(message.media.phoneNumber);
    }

    // 3. Mapa de entidades anexado ao update
    const entitiesMap = event?.originalUpdate?._entities || event?._entities;
    const senderIdStr = message?.senderId?.toString();
    const chatIdStr = message?.chatId?.toString();

    if (entitiesMap instanceof Map) {
      if (senderIdStr) {
        const senderEnt = entitiesMap.get(senderIdStr);
        if (senderEnt?.phone) return formatPhoneNumber(senderEnt.phone);
      }
      if (chatIdStr) {
        const chatEnt = entitiesMap.get(chatIdStr);
        if (chatEnt?.phone) return formatPhoneNumber(chatEnt.phone);
      }
    }

    // 4. Cache passivo em RAM (alimentado por updates anteriores / GetDifference)
    if (senderIdStr && userPhoneCache.has(senderIdStr)) {
      return userPhoneCache.get(senderIdStr) || '';
    }
    if (chatIdStr && userPhoneCache.has(chatIdStr)) {
      return userPhoneCache.get(chatIdStr) || '';
    }
  } catch (err) {
    console.warn(`${LOG_PREFIX} Erro ao extrair telefone em memória:`, err);
  }

  return '';
}

/**
 * Aquece o cache de entidades do GramJS em background sem bloquear o envio do webhook.
 * Só executa quando o peer realmente não está no `_entityCache` síncrono e respeita
 * deduplicação por instância para evitar tempestade de `getDialogs` sob alta demanda.
 */
function scheduleEntityWarmup(client: TelegramClient | undefined, message: any, instanceId: string): void {
  if (!client || !message || message.out) return;

  const chatIdStr = message.chatId?.toString();
  if (!chatIdStr) return;

  // Verificação 100% síncrona no EntityCache em RAM do GramJS
  try {
    (client as any)._entityCache?.get(chatIdStr);
    return; // Já está em cache, zero trabalho necessário!
  } catch {}

  const now = Date.now();
  const lastAttempt = warmupCooldowns.get(instanceId) || 0;
  if (inFlightWarmups.has(instanceId) || now - lastAttempt < WARMUP_COOLDOWN_MS) {
    return;
  }

  const warmupPromise = (async () => {
    warmupCooldowns.set(instanceId, Date.now());
    try {
      const dialogs: any = await Promise.race([
        client.getDialogs({ limit: 100 }),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Warmup timeout')), 4000)),
      ]);
      if (Array.isArray(dialogs)) {
        cacheDiscoveredUsers(dialogs.map((d: any) => d?.entity).filter(Boolean));
      }
    } catch {
      // Silencioso: a camada de envio (utils.getOrFetchEntity) possui fallbacks próprios se precisar
    } finally {
      inFlightWarmups.delete(instanceId);
    }
  })();

  inFlightWarmups.set(instanceId, warmupPromise);
}

/**
 * Extrai tipo de mídia e URL de download sem chamadas de rede bloqueantes.
 */
function extractMediaInfo(instanceId: string, message: any): { type: string; mediaUrl?: string } {
  let type = 'text';
  let mediaUrl: string | undefined = undefined;

  try {
    if (message.media) {
      const ttl = (message.media as any).ttlSeconds;
      const isViewOnce = ttl && ttl > 0;

      if (message.photo) {
        type = isViewOnce ? 'view_once_image' : 'image';
      } else if (message.video) {
        type = isViewOnce ? 'view_once_video' : 'video';
      } else if (message.audio) {
        type = isViewOnce ? 'view_once_audio' : 'audio';
      } else if (message.voice) {
        type = isViewOnce ? 'view_once_voice' : 'voice';
      } else if (message.gif) {
        type = 'gif';
      } else if (message.document) {
        if ((message.document as any).attributes?.some((a: any) => a.className === 'DocumentAttributeSticker')) {
          type = 'sticker';
        } else {
          type = 'document';
        }
      } else {
        type = 'unknown';
      }

      const baseUrl = process.env.PUBLIC_URL || 'http://localhost:3000';
      mediaUrl = `${baseUrl}/api/v1/${instanceId}/messages/${message.chatId}/${message.id}/media`;
    }
  } catch (mediaErr) {
    console.warn(`${LOG_PREFIX} [${instanceId}] Falha ao processar tipo de mídia:`, mediaErr);
  }

  return { type, mediaUrl };
}

async function processIncomingMessageEvent(
  instanceId: string,
  event: NewMessageEvent | EditedMessageEvent,
  eventType: 'message' | 'edited_message',
  client?: TelegramClient
): Promise<void> {
  const message = event?.message;
  if (!message) return;

  // Atualiza sequência PTS se o update pertencer à caixa comum
  trackUpdatePts(instanceId, (event as any).originalUpdate);

  const chatIdStr = message.chatId?.toString();
  const isGroupOrChannel =
    Boolean(message.peerId && message.peerId.className !== 'PeerUser') ||
    Boolean(chatIdStr && chatIdStr.startsWith('-'));

  // Deduplicação atômica (evita duplicata entre tempo real e GetDifference)
  if (!claimMessageEvent(instanceId, eventType, chatIdStr, message.id)) {
    return;
  }

  // Extração imediata e não-bloqueante em RAM
  const phone = extractPhoneFromEvent(event);
  const { type, mediaUrl } = extractMediaInfo(instanceId, message);

  // Dispara o webhook imediatamente (o dispatcher já é não-bloqueante com fila e retry)
  await dispatchWebhook(
    instanceId,
    eventType,
    {
      id: message.id,
      type,
      content: message.message || '',
      senderId: message.senderId?.toString(),
      phone,
      chatId: chatIdStr,
      date: message.date,
      isOutgoing: message.out,
      mediaUrl,
    },
    { isGroupOrChannel }
  );

  // Aquecimento de entidade assíncrono em background apenas se realmente ausente no EntityCache (para leads privados)
  if (eventType === 'message' && !isGroupOrChannel) {
    scheduleEntityWarmup(client, message, instanceId);
  }
}

export async function handleNewMessage(instanceId: string, event: NewMessageEvent, client?: TelegramClient) {
  try {
    await processIncomingMessageEvent(instanceId, event, 'message', client);
  } catch (err: any) {
    console.error(`${LOG_PREFIX} [${instanceId}] ❌ Erro não tratado em handleNewMessage:`, err);
  }
}

export async function handleEditedMessage(instanceId: string, event: EditedMessageEvent, client?: TelegramClient) {
  try {
    await processIncomingMessageEvent(instanceId, event, 'edited_message', client);
  } catch (err: any) {
    console.error(`${LOG_PREFIX} [${instanceId}] ❌ Erro não tratado em handleEditedMessage:`, err);
  }
}

function mapTypingGranularEvent(actionName: string): string | null {
  if (actionName === 'SendMessageTypingAction') return 'chat.typing';
  if (actionName === 'SendMessageRecordAudioAction' || actionName === 'SendMessageUploadAudioAction') {
    return 'chat.recording_audio';
  }
  if (actionName === 'SendMessageUploadPhotoAction') return 'chat.uploading_photo';
  if (actionName === 'SendMessageUploadVideoAction' || actionName === 'SendMessageRecordVideoAction') {
    return 'chat.uploading_video';
  }
  if (actionName === 'SendMessageUploadDocumentAction') return 'chat.uploading_document';
  return null;
}

function hasSubscribedWebhook(webhooks: any[], eventNames: string[], isGroupOrChannel = false): boolean {
  for (const wh of webhooks) {
    try {
      const ignoreGroups = wh.ignoreGroups !== undefined ? Boolean(wh.ignoreGroups) : true;
      if (isGroupOrChannel && ignoreGroups) continue;

      const events: string[] = typeof wh.events === 'string' ? JSON.parse(wh.events) : wh.events;
      if (Array.isArray(events) && (events.includes('*') || eventNames.some((n) => events.includes(n)))) {
        return true;
      }
    } catch {}
  }
  return false;
}

export async function handleRawEvent(instanceId: string, event: Api.TypeUpdate, _client?: TelegramClient) {
  try {
    if (!event) return;

    // Atualiza sequência PTS em updates não-mensagem (deleções, leituras, envios curtos)
    trackUpdatePts(instanceId, event);

    // ── Atualizações de Chamadas e Vídeo Ligações (MTProto) ───────────────────
    if (event.className === 'UpdatePhoneCall') {
      await callManager.handleCallUpdate(instanceId, (event as any).phoneCall);
      return;
    }

    // ── Ações de Usuário (Digitando, Áudio, Foto, Vídeo, Documento) ───────────
    if (
      event.className === 'UpdateUserTyping' ||
      event.className === 'UpdateChatUserTyping' ||
      event.className === 'UpdateChannelUserTyping'
    ) {
      const isGroupOrChannel =
        event.className === 'UpdateChatUserTyping' || event.className === 'UpdateChannelUserTyping';
      const actionName = (event as any).action?.className || '';
      const granularEvent = mapTypingGranularEvent(actionName);
      const targetEvents = granularEvent ? ['typing', granularEvent] : ['typing'];

      // Early-exit usando cache RAM/Redis: se nenhum webhook escuta typing (ou ignora grupos), sai em < 0.05ms
      const webhooks = await getCachedWebhooks(instanceId);
      if (!webhooks || webhooks.length === 0 || !hasSubscribedWebhook(webhooks, targetEvents, isGroupOrChannel)) {
        return;
      }

      const rawFromUserId = (event as any).fromId?.userId?.toString();
      const userId = (event as any).userId?.toString() || rawFromUserId;
      const rawChatId = (event as any).chatId?.toString();
      const rawChannelId = (event as any).channelId?.toString();
      const chatId = rawChannelId ? `-100${rawChannelId}` : rawChatId ? `-${rawChatId}` : userId;
      const phone = userId ? userPhoneCache.get(userId) || '' : '';

      const actionData = {
        userId,
        phone,
        chatId,
        action: actionName,
      };

      await dispatchWebhook(instanceId, 'typing', actionData, { isGroupOrChannel });
      if (granularEvent) {
        await dispatchWebhook(instanceId, granularEvent, actionData, { isGroupOrChannel });
      }
      return;
    }

    // ── Mensagens Deletadas ──────────────────────────────────────────────────
    if (event.className === 'UpdateDeleteMessages' || event.className === 'UpdateDeleteChannelMessages') {
      const isGroupOrChannel = event.className === 'UpdateDeleteChannelMessages';
      const webhooks = await getCachedWebhooks(instanceId);
      if (!webhooks || webhooks.length === 0 || !hasSubscribedWebhook(webhooks, ['deleted_message'], isGroupOrChannel)) {
        return;
      }

      await dispatchWebhook(
        instanceId,
        'deleted_message',
        {
          messages: (event as any).messages,
          channelId: (event as any).channelId?.toString(),
          phone: '',
        },
        { isGroupOrChannel }
      );
      return;
    }
  } catch (err: any) {
    console.error(`${LOG_PREFIX} [${instanceId}] ❌ Erro não tratado em handleRawEvent:`, err);
  }
}
