import { TelegramClient, Api } from 'telegram';
import { StringSession } from 'telegram/sessions';
import { prisma } from '../db';
import {
  handleNewMessage,
  handleEditedMessage,
  handleRawEvent,
  cacheDiscoveredUsers,
} from './eventHandler';
import { NewMessage } from 'telegram/events/NewMessage';
import { EditedMessage } from 'telegram/events/EditedMessage';
import { Raw } from 'telegram/events/Raw';
import { LogLevel } from 'telegram/extensions/Logger';
import { applyGramJsPatches } from './gramjsPatch';
import {
  registerClientSync,
  unregisterClientSync,
  initSyncState,
  syncMissedUpdates,
} from './updatesSync';

// Garante aplicação dos patches de resiliência do GramJS antes de qualquer conexão MTProto
applyGramJsPatches();

const apiId = parseInt(process.env.TELEGRAM_API_ID || '0', 10);
const apiHash = process.env.TELEGRAM_API_HASH || '';

export function isFatalSessionError(err: any): boolean {
  const msg = String(err?.errorMessage || err?.message || err || '');
  return (
    msg.includes('AUTH_KEY_DUPLICATED') ||
    msg.includes('AUTH_KEY_UNREGISTERED') ||
    msg.includes('SESSION_REVOKED') ||
    msg.includes('USER_DEACTIVATED') ||
    msg.includes('AUTH_KEY_PERM_EMPTY')
  );
}

export class TelegramClientManager {
  private clients: Map<string, TelegramClient> = new Map();
  private connectingClients: Map<string, Promise<TelegramClient>> = new Map();

  private attachHandlersAndHooks(instanceId: string, client: TelegramClient): void {
    client.addEventHandler((event) => handleNewMessage(instanceId, event, client), new NewMessage({}));
    client.addEventHandler((event) => handleEditedMessage(instanceId, event, client), new EditedMessage({}));
    client.addEventHandler((event) => handleRawEvent(instanceId, event, client), new Raw({}));

    // Captura erros internos do loop de rede do GramJS e invalida apenas em erros fatais de sessão
    client.onError = async (err: any) => {
      if (isFatalSessionError(err)) {
        console.error(
          `[TelegramClientManager] ❌ Sessão invalidada no loop de rede para ${instanceId}:`,
          err?.message || err
        );
        await this.removeClient(instanceId).catch(() => {});
        await prisma.instance
          .update({
            where: { id: instanceId },
            data: { status: 'disconnected', session: null },
          })
          .catch(() => {});
      } else {
        console.warn(`[TelegramClientManager] [${instanceId}] Erro transitório no cliente GramJS:`, err?.message || err);
      }
    };

    // Envolve _handleReconnect antes de connect() para que o autoReconnectCallback dispare catch-up (GetDifference)
    const origReconnect = (client as any)._handleReconnect?.bind(client);
    if (typeof origReconnect === 'function') {
      (client as any)._handleReconnect = async () => {
        await origReconnect();
        console.log(`[TelegramClientManager] 🔄 Reconexão concluída para ${instanceId}. Executando GetDifference...`);
        syncMissedUpdates(instanceId, 'reconnect').catch(() => {});
      };
    }
  }

  /**
   * Ativa a sincronização PTS/GetDifference e o pre-warm de diálogos para um cliente já autenticado.
   */
  public activateSyncForInstance(instanceId: string, client?: TelegramClient): void {
    const targetClient = client || this.clients.get(instanceId);
    if (!targetClient) return;

    // Após o connect() inicial bem-sucedido, habilita reconexão infinita em quedas futuras
    if ((targetClient as any)._sender) {
      (targetClient as any)._sender._retries = Infinity;
    }
    (targetClient as any)._connectionRetries = Infinity;

    registerClientSync(instanceId, targetClient, {
      onNewMessage: (id, ev, cl) => handleNewMessage(id, ev, cl),
      onEditedMessage: (id, ev, cl) => handleEditedMessage(id, ev, cl),
      onRawUpdate: (id, upd, cl) => handleRawEvent(id, upd, cl),
      onUsersDiscovered: (users) => cacheDiscoveredUsers(users),
    });

    // Inicializa PTS/seq via GetState e pré-aquece dialogs sem bloquear a requisição
    initSyncState(instanceId).catch(() => {});
    targetClient
      .getDialogs({ limit: 100 })
      .then((dialogs: any) => {
        if (Array.isArray(dialogs)) {
          cacheDiscoveredUsers(dialogs.map((d: any) => d?.entity).filter(Boolean));
        }
      })
      .catch(() => {});
  }

