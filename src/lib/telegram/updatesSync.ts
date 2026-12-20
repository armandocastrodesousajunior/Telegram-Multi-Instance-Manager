import { TelegramClient, Api, utils } from 'telegram';
import { NewMessageEvent } from 'telegram/events/NewMessage';
import { EditedMessageEvent } from 'telegram/events/EditedMessage';

export interface SyncHandlers {
  onNewMessage: (instanceId: string, event: NewMessageEvent, client: TelegramClient) => Promise<void>;
  onEditedMessage: (instanceId: string, event: EditedMessageEvent, client: TelegramClient) => Promise<void>;
  onRawUpdate: (instanceId: string, update: Api.TypeUpdate, client: TelegramClient) => Promise<void>;
  onUsersDiscovered?: (users: any[]) => void;
}

interface InstanceSyncEntry {
  instanceId: string;
  client: TelegramClient;
  handlers: SyncHandlers;
  pts: number;
  qts: number;
  date: number;
  seq: number;
  lastSyncAt: number;
  isSyncing: boolean;
  initialized: boolean;
  debounceTimer?: NodeJS.Timeout;
  floodUntil?: number;
}

// Classes que pertencem à caixa comum (account-level pts) do usuário
const COMMON_PTS_UPDATES = new Set([
  'UpdateNewMessage',
  'UpdateEditMessage',
  'UpdateDeleteMessages',
  'UpdateReadHistoryInbox',
  'UpdateReadHistoryOutbox',
  'UpdateReadMessagesContents',
  'UpdateShortMessage',
  'UpdateShortChatMessage',
  'UpdateShortSentMessage',
  'UpdateWebPage',
]);

const DEDUP_TTL_MS = 120_000; // 2 minutos
const MAX_DEDUP_PER_INSTANCE = 5000;
const WATCHDOG_INTERVAL_MS = 30_000;
const STALE_SYNC_MS = 60_000;
const MAX_DIFF_SLICES = 5;

const globalForSync = globalThis as unknown as {
  __tgSyncEntries?: Map<string, InstanceSyncEntry>;
  __tgDedupMaps?: Map<string, Map<string, number>>;
  __tgWatchdogStarted?: boolean;
};

const syncEntries: Map<string, InstanceSyncEntry> =
  globalForSync.__tgSyncEntries || (globalForSync.__tgSyncEntries = new Map());

const dedupMaps: Map<string, Map<string, number>> =
  globalForSync.__tgDedupMaps || (globalForSync.__tgDedupMaps = new Map());

/**
 * Deduplicação síncrona e atômica por (instanceId, eventType, chatId, messageId).
 * Retorna `true` se o evento deve ser processado (primeira vez visto),
 * ou `false` se já foi processado recentemente (ex: tempo real + GetDifference).
 */
export function claimMessageEvent(
  instanceId: string,
  eventType: 'message' | 'edited_message',
  chatId: string | number | undefined,
  messageId: number | undefined
): boolean {
  if (!messageId) return true;

  let map = dedupMaps.get(instanceId);
  if (!map) {
    map = new Map();
    dedupMaps.set(instanceId, map);
  }

  const now = Date.now();
  const key = `${eventType}:${chatId ?? '0'}:${messageId}`;
  const existingExp = map.get(key);
  if (existingExp && existingExp > now) {
    return false;
  }

  // Poda leve quando ultrapassa o limite
  if (map.size >= MAX_DEDUP_PER_INSTANCE) {
    for (const [k, exp] of map.entries()) {
      if (exp <= now || map.size >= MAX_DEDUP_PER_INSTANCE) {
        map.delete(k);
        if (map.size < MAX_DEDUP_PER_INSTANCE * 0.8) break;
      }
    }
  }

  map.set(key, now + DEDUP_TTL_MS);
  return true;
}

/**
 * Limpa estado de sincronização e timers de uma instância ao desconectar/remover.
 */
export function unregisterClientSync(instanceId: string): void {
  const entry = syncEntries.get(instanceId);
  if (entry?.debounceTimer) {
    clearTimeout(entry.debounceTimer);
  }
  syncEntries.delete(instanceId);
  dedupMaps.delete(instanceId);
}

