import { MTProtoSender } from 'telegram/network/MTProtoSender';
import { PromisedNetSockets } from 'telegram/extensions/PromisedNetSockets';
import { RPCError } from 'telegram/errors';

const globalForPatch = globalThis as unknown as { __gramJsPatched?: boolean };

/**
 * Mutex leve por instância de socket TCP.
 * Substitui o Mutex global único do GramJS que causava contenção entre múltiplas contas.
 */
class PerSocketMutex {
  private queue: Promise<void> = Promise.resolve();

  run<T>(task: () => T | Promise<T>): Promise<T> {
    const next = this.queue.then(task, task);
    this.queue = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }
}

/**
 * Aplica patches cirúrgicos e idempotentes em runtime nos prototypes do GramJS:
 *
 * 1. MTProtoSender._handleContainer:
 *    Isola exceções por innerMessage. No GramJS original, qualquer RPCError dentro de
 *    um MessageContainer aborta o loop imediatamente e descarta silenciosamente todas as
 *    mensagens/updates subsequentes empacotadas no mesmo container.
 *
 * 2. PromisedNetSockets.receive:
 *    Substitui o Mutex global compartilhado por todas as instâncias por um lock por socket,
 *    eliminando bloqueio cruzado de leitura TCP entre múltiplas contas pessoais.
 */
export function applyGramJsPatches(): void {
  if (globalForPatch.__gramJsPatched) return;
  globalForPatch.__gramJsPatched = true;

  // ── 1. Isolamento de erros em MessageContainer ─────────────────────────────
  const senderProto = MTProtoSender.prototype as any;
  if (typeof senderProto._handleContainer === 'function') {
    senderProto._handleContainer = async function patchedHandleContainer(message: any) {
      this._log?.debug?.('Handling container');
      const messages = message?.obj?.messages;
      if (!Array.isArray(messages)) return;

      for (const innerMessage of messages) {
        try {
          await this._processMessage(innerMessage);
        } catch (e: any) {
          if (e instanceof RPCError) {
            if (e.message === 'AUTH_KEY_UNREGISTERED' || e.message === 'SESSION_REVOKED') {
              this._handleBadAuthKey?.(true);
            } else {
              // Isola o erro RPC da resposta específica para não perder updates reais no mesmo container
              console.warn(
                `[GramJSPatch] RPCError isolado em MessageContainer (${e.message}) — preservando demais mensagens do pacote.`
              );
            }
          } else {
            if (this._client?._errorHandler) {
              await this._client._errorHandler(e).catch(() => {});
            }
            console.error('[GramJSPatch] Erro inesperado em innerMessage de MessageContainer:', e);
          }
        }
      }
    };
  }

  // ── 2. Mutex TCP isolado por socket ─────────────────────────────────────────
  const socketProto = PromisedNetSockets.prototype as any;
  if (typeof socketProto.receive === 'function') {
    socketProto.receive = async function patchedReceive() {
      if (!this.client) return;
      if (!this._instanceMutex) {
        this._instanceMutex = new PerSocketMutex();
      }
      const sockMutex: PerSocketMutex = this._instanceMutex;

      this.client.on('data', (message: Buffer) => {
        sockMutex.run(() => {
          if (this.closed) return;
          this.stream = Buffer.concat([this.stream, message]);
          if (this.resolveRead) {
            this.resolveRead(true);
          }
        }).catch((err) => {
          console.error('[GramJSPatch] Erro no buffer de recebimento TCP:', err);
        });
      });
    };
  }

  console.log('[GramJSPatch] ✅ Patches de resiliência do GramJS aplicados (MessageContainer + PerSocketMutex).');
}