  async getClient(instanceId: string, sessionStr?: string): Promise<TelegramClient> {
    if (this.clients.has(instanceId)) {
      return this.clients.get(instanceId)!;
    }

    // Mutex / In-Flight deduplication para evitar que requisições concorrentes
    // criem múltiplos TelegramClients paralelos com a mesma StringSession (o que causa AUTH_KEY_DUPLICATED)
    if (this.connectingClients.has(instanceId)) {
      return this.connectingClients.get(instanceId)!;
    }

    const connectPromise = (async () => {
      try {
        if (!sessionStr) {
          const instance = await prisma.instance.findUnique({ where: { id: instanceId } });
          if (!instance) throw new Error('Instance not found');
          sessionStr = instance.session || '';
        }

        if (!sessionStr || !sessionStr.trim()) {
          throw new Error('Instance session is empty');
        }

        const session = new StringSession(sessionStr);
        const client = new TelegramClient(session, apiId, apiHash, {
          connectionRetries: 5,
          retryDelay: 1500,
          autoReconnect: true,
        });
        client.setLogLevel(LogLevel.ERROR);

        this.attachHandlersAndHooks(instanceId, client);

        try {
          await client.connect();
        } catch (err: any) {
          if (isFatalSessionError(err)) {
            console.error(
              `[TelegramClientManager] ❌ Sessão invalidada/duplicada no Telegram para ${instanceId}:`,
              err.message
            );
            await prisma.instance
              .update({
                where: { id: instanceId },
                data: { status: 'disconnected', session: null },
              })
              .catch(() => {});
          }
          console.error(`Failed to connect client ${instanceId}:`, err);
          throw err;
        }

        this.clients.set(instanceId, client);
        this.activateSyncForInstance(instanceId, client);
        return client;
      } finally {
        this.connectingClients.delete(instanceId);
      }
    })();

    this.connectingClients.set(instanceId, connectPromise);
    return connectPromise;
  }

  /**
   * Cria um cliente MTProto completamente limpo com nova StringSession vazia
   * para fluxo de envio de código e autenticação de nova sessão.
   * Remove e desconecta qualquer cliente anterior em memória.
   */
  async createAuthClient(instanceId: string): Promise<TelegramClient> {
    await this.removeClient(instanceId);

    const session = new StringSession('');
    const client = new TelegramClient(session, apiId, apiHash, {
      connectionRetries: 5,
      retryDelay: 1500,
      autoReconnect: true,
    });
    client.setLogLevel(LogLevel.ERROR);

    this.attachHandlersAndHooks(instanceId, client);

    await client.connect();
    this.clients.set(instanceId, client);
    return client;
  }

  async removeClient(instanceId: string) {
    this.connectingClients.delete(instanceId);
    unregisterClientSync(instanceId);

    const client = this.clients.get(instanceId);
    if (client) {
      try {
        await client.destroy();
      } catch {
        try {
          await client.disconnect();
        } catch {}
      }
      this.clients.delete(instanceId);
    }
  }

  hasClient(instanceId: string) {
    return this.clients.has(instanceId);
  }

