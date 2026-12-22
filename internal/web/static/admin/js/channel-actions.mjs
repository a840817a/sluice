// The channel actions that ask before they act: start or restart, stop, turn
// into a VOD, and restore to live. What each is called, what its dialog says
// and how its outcome is told follow from the channel's state, so the button,
// the dialog and the toast agree. No DOM access, so it can be tested directly.

import { historyDeletes } from './channel-form.mjs';
import * as fmt from './format.mjs';
import { t } from './i18n.mjs';

/**
 * What an action is called for a channel with this status: on its button, and
 * on the button that confirms it. The server has one restart action, which on
 * a channel that is not running starts it; a failed conversion is tried again.
 */
export function actionLabel(action, status) {
  switch (action) {
    case 'restart': return status.running ? t('actionRestart') : t('actionStart');
    case 'vod': return status.mode === 'vod_failed' ? t('actionRetry') : t('actionVod');
    case 'stop': return t('actionStop');
    default: return t('actionRestore');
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
      ? [t('restartBodyVod'), t('startBodyVod')]
      : [t('restartBodyLive'), t('startBodyLive')];
    return {
      ask: { title: t('askActionTitle', label, name), body: [status.running ? restarts : starts] },
      done: status.running ? t('actionDoneRestart') : t('actionDoneStart'),
      failed: status.running ? t('actionFailedRestart') : t('actionFailedStart'),
    };
  },

  stop: name => ({
    ask: {
      title: t('stopTitle', name),
      body: [t('stopBody')],
    },
    done: t('stopDone'),
    failed: t('stopFailed'),
  }),

  vod: (name, { status }) => ({
    // A failed conversion is retried from the item, so the dialog says it is a
    // second try; the first one says what the conversion does.
    ask: status.mode === 'vod_failed'
      ? {
        title: t('vodRetryTitle', name),
        body: [t('vodRetryBody')],
      }
      : {
        title: t('vodTitle', name),
        body: [t('vodBody')],
      },
    done: t('vodDone'),
    failed: t('vodFailed'),
  }),

  // The channel comes back under the history its status reports, so that one
  // says what is deleted (channel.Manager.RestoreToLive).
  'restore-live'(name, { status }, cleanup) {
    const { mode } = status.history || {};
    const deletes = historyDeletes(mode, cleanup);
    let warning = '';
    if (deletes) warning = deletes === 'limited' ? t('restoreWarningLimited') : t('restoreWarningWindow');
    return {
      ask: {
        title: t('restoreTitle', name),
        body: [deletes ? t('restoreBodyDeletes') : t('restoreBodyKeeps')],
        warning,
        destructive: !!deletes,
      },
      done: t('restoreDone'),
      failed: t('restoreFailed'),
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