/**
 * Registra o cliente autenticado no gerenciador de sincronização PTS/GetDifference
 * e inicia o watchdog global leve caso ainda não esteja rodando.
 */
export function registerClientSync(
  instanceId: string,
  client: TelegramClient,
  handlers: SyncHandlers
): void {
  const prev = syncEntries.get(instanceId);
  if (prev?.debounceTimer) {
    clearTimeout(prev.debounceTimer);
  }

  const entry: InstanceSyncEntry = {
    instanceId,
    client,
    handlers,
    pts: prev?.pts || 0,
    qts: prev?.qts || 0,
    date: prev?.date || 0,
    seq: prev?.seq || 0,
    lastSyncAt: prev?.lastSyncAt || 0,
    isSyncing: false,
    initialized: false,
  };

  syncEntries.set(instanceId, entry);
  ensureWatchdogStarted();
}

/**
 * Obtém o estado inicial (`pts`, `qts`, `date`, `seq`) nos servidores do Telegram.
 * Também sinaliza ao Telegram que esta sessão está ativa para receber updates.
 */
export async function initSyncState(instanceId: string): Promise<void> {
  const entry = syncEntries.get(instanceId);
  if (!entry) return;
  const { client } = entry;

  if (!client.connected || (client as any)._destroyed) return;

  try {
    const state = (await Promise.race([
      client.invoke(new Api.updates.GetState()),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('GetState timeout')), 5000)),
    ])) as Api.updates.State;

    if (state && typeof state.pts === 'number') {
      const hadPreviousPts = entry.initialized && entry.pts > 0 && state.pts > entry.pts;
      if (!hadPreviousPts) {
        entry.pts = state.pts;
        entry.qts = state.qts || 0;
        entry.date = state.date || Math.floor(Date.now() / 1000);
        entry.seq = state.seq || 0;
      }
      entry.initialized = true;
      entry.lastSyncAt = Date.now();

      // Se já tínhamos pts anterior menor (ex: reconexão), dispara GetDifference para recuperar lacuna
      if (hadPreviousPts) {
        await syncMissedUpdates(instanceId, 'init_gap');
      }
    }
  } catch (err: any) {
    const msg = String(err?.message || '');
    if (err?.seconds) {
      entry.floodUntil = Date.now() + (Number(err.seconds) + 2) * 1000;
    }
    console.warn(`[UpdatesSync] [${instanceId}] Falha ao inicializar GetState: ${msg}`);
  }
}

/**
 * Atualiza o `pts` local conforme updates comuns chegam em tempo real.
 * Caso detecte um salto de sequência (gap), agenda `GetDifference` com pequeno debounce.
 */
export function trackUpdatePts(instanceId: string, update: any): void {
  const entry = syncEntries.get(instanceId);
  if (!entry || !update) return;

  const className = update.className || update.constructor?.className;
  if (!className || !COMMON_PTS_UPDATES.has(className)) {
    return;
  }

  const newPts = typeof update.pts === 'number' ? update.pts : 0;
  const ptsCount = typeof update.ptsCount === 'number' ? update.ptsCount : 1;
  const newDate = typeof update.date === 'number' ? update.date : 0;

  if (newDate > entry.date) {
    entry.date = newDate;
  }

  if (newPts <= 0) return;

  if (!entry.initialized || entry.pts === 0) {
    entry.pts = newPts;
    entry.initialized = true;
    entry.lastSyncAt = Date.now();
    return;
  }

  const expectedPrevPts = newPts - ptsCount;
  if (expectedPrevPts === entry.pts) {
    // Sequência exata sem lacunas
    entry.pts = newPts;
    entry.lastSyncAt = Date.now();
  } else if (expectedPrevPts > entry.pts) {
    // Gap detectado! Agenda GetDifference com debounce de 450ms para evitar falso positivo em pacotes fora de ordem
    if (!entry.debounceTimer && !entry.isSyncing) {
      entry.debounceTimer = setTimeout(() => {
        entry.debounceTimer = undefined;
        syncMissedUpdates(instanceId, 'pts_gap').catch(() => {});
      }, 450);
    }
  } else if (newPts > entry.pts) {
    entry.pts = newPts;
  }
}