  /**
   * Consulta em tempo real se o cliente MTProto está vivo e autenticado nos servidores do Telegram.
   * Protegido contra falsos positivos: nunca desconecta um cliente ativo por timeout ou erro transitório (-500 / FloodWait).
   */
  async checkClientStatus(instanceId: string, sessionStr?: string | null): Promise<'connected' | 'disconnected'> {
    try {
      if (this.clients.has(instanceId)) {
        const client = this.clients.get(instanceId)!;

        // Se o sender está em reconexão ativa em background, não derruba nem cria outro socket
        if ((client as any)._sender?.isReconnecting) {
          return 'disconnected';
        }

        if (!client.connected) {
          try {
            await Promise.race([
              client.connect(),
              new Promise((_, reject) => setTimeout(() => reject(new Error('Connect timeout')), 2500)),
            ]);
          } catch (connErr: any) {
            if (isFatalSessionError(connErr)) {
              await this.removeClient(instanceId);
              await prisma.instance
                .update({
                  where: { id: instanceId },
                  data: { status: 'disconnected', session: null },
                })
                .catch(() => {});
            }
            return 'disconnected';
          }
        }

        try {
          await Promise.race([
            client.invoke(new Api.updates.GetState()),
            new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Auth timeout')), 2500)),
          ]);
          return 'connected';
        } catch (stateErr: any) {
          if (isFatalSessionError(stateErr)) {
            console.error(
              `[TelegramClientManager] ❌ Sessão inválida no checkClientStatus para ${instanceId}:`,
              stateErr?.message
            );
            await this.removeClient(instanceId);
            await prisma.instance
              .update({
                where: { id: instanceId },
                data: { status: 'disconnected', session: null },
              })
              .catch(() => {});
            return 'disconnected';
          }

          // Erro transitório (timeout sob carga, -500 No workers running, FLOOD_WAIT):
          // Se o socket continua conectado, NÃO derruba o cliente ativo!
          if (client.connected) {
            return 'connected';
          }
          return 'disconnected';
        }
      }

      if (!sessionStr || !sessionStr.trim()) {
        return 'disconnected';
      }

      const client = await Promise.race([
        this.getClient(instanceId, sessionStr),
        new Promise<TelegramClient>((_, reject) => setTimeout(() => reject(new Error('GetClient timeout')), 3500)),
      ]);

      if (!client.connected) {
        return 'disconnected';
      }

      try {
        await Promise.race([
          client.invoke(new Api.updates.GetState()),
          new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Auth timeout')), 2500)),
        ]);
        return 'connected';
      } catch (stateErr: any) {
        if (isFatalSessionError(stateErr)) {
          await this.removeClient(instanceId);
          await prisma.instance
            .update({
              where: { id: instanceId },
              data: { status: 'disconnected', session: null },
            })
            .catch(() => {});
          return 'disconnected';
        }
        return client.connected ? 'connected' : 'disconnected';
      }
    } catch (err: any) {
      if (isFatalSessionError(err)) {
        console.error(
          `[TelegramClientManager] ❌ Sessão invalidada/duplicada no Telegram para ${instanceId}:`,
          err.message
        );
        await this.removeClient(instanceId).catch(() => {});
        await prisma.instance
          .update({
            where: { id: instanceId },
            data: { status: 'disconnected', session: null },
          })
          .catch(() => {});
      } else {
        console.warn(`[TelegramClientManager] checkClientStatus para ${instanceId}:`, err?.message);
      }
      return 'disconnected';
    }
  }

  async reconnectAll() {
    try {
      const instances = await prisma.instance.findMany({
        where: {
          type: 'USER',
          session: { not: null },
        },
      });

      // Reconecta em lotes escalonados de 5 para evitar pico de conexões e saturação do pool no boot
      const batchSize = 5;
      for (let i = 0; i < instances.length; i += batchSize) {
        const batch = instances.slice(i, i + batchSize);
        await Promise.allSettled(
          batch.map(async (instance) => {
            if (!instance.session) return;
            try {
              const client = await this.getClient(instance.id, instance.session);
              const isAuth = client.connected;
              const newStatus = isAuth ? 'connected' : 'disconnected';
              await prisma.instance.update({
                where: { id: instance.id },
                data: { status: newStatus },
              });
            } catch (e: any) {
              console.warn(`[reconnectAll] Falha ao reconectar ${instance.name || instance.id}:`, e?.message);
              const isInvalidSession = isFatalSessionError(e);
              await prisma.instance.update({
                where: { id: instance.id },
                data: {
                  status: 'disconnected',
                  ...(isInvalidSession ? { session: null } : {}),
                },
              });
            }
          })
        );
      }
    } catch (err: any) {
      console.error('[reconnectAll] Erro:', err?.message);
    }
  }
}

const globalForManager = globalThis as unknown as { telegramManager: TelegramClientManager };
export const telegramManager = globalForManager.telegramManager || new TelegramClientManager();
globalForManager.telegramManager = telegramManager;
