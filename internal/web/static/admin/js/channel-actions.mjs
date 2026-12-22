// The channel actions that ask before they act: start or restart, stop, turn
// into a VOD, and restore to live. What each is called, what its dialog says
// and how its outcome is told follow from the channel's state, so the button,
// the dialog and the toast agree. No DOM access, so it can be tested directly.

import { historyDeletes } from './channel-form.mjs';
import * as fmt from './format.mjs';

/**
 * What an action is called for a channel with this status: on its button, and
 * on the button that confirms it. The server has one restart action, which on
 * a channel that is not running starts it; a failed conversion is tried again.
 */
export function actionLabel(action, status) {
  switch (action) {
    case 'restart': return status.running ? '重啟' : '啟動';
    case 'vod': return status.mode === 'vod_failed' ? '重試' : '轉成 VOD';
    case 'stop': return '停止';
    default: return '還原成直播';
  }
}

// action → what to ask about the channel called name, and how to tell that it
// was done or failed.
const SPECS = {
  // A VOD is served from disk and ingests nothing. Its source is not mentioned:
  // a start can still fetch segments that were withheld for want of a key.
  restart(name, { config, status }) {
    const label = actionLabel('restart', status);
    const [restarts, starts] = config.is_vod
      ? ['播放會短暫中斷，頻道會重新載入已錄下的 VOD。',
        '頻道會重新提供已錄下的 VOD，之後 gateway 重新啟動時也會自動啟動它。']
      : ['播放會短暫中斷，頻道會重新連上來源。',
        '頻道會開始擷取來源，之後 gateway 重新啟動時也會自動啟動它。'];
    return {
      ask: { title: `${label}「${name}」？`, body: [status.running ? restarts : starts] },
      done: `已${label}`,
      failed: `${label}失敗`,
    };
  },

  stop: name => ({
    ask: {
      title: `停止「${name}」？`,
      body: ['停止後觀眾無法播放這個頻道。頻道的設定和已錄下的資料都會保留，之後可以按「啟動」重新開始。'],
    },
    done: '已停止',
    failed: '停止失敗',
  }),

  vod: (name, { status }) => ({
    // A failed conversion is retried from the item, so the dialog says it is a
    // second try; the first one says what the conversion does.
    ask: status.mode === 'vod_failed'
      ? {
        title: `再試一次把「${name}」轉成 VOD？`,
        body: ['會用已錄下的片段再試一次。之後可以從「更多」還原成直播。'],
      }
      : {
        title: `把「${name}」轉成 VOD？`,
        body: ['頻道會停止擷取直播，把已錄下的片段轉成 VOD。之後可以從「更多」還原成直播。'],
      },
    done: '已開始轉成 VOD',
    failed: '轉成 VOD 失敗',
  }),

  // The channel comes back under the history its status reports, so that one
  // says what is deleted (channel.Manager.RestoreToLive).
  'restore-live'(name, { status }, cleanup) {
    const { mode } = status.history || {};
    const deletes = historyDeletes(mode, cleanup);
    let warning = '';
    if (deletes) {
      warning = mode === 'limited'
        ? `這個頻道設定為「有上限」：還原後${deletes.when}，${deletes.what}就會被刪除，無法復原。`
        : `還原後，頻道${deletes.when}，${deletes.what}就會被刪除，無法復原。`;
    }
    return {
      ask: {
        title: `把「${name}」還原成直播？`,
        body: [deletes ? '頻道會重新開始擷取直播。' : '頻道會重新開始擷取直播，已錄下的片段不會刪除。'],
        warning,
        destructive: !!deletes,
      },
      done: '已還原成直播',
      failed: '還原成直播失敗',
    };
  },
};

/**
 * The dialog of an action on channel id and the words for its outcome:
 * { ask, done, failed }, ask being what confirmAction takes. channel is the
 * ChannelInfo of the last poll, or null when the list no longer has it;
 * cleanup is the gateway's store.cleanup.
 */
export function actionSpec(action, id, channel, cleanup) {
  const { config = {}, status = {} } = channel || {};
  const spec = SPECS[action](config.title || id, { config, status }, cleanup);
  return { ...spec, ask: { ...spec.ask, confirmLabel: actionLabel(action, status) } };
}

/**
 * The actions by their data-action name, each taking a channel ID.
 * `confirm(options)` resolves to whether the operator agreed; `channel(id)` is
 * the last poll's ChannelInfo and `cleanup()` the gateway's store.cleanup. The
 * list is refreshed only when the gateway did what was asked.
 *
 * From the moment the operator agrees until the request settles, `setBusy(id,
 * action, true)` says that action of that channel is in flight, and false when
 * it is over, whichever way: the page disables its buttons meanwhile, and an
 * action already in flight for the channel is not sent twice.
 */
export function channelActions({ api, confirm, notify, changed, channel, cleanup, setBusy = () => {} }) {
  const inFlight = new Set();
  const run = (action, send) => async id => {
    const key = `${action} ${id}`;
    if (inFlight.has(key)) return;
    const { ask, done, failed } = actionSpec(action, id, channel(id), cleanup());
    if (!(await confirm(ask))) return;
    if (inFlight.has(key)) return;
    inFlight.add(key);
    setBusy(id, action, true);
    try {
      await send(id);
      notify(done, 'ok');
      changed();
    } catch (err) {
      const failure = fmt.failureText(failed, err);
      notify(failure.text, 'err', { detail: failure.detail });
    } finally {
      inFlight.delete(key);
      setBusy(id, action, false);
    }
  };
  return {
    restart: run('restart', id => api.restartChannel(id)),
    stop: run('stop', id => api.stopChannel(id)),
    vod: run('vod', id => api.transitionToVOD(id)),
    'restore-live': run('restore-live', id => api.restoreToLive(id)),
  };
}