/**
 * Recupera mensagens e updates perdidos via `updates.GetDifference` (equivalente ao catchUp).
 */
export async function syncMissedUpdates(
  instanceId: string,
  reason: 'reconnect' | 'pts_gap' | 'watchdog' | 'init_gap'
): Promise<void> {
  const entry = syncEntries.get(instanceId);
  if (!entry) return;

  const { client, handlers } = entry;
  if (!client || !client.connected || (client as any)._destroyed) return;
  if ((client as any)._sender?.isReconnecting) return;
  if (entry.isSyncing) return;

  const now = Date.now();
  if (entry.floodUntil && now < entry.floodUntil) return;
  if (reason === 'watchdog' && now - entry.lastSyncAt < 25_000) return;

  if (!entry.initialized || entry.pts <= 0) {
    await initSyncState(instanceId);
    return;
  }

  entry.isSyncing = true;
  let recoveredCount = 0;

  try {
    for (let slice = 0; slice < MAX_DIFF_SLICES; slice++) {
      if (!client.connected || (client as any)._destroyed) break;

      const diff: any = await Promise.race([
        client.invoke(
          new Api.updates.GetDifference({
            pts: entry.pts,
            date: entry.date || Math.floor(Date.now() / 1000),
            qts: entry.qts || 0,
          })
        ),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('GetDifference timeout')), 8000)),
      ]);

      if (!diff) break;

      if (diff instanceof Api.updates.DifferenceEmpty || diff.className === 'updates.DifferenceEmpty') {
        if (typeof diff.date === 'number') entry.date = diff.date;
        if (typeof diff.seq === 'number') entry.seq = diff.seq;
        entry.lastSyncAt = Date.now();
        break;
      }

      if (diff instanceof Api.updates.DifferenceTooLong || diff.className === 'updates.DifferenceTooLong') {
        console.warn(`[UpdatesSync] [${instanceId}] DifferenceTooLong (pts=${diff.pts}). Ressincronizando GetState.`);
        entry.pts = diff.pts || entry.pts;
        entry.initialized = false;
        await initSyncState(instanceId);
        break;
      }

      // Alimenta cache de entidades e telefones passivos antes de despachar eventos
      const users = Array.isArray(diff.users) ? diff.users : [];
      const chats = Array.isArray(diff.chats) ? diff.chats : [];

      if (users.length || chats.length) {
        try {
          (client as any)._entityCache?.add([...users, ...chats]);
          (client.session as any)?.processEntities?.({ users, chats });
          handlers.onUsersDiscovered?.(users);
        } catch {}
      }

      const entities = new Map<string, any>();
      for (const x of [...users, ...chats]) {
        try {
          entities.set(utils.getPeerId(x), x);
        } catch {}
      }

      const updateWrapper: any = { _entities: entities };

      // 1. Mensagens novas recuperadas diretamente em newMessages
      const newMessages = Array.isArray(diff.newMessages) ? diff.newMessages : [];
      for (const msg of newMessages) {
        if (msg instanceof Api.Message || msg?.className === 'Message') {
          try {
            const ev = new NewMessageEvent(msg, updateWrapper);
            (ev as any)._setClient(client);
            recoveredCount++;
            await handlers.onNewMessage(instanceId, ev, client);
          } catch (msgErr) {
            console.warn(`[UpdatesSync] [${instanceId}] Erro ao processar newMessage recuperada:`, msgErr);
          }
        }
      }

      // 2. Outros updates (mensagens editadas, deleções, chamadas, etc.)
      const otherUpdates = Array.isArray(diff.otherUpdates) ? diff.otherUpdates : [];
      for (const u of otherUpdates) {
        try {
          if (
            (u instanceof Api.UpdateNewMessage ||
              u instanceof Api.UpdateNewChannelMessage ||
              u?.className === 'UpdateNewMessage' ||
              u?.className === 'UpdateNewChannelMessage') &&
            (u.message instanceof Api.Message || u.message?.className === 'Message')
          ) {
            const ev = new NewMessageEvent(u.message, Object.assign(u, { _entities: entities }));
            (ev as any)._setClient(client);
            recoveredCount++;
            await handlers.onNewMessage(instanceId, ev, client);
          } else if (
            (u instanceof Api.UpdateEditMessage ||
              u instanceof Api.UpdateEditChannelMessage ||
              u?.className === 'UpdateEditMessage' ||
              u?.className === 'UpdateEditChannelMessage') &&
            (u.message instanceof Api.Message || u.message?.className === 'Message')
          ) {
            const ev = new EditedMessageEvent(u.message, Object.assign(u, { _entities: entities }));
            (ev as any)._setClient(client);
            recoveredCount++;
            await handlers.onEditedMessage(instanceId, ev, client);
          } else {
            await handlers.onRawUpdate(instanceId, u, client);
          }
        } catch (uErr) {
          console.warn(`[UpdatesSync] [${instanceId}] Erro ao processar otherUpdate recuperado:`, uErr);
        }
      }

      // Atualiza estado para próximo slice ou conclusão
      const nextState = diff.state || diff.intermediateState;
      if (nextState) {
        if (typeof nextState.pts === 'number') entry.pts = nextState.pts;
        if (typeof nextState.qts === 'number') entry.qts = nextState.qts;
        if (typeof nextState.date === 'number') entry.date = nextState.date;
        if (typeof nextState.seq === 'number') entry.seq = nextState.seq;
      }
      entry.lastSyncAt = Date.now();

      if (diff instanceof Api.updates.Difference || diff.className === 'updates.Difference') {
        break;
      }
    }

    if (recoveredCount > 0) {
      console.log(
        `[UpdatesSync] [${instanceId}] 🔄 Catch-up (${reason}) concluiu com ${recoveredCount} mensagem(ns) verificada(s). pts=${entry.pts}`
      );
    }
  } catch (err: any) {
    const msg = String(err?.message || '');
    if (err?.seconds) {
      entry.floodUntil = Date.now() + (Number(err.seconds) + 2) * 1000;
      console.warn(`[UpdatesSync] [${instanceId}] FloodWait de ${err.seconds}s em GetDifference.`);
    } else if (!msg.includes('timeout')) {
      console.warn(`[UpdatesSync] [${instanceId}] Falha em syncMissedUpdates (${reason}): ${msg}`);
    }
  } finally {
    entry.isSyncing = false;
  }
}

