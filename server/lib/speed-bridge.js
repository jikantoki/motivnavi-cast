import { EventEmitter } from 'node:events';

/**
 * YouTube アプリ（スマホ）からの再生速度変更を受け取るためのブリッジ。
 *
 * yt-cast-receiver 2.1.0 は Lounge プロトコルの `setPlaybackSpeed` を処理せず捨ててしまうため、
 * 内部の Session クラスの emit をフックして受信メッセージを横取りし、
 * 速度変更を Player に渡す。逆向きには `onPlaybackSpeedChanged` をスマホへ送る。
 *
 * ライブラリ内部のファイルに依存するので、yt-cast-receiver を更新したら動作確認すること。
 * フックに失敗しても受信機そのものは動く（スマホからの速度変更だけが効かなくなる）。
 *
 * events: 'setSpeed' (speed: number), 'senderReady' ()
 */
class SpeedBridge extends EventEmitter {
  #Message;
  #active = null;

  constructor(Message) {
    super();
    this.#Message = Message;
  }

  /** Session から届いたメッセージ（単体または配列）を見る */
  handle(messages, session) {
    const list = Array.isArray(messages) ? messages : [messages];
    for (const m of list) {
      if (!m || typeof m.name !== 'string') continue;
      switch (m.name) {
        case 'setPlaybackSpeed': {
          this.#active = session;
          const v = Number(m.payload?.playbackSpeed);
          if (Number.isFinite(v) && v > 0) this.emit('setSpeed', v);
          break;
        }
        case 'remoteConnected':
        case 'getNowPlaying':
          // 新しく繋がったスマホに現在の速度を知らせる
          this.#active = session;
          this.emit('senderReady');
          break;
        case 'setPlaylist':
        case 'updatePlaylist':
        case 'play':
        case 'pause':
        case 'seekTo':
        case 'setVolume':
          this.#active = session;
          break;
        default:
          break;
      }
    }
  }

  /** 現在の速度をスマホへ通知する */
  notify(speed) {
    const s = this.#active;
    if (!s) return;
    const msg = new this.#Message(null, 'onPlaybackSpeedChanged', { playbackSpeed: String(speed) });
    s.sendMessage(msg).catch(() => {});
  }

  /** 受信機を止めたときに呼ぶ */
  reset() {
    this.#active = null;
  }
}

let bridgePromise = null;

/** ブリッジを（プロセス内で1回だけ）組み込む。失敗時は null を返す。 */
export function installSpeedBridge(log) {
  bridgePromise ??= (async () => {
    try {
      const entry = import.meta.resolve('yt-cast-receiver');
      const [{ default: Session }, { Message }] = await Promise.all([
        import(new URL('./lib/app/Session.js', entry).href),
        import(new URL('./lib/app/Message.js', entry).href)
      ]);
      if (typeof Session?.prototype?.emit !== 'function' || typeof Message !== 'function') {
        throw new Error('想定外のライブラリ構成です');
      }
      const bridge = new SpeedBridge(Message);
      const origEmit = Session.prototype.emit;
      Session.prototype.emit = function (name, ...args) {
        if (name === 'messages') {
          try {
            bridge.handle(args[0], args[1] || this);
          } catch (err) {
            log.warn(`再生速度メッセージの処理に失敗: ${err.message}`);
          }
        }
        return origEmit.call(this, name, ...args);
      };
      return bridge;
    } catch (err) {
      log.warn(`スマホからの再生速度変更は使えません（${err.message}）。アプリ画面のボタンは使えます`);
      return null;
    }
  })();
  return bridgePromise;
}
