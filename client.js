/**
 * Browser half of the Feishu bridge plugin.
 *
 * A `conversation.input.dock` entry opens the binding console for the current
 * session: credentials, pairing, connection state, settings, and live activity.
 *
 * It is a plain `__ModuleLoader__` factory, so it needs no build step. Styles
 * use only `--dsw-*` theme tokens (no literal colors), and are rendered as a
 * component-local `<style>` element, so unmounting removes them and both themes
 * resolve.
 *
 * Design direction: a compact **instrument panel**. Status reads as a live
 * signal rather than a label, activity is drawn as a proportional meter instead
 * of a key/value table, and the pairing code is presented as a ticket with a
 * draining countdown. The material language is the host's own — this should feel
 * like a native surface, not a foreign skin.
 *
 * Two token choices are load-bearing and verified against the installed theme:
 *  - A `brand-primary` surface takes `label-primary-foreground` as its text
 *    color, because that token inverts with the theme. `label-on-color` is white
 *    in both themes and would vanish on the dark theme's near-white brand fill.
 *  - Layering uses `bg-mask-*`, because every `bg-layer-*` token is pure white
 *    in the light theme and would be invisible against a white panel.
 *
 * All state comes from the plugin's own Host routes. The panel never receives an
 * app secret; it can only report whether one is stored.
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-feishu',
  factory(require) {
    const React = require('react')
    // The composer seat sets `will-change: transform`, which makes it the
    // containing block for fixed-position descendants. The host's own CSS says
    // every fixed overlay inside the composer must portal to the document body,
    // so the panel does exactly that.
    const { createPortal } = require('react-dom')
    const h = React.createElement

    /** Route paths, mirrored from the Host half. */
    const ROUTES = {
      status: '/dsh-feishu/status',
      pair: '/dsh-feishu/pair',
      cancelPairing: '/dsh-feishu/pair/cancel',
      start: '/dsh-feishu/start',
      stop: '/dsh-feishu/stop',
      settings: '/dsh-feishu/settings',
      unbind: '/dsh-feishu/unbind',
      retry: '/dsh-feishu/retry',
      handoffCandidates: '/dsh-feishu/handoff/candidates',
      handoffTake: '/dsh-feishu/handoff/take',
    }

    const NS = 'dshFeishu'

    /**
     * Flat-key dictionaries for the `dshFeishu` namespace.
     *
     * The host's locale service takes one dictionary per language, keyed by the
     * exact string the component passes to `t()`, and falls back through the
     * active language chain to English. Keys are grouped by area so a missing
     * translation is obvious.
     */
    const zh = {
      'title': '飞书机器人',
      'summary': '把当前会话绑定到独立的飞书机器人，并在群里 @ 它时于原话题回复。',
      'open': '飞书',
      'close': '关闭',
      'connected': '已连接',
      'connecting': '连接中',
      'stopped': '已停止',
      'error': '连接异常',
      'notBound': '尚未绑定',
      'live': '实时',
      'bot': '机器人',
      'identity': '标识',
      'appId': 'App ID',
      'appSecret': 'App Secret',
      'appIdHint': '以 cli_ 开头。每个会话使用独立的应用。',
      'appSecretHint': '保存在本机凭据库，保存后不再显示。',
      'verify': '验证并生成配对码',
      'verifying': '验证中…',
      'pairCode': '配对码',
      'pairCodeHint': '五分钟内，在目标群里 @ 这个机器人并发送该配对码。',
      'pairExpiresIn': '剩余',
      'pairExpired': '配对码已过期。取消后重新验证即可获得新的配对码。',
      'cancelPairing': '取消',
      'copy': '复制',
      'copied': '已复制',
      'bound': '已绑定群',
      'tier': '授权档位',
      'tierHint': '决定 AI 处理群任务时可以自主到什么程度。',
      'tier.A': '中等及以下',
      'tier.B': '中上及以下',
      'tier.S': '自主判断',
      'delivery': '消息投递方式',
      'deliveryHint': '会话忙碌时，新任务怎么处理。',
      'delivery.queue': '排队（各自独立回合）',
      'delivery.steer': '插队（并入当前回合）',
      'delivery.queueNote': '新消息等当前任务做完再处理，互不干扰。',
      'delivery.steerNote': '新消息在下一个步骤立即并入当前回合，响应更快，但会和进行中的工作混在一起。',
      'autoAck': '收到即确认',
      'autoAckHint': '消息到达时插件立刻在群里回「已收到」，不用等 AI 读完任务。约 0.5 秒，而不是十几秒。',
      'autoAckNote': '会向群里发一条固定文案的确认消息。',
      'allowBots': '接收其他机器人直接 @',
      'allowBotsHint': '需要应用开通 im:message.group_at_msg.include_bot:readonly。',
      'start': '开始监听',
      'stop': '停止监听',
      'unbind': '解除绑定',
      'unbindConfirm': '解除当前会话的飞书绑定？已保存的凭据和任务记录会被删除。',
      'tasks': '活动',
      'pending': '待处理',
      'replied': '已回复',
      'deliveryFailed': '未能投递的任务',
      'retry': '重新投递',
      'accepted': '已接收',
      'filtered': '已过滤',
      'noActivity': '还没有事件。在群里 @ 机器人即可开始。',
      'countersReset': '本连接期间还没有新事件，已有 {count} 条历史任务。',
      'filterReasons': '被过滤的原因',
      'filterReason.invalid_settings': '绑定设置不完整',
      'filterReason.wrong_event_type': '不是消息接收事件',
      'filterReason.missing_message': '事件里没有消息',
      'filterReason.invalid_chat_id': '群标识格式不正确',
      'filterReason.invalid_message_id': '消息标识格式不正确',
      'filterReason.wrong_chat_type': '不是群聊',
      'filterReason.other_chat': '发在其他群',
      'filterReason.non_human_sender': '其他机器人发送（未开启）',
      'filterReason.missing_sender_id': '缺少发送者标识',
      'filterReason.own_sender': '机器人自己的消息',
      'filterReason.invalid_content': '消息正文无法解析',
      'filterReason.no_bot_mention': '没有 @ 这个机器人',
      'filterReason.pairing_mismatch': '配对码不匹配',
      'filterReason.invalid_root_id': '话题标识格式不正确',
      'filterReason.filtered_unknown': '其他过滤条件',
      'setupTitle': '接入机器人',
      'handoffTitle': '接力已有机器人',
      'handoffHint': '本机已有配置好的机器人，可以直接沿用，不用重新填写 App ID 和 Secret。',
      'handoffMeta': '{jobs} 条任务 · 档位 {tier}',
      'handoffTake': '接力',
      'handoffWarning': '接力后原会话会解除绑定并停止接收消息，未完成的任务记录会转到当前会话。',
      'setupStep1': '为本会话创建飞书应用',
      'setupStep2': '填入 App ID 与 App Secret',
      'setupStep3': '在目标群里发送配对码',
      'failed': '操作失败',
      'noSession': '请先打开一个会话再配置它的飞书机器人。',
      'pendingCount': '{count} 待处理',
      'pairCountdown': '剩余 {time} · 机器人：{name}',
      'botLabel': '机器人：{name}',
      'tierOption': '{tier} · {label}',
    }

    /** English dictionary; the key set must match `zh` exactly. */
    const en = {
      'title': 'Feishu bot',
      'summary': "Binds this session to its own Feishu bot and answers the group's @ mentions in thread.",
      'open': 'Feishu',
      'close': 'Close',
      'connected': 'Connected',
      'connecting': 'Connecting',
      'stopped': 'Stopped',
      'error': 'Connection error',
      'notBound': 'Not bound',
      'live': 'Live',
      'bot': 'Bot',
      'identity': 'Identifiers',
      'appId': 'App ID',
      'appSecret': 'App secret',
      'appIdHint': 'Starts with cli_. Create one app per session.',
      'appSecretHint': 'Kept in the local credential store. Never shown again.',
      'verify': 'Verify and generate code',
      'verifying': 'Verifying…',
      'pairCode': 'Pairing code',
      'pairCodeHint': 'Within 5 minutes, @ this bot in the group and send this code.',
      'pairExpiresIn': 'Expires in',
      'pairExpired': 'This code expired. Cancel and verify again for a new one.',
      'cancelPairing': 'Cancel',
      'copy': 'Copy',
      'copied': 'Copied',
      'bound': 'Group',
      'tier': 'Automation tier',
      'tierHint': 'How much the agent may do on its own for a group task.',
      'tier.A': 'Medium',
      'tier.B': 'Medium-high',
      'tier.S': 'Autonomous',
      'delivery': 'Delivery mode',
      'deliveryHint': 'What happens to a new task while the session is busy.',
      'delivery.queue': 'Queue (own turn)',
      'delivery.steer': 'Interject (join turn)',
      'delivery.queueNote': 'A new message waits for the current task to finish, so the two never mix.',
      'delivery.steerNote': 'A new message joins the running turn at its next step. Faster, but it shares context with work already in progress.',
      'autoAck': 'Confirm receipt immediately',
      'autoAckHint': 'The plugin answers "received" the moment a message arrives, without waiting for the model to read the task. About half a second instead of ten or more.',
      'autoAckNote': 'Sends one fixed-text message to the group.',
      'allowBots': 'Accept direct @ from other bots',
      'allowBotsHint': 'Needs im:message.group_at_msg.include_bot:readonly.',
      'start': 'Start',
      'stop': 'Stop',
      'unbind': 'Unbind',
      'unbindConfirm': "Unbind this session's bot? Saved credentials and task records are removed.",
      'tasks': 'Activity',
      'pending': 'Pending',
      'replied': 'Replied',
      'deliveryFailed': 'Could not be delivered',
      'retry': 'Retry',
      'accepted': 'Accepted',
      'filtered': 'Filtered',
      'noActivity': 'No events yet. @ the bot in the group to start.',
      'countersReset': 'No new events on this connection. {count} earlier tasks are on record.',
      'filterReasons': 'Filtered because',
      'filterReason.invalid_settings': 'Binding settings incomplete',
      'filterReason.wrong_event_type': 'Different event type',
      'filterReason.missing_message': 'No message in event',
      'filterReason.invalid_chat_id': 'Malformed group id',
      'filterReason.invalid_message_id': 'Malformed message id',
      'filterReason.wrong_chat_type': 'Not a group chat',
      'filterReason.other_chat': 'Different group',
      'filterReason.non_human_sender': 'Another bot (disabled)',
      'filterReason.missing_sender_id': 'Missing sender id',
      'filterReason.own_sender': "The bot's own message",
      'filterReason.invalid_content': 'Unusable message body',
      'filterReason.no_bot_mention': 'Bot not @-mentioned',
      'filterReason.pairing_mismatch': 'Code did not match',
      'filterReason.invalid_root_id': 'Malformed thread id',
      'filterReason.filtered_unknown': 'Another filter',
      'setupTitle': 'Connect a bot',
      'handoffTitle': 'Reuse an existing bot',
      'handoffHint': 'A bot is already configured on this machine. Take it over instead of entering the App ID and secret again.',
      'handoffMeta': '{jobs} task(s) · tier {tier}',
      'handoffTake': 'Take over',
      'handoffWarning': 'The original session will unbind and stop receiving messages; its task records move to this session.',
      'setupStep1': 'Create a Feishu app for this session',
      'setupStep2': 'Paste its App ID and secret',
      'setupStep3': 'Send the code from the target group',
      'failed': 'Action failed',
      'noSession': 'Open a session to configure its Feishu bot.',
      'pendingCount': '{count} pending',
      'pairCountdown': 'Expires in {time} · Bot: {name}',
      'botLabel': 'Bot: {name}',
      'tierOption': '{tier} · {label}',
    }

    /**
     * One stylesheet, scoped by a plugin prefix.
     *
     * Every color, radius, shadow, and type ramp comes from a `--dsw-*` token the
     * running theme actually declares, so light and dark both resolve without
     * literal fallbacks that would be wrong in one of the two.
     */
    const STYLES = `
      /* ---- dock card -----------------------------------------------------
         The composer dock hosts full-width cards, not inline chips: Todo, Goal
         and Queue all render a 36px elevated strip on the menu surface. This
         entry follows that shape so it reads as part of the same family rather
         than a stray text button. */
      .dshFeishu_dock {
        box-sizing: border-box;
        width: calc(
          100%
          - var(--dsh-composer-side-clearance) - var(--dsh-composer-side-clearance)
          - var(--dsh-composer-dock-inset) - var(--dsh-composer-dock-inset)
          - var(--dsh-composer-dock-inset) - var(--dsh-composer-dock-inset)
        );
        margin: 0 auto;
      }
      .dshFeishu_card {
        position: relative; isolation: isolate; box-sizing: border-box;
        display: flex; align-items: center; gap: 10px;
        width: 100%;
        max-width: calc(var(--dsh-composer-card-max-width) - 4 * var(--dsh-composer-dock-inset));
        min-height: 36px;
        margin: 0 auto;
        padding: 4px 5px 4px 12px;
        border: 0; border-radius: var(--dsw-radius-md);
        --dsw-elevation-stroke-color: var(--dsw-alias-border-l1);
        box-shadow: var(--dsw-elevation-panel);
        background: transparent; color: var(--dsw-alias-label-primary);
        font: inherit; text-align: left; cursor: pointer;
        transition: background-color .16s ease;
      }
      .dshFeishu_card::before {
        position: absolute; z-index: -1; inset: 0;
        border-radius: inherit;
        background: var(--dsw-specific-menu);
        backdrop-filter: var(--dsw-menu-backdrop-filter);
        content: ''; pointer-events: none;
      }
      .dshFeishu_card:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; }

      /* ---- brand glyph --------------------------------------------------- */
      .dshFeishu_glyph {
        flex: none; display: grid; place-items: center;
        width: 22px; height: 22px; border-radius: var(--dsw-radius-xs);
        background: var(--dsw-alias-brand-primary);
        /* This token inverts with the theme, so the mark stays legible on the
           near-white brand fill the dark theme uses. */
        color: var(--dsw-alias-label-primary-foreground);
        font: var(--dsw-font-xxxs-strong-11); line-height: 1;
      }

      /* ---- card text ----------------------------------------------------- */
      .dshFeishu_label {
        flex: none; font-size: 13px; line-height: 24px; font-weight: 500;
        color: var(--dsw-alias-label-primary);
      }
      .dshFeishu_caption {
        flex: 1; min-width: 0; overflow: hidden;
        font-size: 13px; line-height: 20px;
        color: var(--dsw-alias-label-primary-dimmed);
        text-overflow: ellipsis; white-space: nowrap;
      }

      /* ---- status lamp --------------------------------------------------- */
      .dshFeishu_lamp { position: relative; flex: none; width: 6px; height: 6px; border-radius: 50%; background: var(--dsw-alias-state-idle-primary); }
      .dshFeishu_lamp[data-state="connected"] { background: var(--dsw-alias-state-success-primary); }
      .dshFeishu_lamp[data-state="connecting"] { background: var(--dsw-alias-state-warn-primary); }
      .dshFeishu_lamp[data-state="error"] { background: var(--dsw-alias-state-error-primary); }
      .dshFeishu_lamp[data-state="connected"]::after,
      .dshFeishu_lamp[data-state="connecting"]::after {
        content: ''; position: absolute; inset: 0; border-radius: 50%;
        background: inherit; animation: dshFeishuPulse 2.2s cubic-bezier(.22,.61,.36,1) infinite;
      }
      @keyframes dshFeishuPulse {
        0% { transform: scale(1); opacity: .5; }
        70%, 100% { transform: scale(3); opacity: 0; }
      }

      /* ---- trailing badge and chevron ------------------------------------ */
      .dshFeishu_badge {
        flex: none; display: inline-flex; align-items: center; justify-content: center;
        min-width: 18px; height: 18px; padding: 0 5px;
        border-radius: 999px; corner-shape: round;
        background: var(--dsw-alias-brand-primary); color: var(--dsw-alias-label-primary-foreground);
        font: var(--dsw-font-xxxs-strong-11); font-variant-numeric: tabular-nums;
      }
      .dshFeishu_chevron {
        flex: none; display: grid; place-items: center;
        width: 28px; height: 28px; border-radius: 999px; corner-shape: round;
        color: var(--dsw-alias-label-tertiary);
        transition: transform .18s cubic-bezier(.22,.61,.36,1), color .16s ease;
      }
      .dshFeishu_card:hover .dshFeishu_chevron { color: var(--dsw-alias-label-secondary); }
      .dshFeishu_card[aria-expanded="true"] .dshFeishu_chevron { transform: rotate(180deg); color: var(--dsw-alias-label-primary); }

      /* ---- panel shell --------------------------------------------------- */
      .dshFeishu_panel {
        position: fixed; z-index: 60; right: 16px; bottom: 92px;
        width: min(404px, calc(100vw - 32px)); max-height: min(76vh, 690px);
        overflow-y: auto; overscroll-behavior: contain;
        display: flex; flex-direction: column; gap: 0;
        border-radius: var(--dsw-radius-lg);
        /* bg-overlay is the host's translucent scrim (a mid grey in the dark
           theme), not a surface. Host popovers sit on bg-base, so this does too. */
        background: var(--dsw-alias-bg-base);
        border: 1px solid var(--dsw-alias-border-l1);
        box-shadow: var(--dsw-elevation-prominent);
        color: var(--dsw-alias-label-primary);
        font: var(--dsw-font-xs-13);
      }
      .dshFeishu_panel::-webkit-scrollbar { width: 8px; }
      .dshFeishu_panel::-webkit-scrollbar-thumb { border-radius: var(--dsw-radius-xs); background: var(--dsw-alias-scrollbar-bg-l1); }
      .dshFeishu_panel::-webkit-scrollbar-thumb:hover { background: var(--dsw-alias-scrollbar-hover-l1); }
      .dshFeishu_panel > * { animation: dshFeishuRise .32s cubic-bezier(.22,.61,.36,1) backwards; }
      .dshFeishu_panel > *:nth-child(1) { animation-delay: 0ms; }
      .dshFeishu_panel > *:nth-child(2) { animation-delay: 30ms; }
      .dshFeishu_panel > *:nth-child(3) { animation-delay: 60ms; }
      .dshFeishu_panel > *:nth-child(4) { animation-delay: 90ms; }
      .dshFeishu_panel > *:nth-child(5) { animation-delay: 120ms; }
      .dshFeishu_panel > *:nth-child(n+6) { animation-delay: 150ms; }
      @keyframes dshFeishuRise {
        from { opacity: 0; transform: translateY(6px); }
        to { opacity: 1; transform: none; }
      }
      @media (prefers-reduced-motion: reduce) {
        .dshFeishu_panel > *, .dshFeishu_lamp::after { animation: none !important; }
      }

      /* ---- header -------------------------------------------------------- */
      .dshFeishu_header {
        position: sticky; top: 0; z-index: 1;
        display: flex; align-items: center; gap: 11px;
        padding: 14px 14px 12px;
        background: var(--dsw-alias-bg-base);
        border-bottom: 1px solid var(--dsw-alias-border-l1);
      }
      .dshFeishu_monogram {
        flex: none; display: grid; place-items: center; width: 34px; height: 34px;
        border-radius: var(--dsw-radius-md);
        background: var(--dsw-alias-brand-primary);
        /* Same pairing as the host's primary button: this token flips with the
           theme, so the glyph stays legible on a near-white brand surface. */
        color: var(--dsw-alias-label-primary-foreground);
        font: var(--dsw-font-m-18); line-height: 1;
      }
      .dshFeishu_heading { display: flex; flex-direction: column; gap: 1px; min-width: 0; flex: 1; }
      .dshFeishu_title { font: var(--dsw-font-s-strong-14); }
      .dshFeishu_summary {
        font: var(--dsw-font-xxs-12); color: var(--dsw-alias-label-tertiary);
        overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
      }
      .dshFeishu_close {
        flex: none; display: grid; place-items: center; width: 26px; height: 26px;
        border: 0; border-radius: var(--dsw-radius-sm); background: transparent;
        color: var(--dsw-alias-label-tertiary); font-size: 17px; line-height: 1; cursor: pointer;
        transition: background-color .16s ease, color .16s ease;
      }
      .dshFeishu_close:hover { color: var(--dsw-alias-label-primary); background: var(--dsw-alias-interactive-bg-hover); }

      /* ---- status strip -------------------------------------------------- */
      .dshFeishu_strip {
        display: flex; align-items: center; gap: 8px;
        padding: 9px 14px;
        /* Every bg-layer token is pure white in the light theme, so a layer there
           is invisible against the panel. The mask tokens are a translucent ink
           in both themes, which gives one reliable step. */
        background: var(--dsw-alias-bg-mask-2);
        border-bottom: 1px solid var(--dsw-alias-border-l1);
        font: var(--dsw-font-xxs-12);
      }
      .dshFeishu_stripLabel { color: var(--dsw-alias-label-secondary); font-weight: 500; }
      .dshFeishu_stripSpacer { flex: 1; }
      .dshFeishu_stripMeta { color: var(--dsw-alias-label-tertiary); font-variant-numeric: tabular-nums; }
      .dshFeishu_stripTag {
        padding: 1px 6px; border-radius: var(--dsw-radius-xs);
        border: 1px solid var(--dsw-alias-border-l1);
        color: var(--dsw-alias-label-tertiary); font: var(--dsw-font-xxxs-11);
      }

      /* ---- sections ------------------------------------------------------ */
      .dshFeishu_section { display: flex; flex-direction: column; gap: 10px; padding: 14px; border-bottom: 1px solid var(--dsw-alias-border-l1); }
      .dshFeishu_section:last-child { border-bottom: 0; }
      .dshFeishu_sectionTitle {
        display: flex; align-items: center; gap: 8px;
        font: var(--dsw-font-xxxs-strong-11);
        letter-spacing: .07em; text-transform: uppercase;
        color: var(--dsw-alias-label-tertiary);
      }
      .dshFeishu_sectionTitle::after {
        content: ''; flex: 1; height: 1px; background: var(--dsw-alias-border-l1);
      }

      /* ---- setup steps --------------------------------------------------- */
      .dshFeishu_steps { display: flex; flex-direction: column; gap: 7px; }
      .dshFeishu_step { display: flex; align-items: flex-start; gap: 9px; color: var(--dsw-alias-label-secondary); font: var(--dsw-font-xxs-12); }
      .dshFeishu_stepNo {
        flex: none; display: grid; place-items: center; width: 17px; height: 17px; margin-top: 1px;
        border-radius: 50%; background: var(--dsw-alias-bg-mask-2);
        border: 1px solid var(--dsw-alias-border-l2);
        color: var(--dsw-alias-label-tertiary); font: var(--dsw-font-xxxs-strong-11);
      }

      /* ---- fields -------------------------------------------------------- */
      .dshFeishu_field { display: flex; flex-direction: column; gap: 5px; }
      .dshFeishu_label { font: var(--dsw-font-xxs-strong-12); color: var(--dsw-alias-label-primary); }
      .dshFeishu_hint { font: var(--dsw-font-xxxs-11); color: var(--dsw-alias-label-tertiary); }
      .dshFeishu_input {
        width: 100%; box-sizing: border-box; padding: 7px 10px;
        border-radius: var(--dsw-radius-sm);
        border: 1px solid var(--dsw-alias-border-l2);
        background: var(--dsw-alias-bg-mask-2);
        color: var(--dsw-alias-label-primary);
        font: var(--dsw-font-xxs-12);
        transition: border-color .16s ease, box-shadow .16s ease;
      }
      .dshFeishu_input::placeholder { color: var(--dsw-alias-label-tertiary); }
      .dshFeishu_input:focus-visible { outline: none; border-color: var(--dsw-alias-brand-primary); box-shadow: 0 0 0 3px var(--dsw-alias-bg-mask-1); }
      .dshFeishu_input[data-mono="true"] { font-family: var(--dsw-font-markdown-code-font-family); }

      /* ---- buttons ------------------------------------------------------- */
      .dshFeishu_actions { display: flex; align-items: center; gap: 8px; }
      .dshFeishu_button {
        display: inline-flex; align-items: center; justify-content: center; gap: 6px;
        padding: 7px 13px; border-radius: var(--dsw-radius-sm);
        border: 1px solid var(--dsw-alias-border-l2);
        background: var(--dsw-alias-bg-mask-2);
        color: var(--dsw-alias-label-primary);
        font: var(--dsw-font-xxs-strong-12); cursor: pointer;
        transition: background-color .16s ease, border-color .16s ease, opacity .16s ease;
      }
      .dshFeishu_button:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); border-color: var(--dsw-alias-border-l3); }
      .dshFeishu_button:active:not(:disabled) { background: var(--dsw-alias-interactive-bg-active); }
      .dshFeishu_button:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; }
      .dshFeishu_button:disabled { opacity: .45; cursor: default; }
      .dshFeishu_button[data-kind="primary"] {
        background: var(--dsw-alias-button-primary-fill);
        /* Matches the host's own primary button: this foreground token is the
           one that inverts with the theme, so the label never disappears. */
        color: var(--dsw-alias-label-primary-foreground);
        border-color: transparent; flex: 1;
      }
      .dshFeishu_button[data-kind="primary"]:hover:not(:disabled) { background: var(--dsw-alias-button-primary-hover); border-color: transparent; }
      /* A disabled primary keeps the brand silhouette as an outline instead of a
         flat grey slab, so it reads as "not yet available" rather than broken. */
      .dshFeishu_button[data-kind="primary"]:disabled {
        background: transparent;
        color: var(--dsw-alias-label-tertiary);
        border-color: var(--dsw-alias-border-l2);
        opacity: 1;
      }
      .dshFeishu_button[data-kind="ghost"] { background: transparent; border-color: transparent; color: var(--dsw-alias-label-tertiary); }
      .dshFeishu_button[data-kind="ghost"]:hover:not(:disabled) { color: var(--dsw-alias-label-primary); background: var(--dsw-alias-interactive-bg-hover); }
      .dshFeishu_button[data-kind="danger"] { color: var(--dsw-alias-state-error-primary); border-color: var(--dsw-alias-border-l1); }
      .dshFeishu_button[data-kind="danger"]:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover-danger); border-color: var(--dsw-alias-state-error-secondary); }
      .dshFeishu_button[data-size="sm"] { padding: 4px 9px; font: var(--dsw-font-xxxs-strong-11); }

      /* ---- pairing ticket ------------------------------------------------ */
      .dshFeishu_ticket {
        display: flex; flex-direction: column; gap: 10px;
        padding: 13px; border-radius: var(--dsw-radius-md);
        background: var(--dsw-alias-bg-mask-2);
        border: 1px solid var(--dsw-alias-border-l2);
      }
      .dshFeishu_codeRow { display: flex; align-items: center; gap: 10px; }
      .dshFeishu_code {
        flex: 1; padding: 9px 0; text-align: center;
        font-family: var(--dsw-font-markdown-code-font-family);
        font-size: 25px; font-weight: 600; line-height: 1.1;
        letter-spacing: .34em; text-indent: .34em;
        color: var(--dsw-alias-label-primary);
        font-variant-numeric: tabular-nums;
      }
      .dshFeishu_code[data-expired="true"] { color: var(--dsw-alias-label-tertiary); text-decoration: line-through; }
      .dshFeishu_meter { position: relative; height: 3px; border-radius: var(--dsw-radius-xs); background: var(--dsw-alias-bg-mask-2); overflow: hidden; }
      .dshFeishu_meterFill {
        position: absolute; inset: 0 auto 0 0; border-radius: inherit;
        background: var(--dsw-alias-brand-primary);
        transition: width 1s linear, background-color .3s ease;
      }
      .dshFeishu_meterFill[data-urgent="true"] { background: var(--dsw-alias-state-warn-primary); }
      .dshFeishu_meterFill[data-expired="true"] { background: var(--dsw-alias-state-error-primary); }

      /* ---- identity plate ------------------------------------------------ */
      .dshFeishu_plate { display: grid; grid-template-columns: auto 1fr; gap: 7px 12px; align-items: baseline; }
      .dshFeishu_plateKey { font: var(--dsw-font-xxxs-11); color: var(--dsw-alias-label-tertiary); }
      .dshFeishu_plateVal {
        font: var(--dsw-font-xxs-12); color: var(--dsw-alias-label-primary);
        overflow-wrap: anywhere; font-variant-numeric: tabular-nums;
      }
      .dshFeishu_plateVal[data-mono="true"] { font-family: var(--dsw-font-markdown-code-font-family); font-size: 11px; color: var(--dsw-alias-label-secondary); }

      /* ---- counters ------------------------------------------------------ */
      .dshFeishu_counters { display: flex; gap: 8px; }
      .dshFeishu_counter {
        flex: 1; display: flex; flex-direction: column; gap: 1px;
        padding: 9px 10px; border-radius: var(--dsw-radius-sm);
        background: var(--dsw-alias-bg-mask-2);
        border: 1px solid var(--dsw-alias-border-l1);
      }
      .dshFeishu_counterVal { font: var(--dsw-font-l-20); font-variant-numeric: tabular-nums; line-height: 1.1; }
      .dshFeishu_counterKey { font: var(--dsw-font-xxxs-11); color: var(--dsw-alias-label-tertiary); }

      /* ---- activity meter ------------------------------------------------ */
      .dshFeishu_meterRows { display: flex; flex-direction: column; gap: 8px; }
      .dshFeishu_meterRow { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
      .dshFeishu_meterHead { display: flex; align-items: baseline; gap: 6px; font: var(--dsw-font-xxxs-11); }
      .dshFeishu_meterHead > span:first-child { color: var(--dsw-alias-label-secondary); }
      .dshFeishu_meterHead > span:last-child { margin-left: auto; color: var(--dsw-alias-label-tertiary); font-variant-numeric: tabular-nums; }
      /* The bar is a flex child of a column stack; without an explicit width it
         shrink-wraps and the fill overflows the panel. */
      .dshFeishu_bar { width: 100%; box-sizing: border-box; height: 4px; border-radius: var(--dsw-radius-xs); background: var(--dsw-alias-bg-mask-2); overflow: hidden; }
      .dshFeishu_barFill { height: 100%; border-radius: inherit; transition: width .5s cubic-bezier(.22,.61,.36,1); }
      .dshFeishu_barFill[data-tone="ok"] { background: var(--dsw-alias-state-success-primary); }
      .dshFeishu_barFill[data-tone="warn"] { background: var(--dsw-alias-state-warn-primary); }
      .dshFeishu_barFill[data-tone="muted"] { background: var(--dsw-alias-label-tertiary); }

      /* ---- reason list --------------------------------------------------- */
      .dshFeishu_reasons { display: flex; flex-direction: column; gap: 5px; }
      .dshFeishu_reason { display: flex; align-items: baseline; gap: 8px; font: var(--dsw-font-xxxs-11); color: var(--dsw-alias-label-tertiary); }
      .dshFeishu_reason > span:last-child { margin-left: auto; font-variant-numeric: tabular-nums; color: var(--dsw-alias-label-secondary); }
      .dshFeishu_reasonDot { flex: none; width: 4px; height: 4px; border-radius: 50%; background: var(--dsw-alias-state-warn-primary); margin-top: 5px; }

      /* ---- notices ------------------------------------------------------- */
      .dshFeishu_alert {
        /* Center the glyph on the first text line: baseline alignment leaves an
           inline SVG sitting visibly high against CJK text. */
        display: flex; align-items: center; gap: 8px;
        padding: 9px 14px;
        background: var(--dsw-alias-bg-mask-1);
        border-bottom: 1px solid var(--dsw-alias-border-l1);
        font: var(--dsw-font-xxs-12); color: var(--dsw-alias-state-error-primary);
        line-height: 1.45;
      }
      .dshFeishu_alert > span { flex: 1; min-width: 0; }
      .dshFeishu_alert[data-tone="warn"] { color: var(--dsw-alias-state-warn-label); }
      .dshFeishu_failItem {
        display: flex; align-items: center; gap: 10px;
        padding: 8px 10px; border-radius: var(--dsw-radius-sm);
        background: var(--dsw-alias-bg-mask-2);
        border: 1px solid var(--dsw-alias-border-l1);
      }
      .dshFeishu_failText { flex: 1; font: var(--dsw-font-xxxs-11); color: var(--dsw-alias-label-secondary); }

      /* ---- segmented control --------------------------------------------- */
      .dshFeishu_seg {
        display: flex; gap: 2px; padding: 2px;
        border-radius: var(--dsw-radius-sm);
        background: var(--dsw-alias-bg-mask-2);
        border: 1px solid var(--dsw-alias-border-l1);
      }
      .dshFeishu_segBtn {
        /* min-width: 0 lets a flex child shrink below its content width, so a
           longer tier label ellipsizes instead of wrapping the row. */
        flex: 1; min-width: 0; padding: 5px 8px; border: 0; border-radius: var(--dsw-radius-xs);
        background: transparent; color: var(--dsw-alias-label-tertiary);
        font: var(--dsw-font-xxxs-strong-11); cursor: pointer;
        white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
        transition: background-color .16s ease, color .16s ease;
      }
      .dshFeishu_segBtn:hover:not(:disabled):not([aria-pressed="true"]) { color: var(--dsw-alias-label-secondary); background: var(--dsw-alias-interactive-bg-hover); }
      .dshFeishu_segBtn[aria-pressed="true"] {
        background: var(--dsw-alias-bg-base);
        color: var(--dsw-alias-label-primary);
        box-shadow: var(--dsw-elevation-soft);
      }
      .dshFeishu_segBtn:disabled { opacity: .5; cursor: default; }
      .dshFeishu_segBtn:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }

      /* ---- switch -------------------------------------------------------- */
      .dshFeishu_switch { display: flex; align-items: flex-start; gap: 9px; cursor: pointer; }
      .dshFeishu_switch input { flex: none; width: 15px; height: 15px; margin: 2px 0 0; accent-color: var(--dsw-alias-brand-primary); cursor: pointer; }
      .dshFeishu_switchText { display: flex; flex-direction: column; gap: 1px; }

      /* ---- empty --------------------------------------------------------- */
      .dshFeishu_empty { display: flex; flex-direction: column; align-items: center; gap: 6px; padding: 16px 8px; text-align: center; }
      .dshFeishu_emptyMark { color: var(--dsw-alias-label-tertiary); opacity: .55; }
      .dshFeishu_emptyText { font: var(--dsw-font-xxs-12); color: var(--dsw-alias-label-tertiary); }
    `

    /** Fetch one route and normalize failures into a message. */
    async function call(path, body) {
      const response = await fetch(path, body === undefined
        ? { method: 'GET', credentials: 'same-origin' }
        : {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
          credentials: 'same-origin',
        })
      let payload = null
      try {
        payload = await response.json()
      } catch {
        payload = null
      }
      if (!response.ok || payload?.ok !== true) {
        throw new Error(payload?.message ?? `HTTP ${response.status}`)
      }
      return payload
    }

    /** A small inline glyph set, drawn with the current text color. */
    const ICONS = {
      check: 'M3 8.5l3.2 3.2L13 4.8',
      alert: 'M8 3v6M8 12.4v.2',
      chevron: 'M4 6.5L8 10.5l4-4',
      inbox: 'M2.5 9.5h3l1 2h3l1-2h3M2.5 9.5V12a1 1 0 0 0 1 1h9a1 1 0 0 0 1-1V9.5M2.5 9.5L4 4h8l1.5 5.5',
    }

    /**
     * One stroked 16px glyph.
     * @param {string} name - key in {@link ICONS}.
     * @param {number} [size] - pixel size.
     */
    function Icon(name, size = 16) {
      return h('svg', {
        width: size, height: size, viewBox: '0 0 16 16', fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.5,
        strokeLinecap: 'round', strokeLinejoin: 'round',
        'aria-hidden': true, focusable: false, style: { flex: 'none' },
      }, h('path', { d: ICONS[name] }))
    }

    /**
     * A labelled section with a hairline rule.
     *
     * Children are rest args (not one array argument) so a call site can mix
     * single elements, arrays, and conditional `null`s freely.
     *
     * @param {string} title - section heading.
     * @param {...unknown} children - section body.
     */
    function Section(title, ...children) {
      return h('div', { className: 'dshFeishu_section', key: title },
        h('div', { className: 'dshFeishu_sectionTitle' }, title),
        ...children.flat())
    }

    /**
     * The dock entry: a compact trigger plus the panel it opens.
     *
     * A thin wrapper decides whether a binding can exist at all, so the inner
     * component can call its hooks unconditionally (the seat can render before
     * a Session exists).
     */
    function FeishuDock(props) {
      // `t` is the locale seat the slot renderer injects because the
      // registration below declares `locale: NS`.
      const t = props.t
      const hasSession = typeof props.sessionId === 'string' && props.sessionId !== ''
      if (!hasSession) {
        return h(React.Fragment, null,
          h('style', null, STYLES),
          h('div', { className: 'dshFeishu_hint' }, t('noSession')))
      }
      return h(FeishuPanel, { sessionId: props.sessionId, t })
    }

    /** The bound-session console: trigger, popover, and every action. */
    function FeishuPanel({ sessionId, t }) {
      const [open, setOpen] = React.useState(false)
      const [status, setStatus] = React.useState(null)
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState(null)
      const [appId, setAppId] = React.useState('')
      const [appSecret, setAppSecret] = React.useState('')
      const [pairing, setPairing] = React.useState(null)
      const [candidates, setCandidates] = React.useState([])
      const [copied, setCopied] = React.useState(false)
      const [now, setNow] = React.useState(() => Date.now())

      const refresh = React.useCallback(async () => {
        if (typeof sessionId !== 'string' || sessionId === '') return
        try {
          const payload = await call(`${ROUTES.status}?sessionId=${encodeURIComponent(sessionId)}`)
          setStatus(payload.status)
          // The Host is the authority on whether a pairing is still open, and it
          // returns the code so a reopened panel can show it again.
          setPairing(payload.status?.pairing ?? null)
          // A binding already in place means there is nothing to hand over, so
          // the candidate list is only fetched while this session is unbound.
          if (payload.status?.configured === true) {
            setCandidates([])
          } else {
            const handoff = await call(
              `${ROUTES.handoffCandidates}?sessionId=${encodeURIComponent(sessionId)}`,
            )
            setCandidates(Array.isArray(handoff.candidates) ? handoff.candidates : [])
          }
          setError(null)
        } catch (failure) {
          setError(failure instanceof Error ? failure.message : String(failure))
        }
      }, [sessionId])

      // Read once on mount so the closed entry shows the real binding, then poll
      // while the panel is open: connection state and task counts are live facts
      // the Host does not push. Without the initial read the entry would keep
      // showing "not bound" even for a bound session.
      React.useEffect(() => {
        void refresh()
        if (!open) return undefined
        const timer = setInterval(() => { void refresh() }, 4000)
        return () => clearInterval(timer)
      }, [open, refresh])

      // A one-second tick drives the pairing countdown without another request.
      React.useEffect(() => {
        if (!open || pairing === null) return undefined
        setNow(Date.now())
        const timer = setInterval(() => setNow(Date.now()), 1000)
        return () => clearInterval(timer)
      }, [open, pairing])

      // Escape closes the panel, matching the host's dialog behavior. The
      // listener is owned by this effect so unmounting always removes it.
      React.useEffect(() => {
        if (!open) return undefined
        const onKeyDown = (event) => {
          if (event.key === 'Escape') setOpen(false)
        }
        window.addEventListener('keydown', onKeyDown)
        return () => window.removeEventListener('keydown', onKeyDown)
      }, [open])

      // Clear the transient "copied" state without leaking a timer.
      React.useEffect(() => {
        if (!copied) return undefined
        const timer = setTimeout(() => setCopied(false), 1600)
        return () => clearTimeout(timer)
      }, [copied])

      /** Run one mutating action with shared busy and error handling. */
      const run = React.useCallback(async (action) => {
        setBusy(true)
        setError(null)
        try {
          await action()
        } catch (failure) {
          setError(failure instanceof Error ? failure.message : String(failure))
        } finally {
          setBusy(false)
        }
      }, [])

      const state = status?.state ?? 'stopped'
      const bound = status?.binding !== null && status?.binding !== undefined
      const stateLabel = state === 'connected' ? t('connected')
        : state === 'connecting' ? t('connecting')
          : state === 'error' ? t('error')
            : t('stopped')
      const pending = status?.jobs?.pending ?? 0

      // The dock card mirrors the host's own composer cards: a brand glyph, a
      // title, a live caption, then trailing state. The whole card is the
      // toggle, so the hit target is the full row rather than a small label.
      const caption = bound
        ? (status.binding.botName || status.binding.botOpenId)
        : t('summary')

      const trigger = h('div', { className: 'dshFeishu_dock' },
        h('button', {
          type: 'button',
          className: 'dshFeishu_card',
          onClick: () => setOpen(value => !value),
          'aria-expanded': open,
          'aria-label': `${t('title')} — ${stateLabel}`,
          title: t('summary'),
        },
        h('span', { className: 'dshFeishu_glyph', 'aria-hidden': true }, '飞'),
        h('span', { className: 'dshFeishu_label' }, t('open')),
        h('span', { className: 'dshFeishu_lamp', 'data-state': state, 'aria-hidden': true }),
        h('span', { className: 'dshFeishu_caption' }, caption),
        bound && pending > 0
          ? h('span', { className: 'dshFeishu_badge', 'aria-label': t('pendingCount', { count: pending }) }, String(pending))
          : null,
        h('span', { className: 'dshFeishu_chevron', 'aria-hidden': true }, Icon('chevron', 14))))

      if (!open) {
        return h(React.Fragment, null, h('style', null, STYLES), trigger)
      }

      // ---- pairing ticket -------------------------------------------------
      let pairingSection = null
      if (pairing !== null) {
        const totalMs = 5 * 60 * 1000
        const rawRemaining = Date.parse(pairing.expiresAt) - now
        // Clamp to the code's own lifetime: a clock skew, a bad timestamp, or a
        // stale response must never render an absurd "37905497:31" countdown.
        const remainingMs = Number.isFinite(rawRemaining)
          ? Math.max(0, Math.min(totalMs, rawRemaining))
          : totalMs
        const expired = Number.isFinite(rawRemaining) && rawRemaining <= 0
        const ratio = remainingMs / totalMs
        const minutes = Math.floor(remainingMs / 60000)
        const seconds = Math.floor((remainingMs % 60000) / 1000)
        const urgent = !expired && ratio < 0.25
        pairingSection = Section(t('pairCode'),
          h('div', { className: 'dshFeishu_ticket' },
            h('div', { className: 'dshFeishu_codeRow' },
              h('div', {
                className: 'dshFeishu_code',
                'data-expired': expired,
                'aria-label': `${t('pairCode')}: ${pairing.pairCode}`,
              }, pairing.pairCode),
              h('button', {
                type: 'button',
                className: 'dshFeishu_button',
                'data-size': 'sm',
                disabled: expired || busy,
                onClick: async () => {
                  try {
                    await navigator.clipboard.writeText(pairing.pairCode)
                    setCopied(true)
                  } catch {
                    // Clipboard access can be denied; the code stays visible.
                    setCopied(false)
                  }
                },
              }, copied ? t('copied') : t('copy'))),
            h('div', {
              className: 'dshFeishu_meter',
              role: 'progressbar',
              'aria-label': t('pairExpiresIn'),
              'aria-valuemin': 0,
              'aria-valuemax': 100,
              'aria-valuenow': Math.round(ratio * 100),
            }, h('div', {
              className: 'dshFeishu_meterFill',
              'data-urgent': urgent,
              'data-expired': expired,
              style: { width: `${String(Math.round(ratio * 100))}%` },
            })),
            h('div', { className: 'dshFeishu_hint', role: 'status' },
              expired
                ? t('pairExpired')
                : t('pairCountdown', {
                  time: `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`,
                  name: pairing.botName,
                })),
            h('div', { className: 'dshFeishu_hint' }, t('pairCodeHint'))),
          h('div', { className: 'dshFeishu_actions' },
            h('button', {
              type: 'button',
              className: 'dshFeishu_button',
              'data-kind': 'ghost',
              disabled: busy,
              onClick: () => run(async () => {
                await call(ROUTES.cancelPairing, { sessionId })
                setPairing(null)
                await refresh()
              }),
            }, t('cancelPairing'))))
      }

      // ---- setup (unbound) ------------------------------------------------
      // A new session first offers to reuse a bot that is already configured
      // here, so the user does not re-enter credentials they already supplied.
      const handoffSection = bound || pairing !== null || candidates.length === 0
        ? null
        : Section(t('handoffTitle'),
          h('div', { className: 'dshFeishu_hint' }, t('handoffHint')),
          ...candidates.slice(0, 5).map(candidate => h('div', {
            key: candidate.sessionId,
            className: 'dshFeishu_failItem',
          },
          h('span', { className: 'dshFeishu_failText' },
            h('div', null, `${candidate.botName || candidate.botOpenId} · ${candidate.chatId}`),
            h('div', { className: 'dshFeishu_hint' },
              t('handoffMeta', {
                jobs: candidate.jobCount,
                tier: candidate.automationTier,
              }))),
          h('button', {
            type: 'button',
            className: 'dshFeishu_button',
            'data-size': 'sm',
            disabled: busy,
            onClick: () => run(async () => {
              await call(ROUTES.handoffTake, {
                sessionId,
                fromSessionId: candidate.sessionId,
                appId: candidate.appId,
              })
              await refresh()
            }),
          }, t('handoffTake')))),
          h('div', { className: 'dshFeishu_hint' }, t('handoffWarning')))

      const setupSection = bound || pairing !== null ? null : Section(t('setupTitle'),
        h('div', { className: 'dshFeishu_steps' },
          ...[t('setupStep1'), t('setupStep2'), t('setupStep3')].map((label, index) => h('div', {
            className: 'dshFeishu_step', key: label,
          },
          h('span', { className: 'dshFeishu_stepNo' }, String(index + 1)),
          h('span', null, label)))),
        h('div', { className: 'dshFeishu_field' },
          h('label', { className: 'dshFeishu_label', htmlFor: 'dshFeishu_appId' }, t('appId')),
          h('input', {
            id: 'dshFeishu_appId',
            className: 'dshFeishu_input',
            'data-mono': 'true',
            value: appId,
            placeholder: 'cli_…',
            autoComplete: 'off',
            spellCheck: false,
            onChange: event => setAppId(event.target.value),
          }),
          h('div', { className: 'dshFeishu_hint' }, t('appIdHint'))),
        h('div', { className: 'dshFeishu_field' },
          h('label', { className: 'dshFeishu_label', htmlFor: 'dshFeishu_appSecret' }, t('appSecret')),
          h('input', {
            id: 'dshFeishu_appSecret',
            className: 'dshFeishu_input',
            type: 'password',
            value: appSecret,
            autoComplete: 'off',
            onChange: event => setAppSecret(event.target.value),
          }),
          h('div', { className: 'dshFeishu_hint' }, t('appSecretHint'))),
        h('div', { className: 'dshFeishu_actions' },
          h('button', {
            type: 'button',
            className: 'dshFeishu_button',
            'data-kind': 'primary',
            disabled: busy || appId.trim() === '' || appSecret === '',
            onClick: () => run(async () => {
              const payload = await call(ROUTES.pair, { sessionId, appId: appId.trim(), appSecret })
              setPairing(payload.pairing)
              // The secret is not kept in page state once it has been accepted.
              setAppSecret('')
              await refresh()
            }),
          }, busy ? t('verifying') : t('verify'))))

      // ---- bound console --------------------------------------------------
      // The header already names the bot, so this plate carries the identifiers
      // that are not visible anywhere else.
      const boundSection = !bound ? null : Section(t('identity'),
        h('div', { className: 'dshFeishu_plate' },
          h('span', { className: 'dshFeishu_plateKey' }, t('bound')),
          h('span', { className: 'dshFeishu_plateVal', 'data-mono': 'true' }, status.binding.chatId),
          h('span', { className: 'dshFeishu_plateKey' }, t('appId')),
          h('span', { className: 'dshFeishu_plateVal', 'data-mono': 'true' }, status.binding.appId)),
        h('div', { className: 'dshFeishu_counters' },
          h('div', { className: 'dshFeishu_counter' },
            h('span', { className: 'dshFeishu_counterVal' }, String(pending)),
            h('span', { className: 'dshFeishu_counterKey' }, t('pending'))),
          h('div', { className: 'dshFeishu_counter' },
            h('span', { className: 'dshFeishu_counterVal' }, String(status.jobs?.replied ?? 0)),
            h('span', { className: 'dshFeishu_counterKey' }, t('replied')))),
        h('div', { className: 'dshFeishu_actions' },
          h('button', {
            type: 'button',
            className: 'dshFeishu_button',
            disabled: busy,
            onClick: () => run(async () => {
              await call(status.enabled ? ROUTES.stop : ROUTES.start, { sessionId })
              await refresh()
            }),
          }, status.enabled ? t('stop') : t('start')),
          h('button', {
            type: 'button',
            className: 'dshFeishu_button',
            'data-kind': 'danger',
            disabled: busy,
            onClick: () => run(async () => {
              if (!window.confirm(t('unbindConfirm'))) return
              await call(ROUTES.unbind, { sessionId })
              await refresh()
            }),
          }, t('unbind'))),
        h('div', { className: 'dshFeishu_field' },
          h('span', { className: 'dshFeishu_label' }, t('tier')),
          h('div', { className: 'dshFeishu_seg', role: 'group', 'aria-label': t('tier') },
            ...['A', 'B', 'S'].map(tier => h('button', {
              key: tier,
              type: 'button',
              className: 'dshFeishu_segBtn',
              'aria-pressed': status.binding.automationTier === tier,
              disabled: busy,
              title: t(`tier.${tier}`),
              onClick: () => run(async () => {
                await call(ROUTES.settings, { sessionId, automationTier: tier })
                await refresh()
              }),
            }, t('tierOption', { tier, label: t(`tier.${tier}`) })))),
          h('div', { className: 'dshFeishu_hint' }, t('tierHint'))),
        h('div', { className: 'dshFeishu_field' },
          h('span', { className: 'dshFeishu_label' }, t('delivery')),
          h('div', { className: 'dshFeishu_seg', role: 'group', 'aria-label': t('delivery') },
            ...['queue', 'steer'].map(mode => h('button', {
              key: mode,
              type: 'button',
              className: 'dshFeishu_segBtn',
              'aria-pressed': (status.binding.deliveryMode ?? 'queue') === mode,
              disabled: busy,
              title: t(`delivery.${mode}Note`),
              onClick: () => run(async () => {
                await call(ROUTES.settings, { sessionId, deliveryMode: mode })
                await refresh()
              }),
            }, t(`delivery.${mode}`)))),
          h('div', { className: 'dshFeishu_hint' },
            t(`delivery.${(status.binding.deliveryMode ?? 'queue')}Note`))),
        h('label', { className: 'dshFeishu_switch' },
          h('input', {
            type: 'checkbox',
            checked: status.binding.autoAcknowledge === true,
            disabled: busy,
            onChange: event => run(async () => {
              await call(ROUTES.settings, { sessionId, autoAcknowledge: event.target.checked })
              await refresh()
            }),
          }),
          h('span', { className: 'dshFeishu_switchText' },
            h('span', { className: 'dshFeishu_label' }, t('autoAck')),
            h('span', { className: 'dshFeishu_hint' }, t('autoAckHint')))),
        h('div', { className: 'dshFeishu_hint' }, t('autoAckNote')),
        h('label', { className: 'dshFeishu_switch' },
          h('input', {
            type: 'checkbox',
            checked: status.binding.allowBotMentions === true,
            disabled: busy,
            onChange: event => run(async () => {
              await call(ROUTES.settings, { sessionId, allowBotMentions: event.target.checked })
              await refresh()
            }),
          }),
          h('span', { className: 'dshFeishu_switchText' },
            h('span', { className: 'dshFeishu_label' }, t('allowBots')),
            h('span', { className: 'dshFeishu_hint' }, t('allowBotsHint')))))

      // ---- failed deliveries ----------------------------------------------
      const failedSection = (status?.failed ?? []).length === 0 ? null : Section(t('deliveryFailed'),
        status.failed.map(task => h('div', { className: 'dshFeishu_failItem', key: task.taskId },
          h('span', { style: { color: 'var(--dsw-alias-state-error-primary)', display: 'flex' } }, Icon('alert')),
          h('span', { className: 'dshFeishu_failText' }, task.reason ?? ''),
          h('button', {
            type: 'button',
            className: 'dshFeishu_button',
            'data-size': 'sm',
            disabled: busy,
            onClick: () => run(async () => {
              await call(ROUTES.retry, { sessionId, taskId: task.taskId })
              await refresh()
            }),
          }, t('retry')))))

      // ---- activity meter -------------------------------------------------
      // The connection counters are per-connection (they reset on reconnect),
      // while the task counts come from disk and survive restarts. When the
      // counters are empty but history exists, say so instead of drawing an
      // empty meter that looks like nothing ever arrived.
      const received = status?.counts?.received ?? 0
      const accepted = status?.counts?.accepted ?? 0
      const filtered = status?.counts?.filtered ?? 0
      const hasHistory = (status?.jobs?.total ?? 0) > 0
      const meterRow = (label, value, tone) => h('div', { className: 'dshFeishu_meterRow' },
        h('div', { className: 'dshFeishu_meterHead' },
          h('span', null, label),
          h('span', null, String(value))),
        h('div', { className: 'dshFeishu_bar' },
          h('div', {
            className: 'dshFeishu_barFill',
            'data-tone': tone,
            style: { width: `${String(received === 0 ? 0 : Math.round((value / received) * 100))}%` },
          })))
      const activitySection = status === null ? null : Section(t('tasks'),
        received === 0 && !hasHistory
          ? h('div', { className: 'dshFeishu_empty' },
            h('span', { className: 'dshFeishu_emptyMark' }, Icon('inbox', 20)),
            h('span', { className: 'dshFeishu_emptyText' }, t('noActivity')))
          : received === 0
            ? h('div', { className: 'dshFeishu_empty' },
              h('span', { className: 'dshFeishu_emptyMark' }, Icon('inbox', 20)),
              h('span', { className: 'dshFeishu_emptyText' },
                t('countersReset', { count: status.jobs?.total ?? 0 })))
            : h('div', { className: 'dshFeishu_meterRows' },
              meterRow(t('accepted'), accepted, 'ok'),
              meterRow(t('filtered'), filtered, 'warn')),
        Object.keys(status.filterReasons ?? {}).length === 0 ? null : h('div', { className: 'dshFeishu_reasons' },
          h('div', { className: 'dshFeishu_hint' }, t('filterReasons')),
          ...Object.entries(status.filterReasons).map(([reason, count]) => h('div', {
            className: 'dshFeishu_reason', key: reason,
          },
          h('span', { className: 'dshFeishu_reasonDot', 'aria-hidden': true }),
          h('span', null, t(`filterReason.${reason}`)),
          h('span', null, String(count))))))

      const monogram = bound && status.binding.botName
        ? String(status.binding.botName).slice(0, 1)
        : '飞'

      // The panel portals to the document body: inside the composer seat a
      // fixed-position child is positioned against that seat, not the viewport.
      const panel = h('div', {
        className: 'dshFeishu_panel',
        role: 'dialog',
        'aria-modal': false,
        'aria-label': t('title'),
      },
      h('div', { className: 'dshFeishu_header' },
        h('div', { className: 'dshFeishu_monogram', 'aria-hidden': true }, monogram),
        h('div', { className: 'dshFeishu_heading' },
          h('div', { className: 'dshFeishu_title' }, t('title')),
          // The subtitle shows the identity once: the bound bot when there is
          // one, otherwise what the plugin does.
          h('div', { className: 'dshFeishu_summary' },
            bound
              ? t('botLabel', { name: status.binding.botName || status.binding.botOpenId })
              : t('summary'))),
        h('button', {
          type: 'button',
          className: 'dshFeishu_close',
          onClick: () => setOpen(false),
          'aria-label': t('close'),
          autoFocus: true,
        }, '×')),
      h('div', { className: 'dshFeishu_strip' },
        h('span', { className: 'dshFeishu_lamp', 'data-state': state, 'aria-hidden': true }),
        h('span', { className: 'dshFeishu_stripLabel' }, stateLabel),
        h('span', { className: 'dshFeishu_stripSpacer' }),
        bound
          ? h('span', { className: 'dshFeishu_stripMeta' }, t('pendingCount', { count: pending }))
          : h('span', { className: 'dshFeishu_stripTag' }, t('notBound')),
        state === 'connected' ? h('span', { className: 'dshFeishu_stripTag' }, t('live')) : null),
      // `role="alert"` makes a failure audible to a screen reader; the success
      // path is announced by the status strip changing.
      error === null ? null : h('div', { className: 'dshFeishu_alert', role: 'alert' },
        Icon('alert'), h('span', null, `${t('failed')}: ${error}`)),
      status?.lastError === null || status?.lastError === undefined
        ? null
        : h('div', { className: 'dshFeishu_alert', 'data-tone': 'warn', role: 'status' },
          Icon('alert'), h('span', null, status.lastError)),
      pairingSection,
      handoffSection,
      setupSection,
      boundSection,
      failedSection,
      activitySection)

      return h(React.Fragment, null,
        h('style', null, STYLES),
        trigger,
        createPortal(panel, document.body))
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-feishu: dictionaries')

        ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
          name: 'conversation.input.dock',
          id: 'dsh-feishu',
          order: 30,
          locale: NS,
        }, FeishuDock))
      },
    }
  },
})