/**
 * Watchdog global único para verificar periodicamente se alguma instância
 * perdeu sequência sem ser notificada pelo socket.
 */
function ensureWatchdogStarted(): void {
  if (globalForSync.__tgWatchdogStarted) return;
  globalForSync.__tgWatchdogStarted = true;

  const timer = setInterval(async () => {
    const now = Date.now();
    const staleIds: string[] = [];

    for (const [instanceId, entry] of syncEntries.entries()) {
      if (
        entry.client?.connected &&
        !(entry.client as any)._destroyed &&
        !(entry.client as any)._sender?.isReconnecting &&
        !entry.isSyncing &&
        (!entry.floodUntil || now >= entry.floodUntil) &&
        now - entry.lastSyncAt >= STALE_SYNC_MS
      ) {
        staleIds.push(instanceId);
      }
    }

    // Executa em pequenos lotes de até 5 instâncias por vez para evitar picos
    const batchSize = 5;
    for (let i = 0; i < staleIds.length; i += batchSize) {
      const batch = staleIds.slice(i, i + batchSize);
      await Promise.allSettled(batch.map((id) => syncMissedUpdates(id, 'watchdog')));
    }
  }, WATCHDOG_INTERVAL_MS);

  // Não impede o encerramento limpo do processo Node.js
  if (typeof timer.unref === 'function') {
    timer.unref();
  }
}
